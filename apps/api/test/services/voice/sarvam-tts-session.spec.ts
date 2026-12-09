import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { SarvamProvider } from "../../../src/modules/voice/providers/sarvam.provider";
import { ProviderEventLogger } from "../../../src/common/events/provider.logger";
import { UsageMeterService } from "../../../src/modules/usage/usage-meter.service";

type Listener = (event?: unknown) => void;

interface FakeSocket {
  readonly sent: string[];
  closed: boolean;
  emit(type: string, event?: unknown): void;
}

jest.mock("undici", () => {
  class MockSocket {
    static instances: MockSocket[] = [];
    readonly sent: string[] = [];
    closed = false;
    private readonly listeners = new Map<string, Listener[]>();

    constructor() {
      MockSocket.instances.push(this);
    }

    addEventListener(type: string, listener: Listener): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }

    emit(type: string, event?: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }

    send(data: string): void {
      this.sent.push(data);
    }

    close(): void {
      this.closed = true;
    }
  }
  return { WebSocket: MockSocket };
});

const MockSocket = (
  jest.requireMock("undici") as {
    WebSocket: { instances: FakeSocket[] };
  }
).WebSocket;

const mockProviderLog = {
  traced: <T>(_opts: unknown, fn: () => Promise<T>): Promise<T> => fn(),
  log: jest.fn(),
};

describe("SarvamProvider.openSynthesisSession handshake", () => {
  let provider: SarvamProvider;

  beforeEach(async () => {
    MockSocket.instances = [];
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SarvamProvider,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === "SARVAM_API_KEY" ? "test-sarvam-key" : undefined,
          },
        },
        { provide: ProviderEventLogger, useValue: mockProviderLog },
        { provide: UsageMeterService, useValue: { record: jest.fn() } },
      ],
    }).compile();
    provider = module.get(SarvamProvider);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const open = () =>
    provider.openSynthesisSession({
      language: "hi",
      agentId: "agent-1",
      voiceId: "priya",
    });

  it("sends the voice config once the socket opens", async () => {
    const opening = open();
    MockSocket.instances[0]!.emit("open");

    const session = await opening;

    expect(JSON.parse(MockSocket.instances[0]!.sent[0]!)).toEqual(
      expect.objectContaining({
        type: "config",
        data: expect.objectContaining({ speaker: "priya" }),
      }),
    );
    await session.close();
  });

  it("gives up on a handshake that never completes and logs the failed call", async () => {
    jest.useFakeTimers();
    const opening = open();
    const settled = opening.catch((e: Error) => e);

    jest.advanceTimersByTime(5_000);

    const error = await settled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/did not open within 5000ms/);
    expect(MockSocket.instances[0]!.closed).toBe(true);
    expect(mockProviderLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "SARVAM_TTS_SESSION_FAILED",
        success: false,
        metadata: expect.objectContaining({ stage: "open" }),
      }),
    );
  });

  it("fails the open when the socket closes before opening", async () => {
    const opening = open();
    MockSocket.instances[0]!.emit("close");

    await expect(opening).rejects.toThrow(/closed before it opened/);
  });

  it("ends a sentence still waiting on audio when the session closes", async () => {
    const opening = open();
    MockSocket.instances[0]!.emit("open");
    const session = await opening;

    const iterator = session.synthesize("Namaste")[Symbol.asyncIterator]();
    const pending = iterator.next();
    await session.close();

    await expect(pending).resolves.toEqual({ done: true, value: undefined });
  });
});
