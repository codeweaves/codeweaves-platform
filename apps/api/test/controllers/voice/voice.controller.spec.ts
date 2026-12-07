import { Test, TestingModule } from "@nestjs/testing";
import { ForbiddenException, HttpStatus } from "@nestjs/common";
import type { Request, Response } from "express";
import * as Sentry from "@sentry/nestjs";
import { VoiceController } from "../../../src/modules/voice/voice.controller";
import { VoiceService } from "../../../src/modules/voice/voice.service";
import { ChatService } from "../../../src/services/chat.service";
import { MessageMetricsService } from "../../../src/services/message-metrics.service";
import { PrismaService } from "../../../src/services/prisma.service";
import { DirectChatService } from "../../../src/modules/ai/direct-chat.service";
import { MessageRateLimitService } from "../../../src/services/message-rate-limit.service";
import { VoiceEventLogger } from "../../../src/common/events/voice.logger";
import { CryptoService } from "../../../src/common/crypto/crypto.service";
import {
  ConsentService,
  ConsentRequiredException,
} from "../../../src/services/consent.service";
import {
  UnsupportedLanguageError,
  VoiceProviderError,
} from "../../../src/modules/voice/providers/voice-provider.interface";
import { voiceErrorCodes } from "@repo/validation";

jest.mock("@sentry/nestjs", () => ({
  withScope: jest.fn(
    (cb: (scope: { setContext: jest.Mock; setLevel: jest.Mock }) => void) => {
      cb({ setContext: jest.fn(), setLevel: jest.fn() });
    },
  ),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

interface ErrorResult {
  error: boolean;
  errorCode: string;
  message: string;
  retryAfterSeconds?: number;
}

describe("VoiceController", () => {
  let controller: VoiceController;

  const AGENT_ID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
  const SESSION_ID = "session-uuid-1234";

  const mockVoiceService = {
    getRegisteredProviders: jest.fn(),
    getProvidersInfo: jest.fn(),
    transcribe: jest.fn(),
    synthesize: jest.fn(),
    getVoiceConfig: jest.fn(),
    streamingTTS: jest.fn(),
    recordSttUsage: jest.fn(),
  };

  const mockChatService = {
    sendMessage: jest.fn(),
    resolveAgent: jest.fn(),
    resolveOrCreateSession: jest.fn(),
    saveUserMessage: jest.fn(),
    saveAssistantMessage: jest.fn(),
    isPausedForHuman: jest.fn().mockReturnValue(false),
    recordPausedInbound: jest.fn().mockResolvedValue(undefined),
    maybeEscalateToHuman: jest.fn().mockResolvedValue(false),
    publishHandoverBotTurn: jest.fn().mockResolvedValue(undefined),
    handoverStallInstruction: jest
      .fn()
      .mockReturnValue("A teammate is joining."),
    buildHumanConnectTool: jest.fn().mockReturnValue({}),
    humanOfferInstruction: jest
      .fn()
      .mockReturnValue("Offer a human if needed."),
  };

  const mockDirectChatService = { send: jest.fn(), stream: jest.fn() };

  const mockPrismaService = {
    chatMessage: {
      update: jest.fn().mockResolvedValue({}),
    },
    // Voice controller now does `prisma.agent.findUniqueOrThrow({ where: { id }})`
    // to get the full Agent row (with aiConfig) before routing the LLM call —
    // resolveAgent returns a stripped projection that doesn't have aiConfig.
    // Mock returns a baseline agent that all tests can use.
    agent: {
      findUniqueOrThrow: jest.fn(),
    },
  };

  const mockMessageRateLimitService = {
    checkMessageRateLimit: jest.fn(),
    getDeviceIdentifier: jest.fn(),
    getClientIp: jest.fn(),
  };

  const mockVoiceEventLogger = {
    logConversationReceived: jest.fn(),
    logReplySent: jest.fn(),
    logException: jest.fn(),
    logSttFailed: jest.fn(),
    logTtsSentenceFailed: jest.fn(),
    logStreamFailed: jest.fn(),
    logNoSpeech: jest.fn(),
  };

  // Mirrors real behaviour: loopback → undefined, real IP → vh_ hash.
  // Implementation applied in beforeEach (jest resetMocks: true).
  const mockCrypto = { hashVisitorIp: jest.fn(), hashVisitorDevice: jest.fn() };
  const mockConsentService = { assertConsented: jest.fn() };
  const hashVisitorIpImpl = (ip?: string | null) =>
    !ip || ip === "::1" || ip === "127.0.0.1" || ip.startsWith("::ffff:127.")
      ? undefined
      : `vh_${ip}`;

  function createMockRequest(headers?: Record<string, string>): Request {
    return {
      headers: { "x-device-id": "test-device", ...headers },
      ip: "127.0.0.1",
    } as unknown as Request;
  }

  function createMockResponse(): Response {
    const res = {
      status: jest.fn().mockReturnThis(),
    } as unknown as Response;
    return res;
  }

  function createMockAudioFile(
    overrides: Partial<Express.Multer.File> = {},
  ): Express.Multer.File {
    return {
      fieldname: "audio",
      originalname: "recording.webm",
      encoding: "7bit",
      mimetype: "audio/webm",
      buffer: Buffer.from("fake-audio-data"),
      size: 1024,
      stream: null as unknown as Express.Multer.File["stream"],
      destination: "",
      filename: "",
      path: "",
      ...overrides,
    };
  }

  const mockSttResult = {
    transcript: "Hello, how are you?",
    confidence: 0.95,
    detectedLanguage: "en" as const,
    provider: "deepgram",
    latencyMs: 150,
  };

  const mockChatResult = {
    sessionId: SESSION_ID,
    messageId: "msg-uuid",
    reply: "I am doing great, thanks!",
    assistantMessageId: "assistant-msg-uuid",
    metadata: {
      backendReceivedAt: "2026-03-21T10:00:00.000Z",
      backendRespondedAt: "2026-03-21T10:00:01.300Z",
      responseLatencyMs: 1300,
    },
  };

  const mockTtsResult = {
    audio: Buffer.from("synthesized-audio"),
    audioFormat: "audio/mp3",
    durationMs: 2000,
    provider: "elevenlabs",
    latencyMs: 300,
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCrypto.hashVisitorIp.mockImplementation(hashVisitorIpImpl);
    mockCrypto.hashVisitorDevice.mockImplementation((id?: string | null) =>
      id ? `vd_${id}` : undefined,
    );
    mockConsentService.assertConsented.mockResolvedValue(null);

    const module: TestingModule = await Test.createTestingModule({
      controllers: [VoiceController],
      providers: [
        { provide: VoiceService, useValue: mockVoiceService },
        { provide: ChatService, useValue: mockChatService },
        { provide: PrismaService, useValue: mockPrismaService },
        {
          provide: MessageRateLimitService,
          useValue: mockMessageRateLimitService,
        },
        { provide: DirectChatService, useValue: mockDirectChatService },
        {
          provide: MessageMetricsService,
          useValue: { record: jest.fn(), recordFromMetadata: jest.fn() },
        },
        { provide: VoiceEventLogger, useValue: mockVoiceEventLogger },
        { provide: CryptoService, useValue: mockCrypto },
        { provide: ConsentService, useValue: mockConsentService },
      ],
    }).compile();

    controller = module.get<VoiceController>(VoiceController);

    // Default: resolve agent (publicId → UUID)
    mockChatService.resolveAgent.mockResolvedValue({
      id: AGENT_ID,
      organizationId: "org-id",
    });

    // Default: rate limit allowed
    mockMessageRateLimitService.getDeviceIdentifier.mockReturnValue(
      "test-device",
    );
    mockMessageRateLimitService.getClientIp.mockReturnValue("203.0.113.1");
    mockMessageRateLimitService.checkMessageRateLimit.mockResolvedValue({
      allowed: true,
    });

    // Default: prisma mocks
    mockPrismaService.chatMessage.update.mockResolvedValue({});
    // Full Agent row used by the voice controller's `findUniqueOrThrow` call.
    mockPrismaService.agent.findUniqueOrThrow.mockResolvedValue({
      id: AGENT_ID,
      aiConfig: {},
      systemPrompt: "",
      organizationId: "org-id",
    });

    // Default: TTS enabled
    mockVoiceService.getVoiceConfig.mockResolvedValue({
      ttsEnabled: true,
      defaultLanguage: "en",
      supportedLanguages: ["en"],
      ttsSpeed: 1.0,
      autoDetectLanguage: true,
    });
  });

  it("should be defined", () => {
    expect(controller).toBeDefined();
  });

  // ============================
  // POST /voice/conversation (streaming-only)
  // ============================
  describe("voiceConversation (streaming-only)", () => {
    function streamingReq(): Request {
      return createMockRequest({ accept: "application/x-ndjson" });
    }

    it("refuses a client that does not accept application/x-ndjson before any audio leaves for STT", async () => {
      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const req = createMockRequest(); // no Accept header
      const res = createMockResponse();
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(res.status).toHaveBeenCalledWith(HttpStatus.NOT_ACCEPTABLE);
      expect(result.errorCode).toBe(voiceErrorCodes.PROVIDER_UNAVAILABLE);
      expect(mockVoiceService.transcribe).not.toHaveBeenCalled();
      expect(mockVoiceService.recordSttUsage).not.toHaveBeenCalled();
      expect(mockConsentService.assertConsented).not.toHaveBeenCalled();
      expect(mockPrismaService.agent.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(mockDirectChatService.stream).not.toHaveBeenCalled();
    });

    it("serves an agent with no aiConfig through DirectChatService (no routing switch)", async () => {
      mockPrismaService.agent.findUniqueOrThrow.mockResolvedValueOnce({
        id: AGENT_ID,
        aiConfig: null,
        systemPrompt: "",
        organizationId: "org-id",
      });
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);
      mockChatService.resolveOrCreateSession.mockResolvedValue({
        id: "session-123",
        sessionId: "ext-session-123",
        agentId: "agent-1",
      });
      mockChatService.saveUserMessage.mockResolvedValue({ id: "user-msg-123" });
      mockChatService.saveAssistantMessage.mockResolvedValue({ id: "a-1" });
      mockVoiceService.streamingTTS.mockReturnValue(
        (async function* () {
          yield { type: "end" as const, fullText: "Hi", totalSentences: 0 };
        })(),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const res = {
        status: jest.fn().mockReturnThis(),
        setHeader: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        on: jest.fn(),
      } as unknown as Response;

      await controller.voiceConversation(audioFile, dto, streamingReq(), res);

      expect(res.status).not.toHaveBeenCalledWith(
        HttpStatus.PRECONDITION_FAILED,
      );
      expect(mockDirectChatService.stream).toHaveBeenCalledWith(
        expect.objectContaining({
          newUserMessage: mockSttResult.transcript,
          feature: "voice",
        }),
      );
    });

    it("should return RATE_LIMITED before checking streaming requirements", async () => {
      mockMessageRateLimitService.checkMessageRateLimit.mockResolvedValueOnce({
        allowed: false,
        message: "Slow down",
        retryAfterSeconds: 30,
      });

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        streamingReq(),
        res,
      )) as ErrorResult;

      expect(res.status).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
      expect(result.errorCode).toBe(voiceErrorCodes.RATE_LIMITED);
      expect(mockVoiceService.transcribe).not.toHaveBeenCalled();
    });

    it("answers a rate-limited turn without reading consent, the agent or the voice config", async () => {
      mockMessageRateLimitService.checkMessageRateLimit.mockResolvedValueOnce({
        allowed: false,
        message: "Slow down",
        retryAfterSeconds: 30,
      });
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        createMockAudioFile(),
        { agentId: AGENT_ID },
        streamingReq(),
        res,
      )) as ErrorResult;

      expect(result.errorCode).toBe(voiceErrorCodes.RATE_LIMITED);
      expect(mockConsentService.assertConsented).not.toHaveBeenCalled();
      expect(mockPrismaService.agent.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(mockVoiceService.getVoiceConfig).not.toHaveBeenCalled();
    });

    it("starts the consent, agent and voice-config reads together, and STT only after all of them", async () => {
      mockVoiceService.transcribe.mockResolvedValueOnce({
        ...mockSttResult,
        transcript: "",
      });
      const agentRow = await mockPrismaService.agent.findUniqueOrThrow();
      const voiceConfig = await mockVoiceService.getVoiceConfig();
      const answers: Array<() => void> = [];
      const held = <T>(value: T) =>
        new Promise<T>((resolve) => answers.push(() => resolve(value)));
      mockConsentService.assertConsented.mockImplementationOnce(() =>
        held(null),
      );
      mockPrismaService.agent.findUniqueOrThrow.mockImplementationOnce(() =>
        held(agentRow),
      );
      mockVoiceService.getVoiceConfig.mockImplementationOnce(() =>
        held(voiceConfig),
      );

      const turn = controller.voiceConversation(
        createMockAudioFile(),
        { agentId: AGENT_ID, sessionId: SESSION_ID },
        streamingReq(),
        createMockResponse(),
      );
      await new Promise((r) => setImmediate(r));

      expect(answers).toHaveLength(3);
      expect(mockVoiceService.transcribe).not.toHaveBeenCalled();
      answers.forEach((answer) => answer());
      await turn;
      expect(mockVoiceService.transcribe).toHaveBeenCalled();
    });

    it("refuses a first voice turn without consent BEFORE the audio reaches STT", async () => {
      mockConsentService.assertConsented.mockRejectedValueOnce(
        new ConsentRequiredException(),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID };
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        streamingReq(),
        res,
      )) as ErrorResult;

      expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
      expect(result.errorCode).toBe("CONSENT_REQUIRED");
      expect(mockVoiceService.transcribe).not.toHaveBeenCalled();
    });

    it("checks consent before STT even when a sessionId is sent (a client sessionId proves nothing)", async () => {
      // e.g. a stale session from another tab, expired by a withdrawal.
      mockConsentService.assertConsented.mockRejectedValueOnce(
        new ConsentRequiredException(),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const res = createMockResponse();
      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        streamingReq(),
        res,
      )) as ErrorResult;

      expect(mockConsentService.assertConsented).toHaveBeenCalledWith(
        AGENT_ID,
        "WIDGET",
        expect.any(String),
      );
      expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
      expect(result.errorCode).toBe("CONSENT_REQUIRED");
      expect(mockVoiceService.transcribe).not.toHaveBeenCalled();
    });

    it("should return NO_SPEECH_DETECTED when STT yields an empty transcript", async () => {
      mockVoiceService.transcribe.mockResolvedValueOnce({
        ...mockSttResult,
        transcript: "   ",
      });

      const audioFile = createMockAudioFile();
      const dto = {
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        durationMs: 4000,
      };
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        streamingReq(),
        res,
      )) as ErrorResult;

      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
      expect(result.errorCode).toBe(voiceErrorCodes.NO_SPEECH_DETECTED);
      expect(mockVoiceEventLogger.logNoSpeech).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: AGENT_ID,
          sessionId: SESSION_ID,
          provider: mockSttResult.provider,
          detectedLanguage: mockSttResult.detectedLanguage,
          languageConfidence: mockSttResult.confidence,
          audioBytes: audioFile.buffer.length,
          durationMs: 4000,
        }),
      );
      // An empty transcript was still a billed STT call.
      expect(mockVoiceService.recordSttUsage).toHaveBeenCalledTimes(1);
      expect(mockVoiceService.recordSttUsage.mock.calls[0][1]).toEqual(
        expect.objectContaining({ chatSessionId: null }),
      );
    });

    it("passes the widget's recording length to STT", async () => {
      mockVoiceService.transcribe.mockResolvedValueOnce({
        ...mockSttResult,
        transcript: "",
      });

      await controller.voiceConversation(
        createMockAudioFile(),
        { agentId: AGENT_ID, durationMs: 4200 },
        streamingReq(),
        createMockResponse(),
      );

      expect(mockVoiceService.transcribe).toHaveBeenCalledWith(
        expect.objectContaining({ durationMs: 4200 }),
      );
    });

    it("records nothing when STT itself fails (no billed call)", async () => {
      mockVoiceService.transcribe.mockRejectedValueOnce(
        new VoiceProviderError("sarvam", "down"),
      );

      await controller.voiceConversation(
        createMockAudioFile(),
        { agentId: AGENT_ID },
        streamingReq(),
        createMockResponse(),
      );

      expect(mockVoiceService.recordSttUsage).not.toHaveBeenCalled();
    });
  });

  // ============================
  // POST /voice/transcribe
  // ============================
  describe("transcribe", () => {
    it("refuses STT-only without consent in consent mode, before calling the provider", async () => {
      mockConsentService.assertConsented.mockRejectedValueOnce(
        new ConsentRequiredException(),
      );

      const res = createMockResponse();
      const result = (await controller.transcribe(
        createMockAudioFile(),
        { agentId: AGENT_ID },
        createMockRequest(),
        res,
      )) as ErrorResult;

      expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
      expect(result.errorCode).toBe("CONSENT_REQUIRED");
      expect(mockVoiceService.transcribe).not.toHaveBeenCalled();
    });

    it("should return STT result with all fields", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, languageHint: "hi" as const };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = await controller.transcribe(audioFile, dto, req, res);

      expect(result).toEqual({
        text: "Hello, how are you?",
        detectedLanguage: "en",
        confidence: 0.95,
        latencyMs: 150,
      });
      expect(mockVoiceService.recordSttUsage).toHaveBeenCalledWith(
        mockSttResult,
        { organizationId: "org-id", agentId: AGENT_ID, channel: "VOICE" },
      );
    });

    it("should pass audio buffer and mimetype to voiceService", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);

      const audioFile = createMockAudioFile({ mimetype: "audio/wav" });
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      await controller.transcribe(audioFile, dto, req, res);

      expect(mockVoiceService.transcribe).toHaveBeenCalledWith({
        audio: audioFile.buffer,
        audioFormat: "audio/wav",
        languageHint: undefined,
        agentId: AGENT_ID,
      });
    });

    it("should return rate limit error with RATE_LIMITED errorCode", async () => {
      mockMessageRateLimitService.checkMessageRateLimit.mockResolvedValue({
        allowed: false,
        message: "You're sending messages too quickly. Please wait a moment.",
        retryAfterSeconds: 30,
      });

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = (await controller.transcribe(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result).toEqual({
        error: true,
        errorCode: voiceErrorCodes.RATE_LIMITED,
        message: "You're sending messages too quickly. Please wait a moment.",
        retryAfterSeconds: 30,
      });
      expect(res.status).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
    });

    it("should return structured error on STT failure", async () => {
      mockVoiceService.transcribe.mockRejectedValue(
        new VoiceProviderError("deepgram", "API returned 500"),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = (await controller.transcribe(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.PROVIDER_UNAVAILABLE);
      expect(result.message).toBe("Speech recognition failed");
    });
  });

  // ============================
  // POST /voice/synthesize
  // ============================
  describe("query agentId must match the body (CORS-checked agent)", () => {
    const dto = { text: "Hi", language: "en" as const, agentId: AGENT_ID };

    it("rejects a body agent that differs from the CORS-checked ?agentId", async () => {
      const req = {
        ...createMockRequest(),
        query: { agentId: "some-other-agent" },
      } as unknown as Request;
      await expect(
        controller.synthesize(dto, req, createMockResponse()),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockChatService.resolveAgent).not.toHaveBeenCalled();
      expect(mockVoiceService.synthesize).not.toHaveBeenCalled();
    });

    it("rejects a mismatched voice conversation before any provider call", async () => {
      const req = {
        ...createMockRequest(),
        query: { agentId: "some-other-agent" },
      } as unknown as Request;
      await expect(
        controller.voiceConversation(
          {
            buffer: Buffer.from("x"),
            mimetype: "audio/webm",
          } as Express.Multer.File,
          { agentId: AGENT_ID } as never,
          req,
          createMockResponse(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockChatService.resolveAgent).not.toHaveBeenCalled();
    });

    it("accepts a matching ?agentId", async () => {
      mockVoiceService.synthesize.mockResolvedValue(mockTtsResult);
      const req = {
        ...createMockRequest(),
        query: { agentId: AGENT_ID },
      } as unknown as Request;
      await controller.synthesize(dto, req, createMockResponse());
      expect(mockVoiceService.synthesize).toHaveBeenCalled();
    });
  });

  describe("synthesize", () => {
    it("should return TTS result with base64 audio", async () => {
      mockVoiceService.synthesize.mockResolvedValue(mockTtsResult);

      const dto = {
        text: "Hello world",
        language: "en" as const,
        agentId: AGENT_ID,
      };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = await controller.synthesize(dto, req, res);

      expect(result).toEqual({
        audio: mockTtsResult.audio.toString("base64"),
        format: "audio/mp3",
        durationMs: 2000,
        latencyMs: 300,
      });
      expect(mockVoiceService.synthesize).toHaveBeenCalledWith(
        expect.objectContaining({
          usage: {
            organizationId: "org-id",
            agentId: AGENT_ID,
            channel: "VOICE",
          },
        }),
      );
    });

    it("should pass optional voiceId and speed to voiceService", async () => {
      mockVoiceService.synthesize.mockResolvedValue(mockTtsResult);

      const dto = {
        text: "Namaste",
        language: "hi" as const,
        voiceId: "voice-123",
        speed: 1.5,
        agentId: AGENT_ID,
      };
      const req = createMockRequest();
      const res = createMockResponse();

      await controller.synthesize(dto, req, res);

      expect(mockVoiceService.synthesize).toHaveBeenCalledWith(
        expect.objectContaining({
          voiceId: "voice-123",
          speed: 1.5,
        }),
      );
    });

    it("should return rate limit error with RATE_LIMITED errorCode", async () => {
      mockMessageRateLimitService.checkMessageRateLimit.mockResolvedValue({
        allowed: false,
        message: "You've sent too many messages. Please try again later.",
        retryAfterSeconds: 60,
      });

      const dto = { text: "Hello", language: "en" as const, agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = (await controller.synthesize(
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result).toEqual({
        error: true,
        errorCode: voiceErrorCodes.RATE_LIMITED,
        message: "You've sent too many messages. Please try again later.",
        retryAfterSeconds: 60,
      });
      expect(res.status).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
    });

    it("should return structured error on TTS failure", async () => {
      mockVoiceService.synthesize.mockRejectedValue(
        new VoiceProviderError("elevenlabs", "API returned 500"),
      );

      const dto = { text: "Hello", language: "en" as const, agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = (await controller.synthesize(
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.PROVIDER_UNAVAILABLE);
      expect(result.message).toBe("Voice synthesis failed");
    });
  });

  // ============================
  // GET /voice/providers
  // ============================
  describe("getProviders", () => {
    it("should return provider list from voiceService", () => {
      const providersInfo = [
        { name: "sarvam", stt: true, tts: true, languages: ["hi", "en"] },
        { name: "deepgram", stt: true, tts: false, languages: ["en"] },
        { name: "elevenlabs", stt: true, tts: true, languages: ["en", "hi"] },
      ];
      mockVoiceService.getProvidersInfo.mockReturnValue(providersInfo);

      const result = controller.getProviders();

      expect(result).toEqual({ providers: providersInfo });
      expect(mockVoiceService.getProvidersInfo).toHaveBeenCalledTimes(1);
    });

    it("should return empty list when no routable providers", () => {
      mockVoiceService.getProvidersInfo.mockReturnValue([]);

      const result = controller.getProviders();

      expect(result).toEqual({ providers: [] });
    });
  });

  // ============================
  // File validation
  // ============================
  describe("file validation", () => {
    it("should return INVALID_AUDIO error when no audio file provided", async () => {
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        undefined as unknown as Express.Multer.File,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.INVALID_AUDIO);
      expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    });

    it("should return INVALID_AUDIO error for invalid MIME type", async () => {
      const audioFile = createMockAudioFile({ mimetype: "application/pdf" });
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.INVALID_AUDIO);
      expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    });

    it("should return INVALID_AUDIO error when no audio file on transcribe endpoint", async () => {
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest();
      const res = createMockResponse();

      const result = (await controller.transcribe(
        undefined as unknown as Express.Multer.File,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.INVALID_AUDIO);
      expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    });

    it("should accept all valid audio MIME types including Safari/iOS formats", async () => {
      const validMimes = [
        "audio/webm",
        "audio/wav",
        "audio/mp3",
        "audio/mpeg",
        "audio/ogg",
        "audio/mp4",
        "audio/aac",
      ];

      for (const mimetype of validMimes) {
        mockVoiceService.transcribe.mockResolvedValue(mockSttResult);
        mockChatService.sendMessage.mockResolvedValue(mockChatResult);
        mockVoiceService.synthesize.mockResolvedValue(mockTtsResult);

        const audioFile = createMockAudioFile({ mimetype });
        const dto = { agentId: AGENT_ID };
        const req = createMockRequest();
        const res = createMockResponse();

        await expect(
          controller.voiceConversation(audioFile, dto, req, res),
        ).resolves.toBeDefined();
      }
    });
  });

  // ============================
  // Structured error handling (Story 10-13)
  // ============================
  describe("structured error handling", () => {
    it("should return structured STT_FAILED error on STT failure", async () => {
      mockVoiceService.transcribe.mockRejectedValue(
        new Error("Unexpected STT failure"),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.STT_FAILED);
      expect(result.message).toBe("Speech recognition failed");
      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it("should return UNSUPPORTED_LANGUAGE error for UnsupportedLanguageError", async () => {
      mockVoiceService.transcribe.mockRejectedValue(
        new UnsupportedLanguageError("deepgram", "unknown-lang"),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.UNSUPPORTED_LANGUAGE);
      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it("should return PROVIDER_TIMEOUT error for 504 provider errors", async () => {
      mockVoiceService.transcribe.mockRejectedValue(
        new VoiceProviderError(
          "deepgram",
          "Request timed out after 10s",
          HttpStatus.GATEWAY_TIMEOUT,
        ),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.PROVIDER_TIMEOUT);
      expect(res.status).toHaveBeenCalledWith(HttpStatus.GATEWAY_TIMEOUT);
    });

    it("should return PROVIDER_UNAVAILABLE error for general provider errors", async () => {
      mockVoiceService.transcribe.mockRejectedValue(
        new VoiceProviderError("sarvam", "API returned 500"),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockResponse();

      const result = (await controller.voiceConversation(
        audioFile,
        dto,
        req,
        res,
      )) as ErrorResult;

      expect(result.error).toBe(true);
      expect(result.errorCode).toBe(voiceErrorCodes.PROVIDER_UNAVAILABLE);
      expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_GATEWAY);
    });

    it("should report STT errors to Sentry with voice context", async () => {
      mockVoiceService.transcribe.mockRejectedValue(
        new VoiceProviderError("deepgram", "API failure"),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, languageHint: "hi" as const };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockResponse();

      await controller.voiceConversation(audioFile, dto, req, res);

      expect(Sentry.withScope).toHaveBeenCalled();
    });
  });

  // ============================
  // Streaming Voice Pipeline
  // ============================
  describe("voiceConversation - streaming path", () => {
    function createMockStreamingResponse(): Response & {
      writtenChunks: string[];
      ended: boolean;
    } {
      const writtenChunks: string[] = [];
      return {
        status: jest.fn().mockReturnThis(),
        setHeader: jest.fn(),
        write: jest.fn((data: string) => {
          writtenChunks.push(data);
        }),
        end: jest.fn(),
        on: jest.fn(),
        writtenChunks,
        ended: false,
      } as unknown as Response & { writtenChunks: string[]; ended: boolean };
    }

    const mockSession = {
      id: "session-123",
      sessionId: "ext-session-123",
      agentId: "agent-1",
    };
    const mockUserMessage = { id: "user-msg-123" };

    beforeEach(() => {
      mockChatService.resolveOrCreateSession.mockResolvedValue(mockSession);
      mockChatService.saveUserMessage.mockResolvedValue(mockUserMessage);
      mockChatService.saveAssistantMessage.mockResolvedValue({
        id: "assistant-msg-123",
      });
    });

    it("should stream transcription, audio and end chunks", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);

      async function* mockVoiceStream() {
        yield {
          type: "audio" as const,
          sentenceIndex: 0,
          text: "Hello!",
          audio: "base64audio",
          audioFormat: "audio/mp3",
          audioDurationMs: 1000,
          ttsLatencyMs: 50,
        };
        yield { type: "end" as const, fullText: "Hello!", totalSentences: 1 };
      }
      mockVoiceService.streamingTTS.mockReturnValue(mockVoiceStream());

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockStreamingResponse();

      await controller.voiceConversation(audioFile, dto, req, res);

      expect(res.setHeader).toHaveBeenCalledWith(
        "Content-Type",
        "application/x-ndjson",
      );
      expect(res.setHeader).toHaveBeenCalledWith(
        "Transfer-Encoding",
        "chunked",
      );
      expect(res.write).toHaveBeenCalledTimes(3); // 1 transcription + 1 audio + 1 end
      expect(res.end).toHaveBeenCalled();

      // Verify chunks are valid JSON
      const parsed = res.writtenChunks.map((c: string) => JSON.parse(c.trim()));
      expect(parsed[0].type).toBe("transcription");
      expect(parsed[0].text).toBe("Hello, how are you?");
      expect(parsed[1].type).toBe("audio");
      expect(parsed[2].type).toBe("end");

      expect(mockVoiceService.recordSttUsage).toHaveBeenCalledTimes(1);
      expect(mockVoiceService.recordSttUsage).toHaveBeenCalledWith(
        mockSttResult,
        {
          organizationId: "org-id",
          agentId: AGENT_ID,
          chatSessionId: "session-123",
          channel: "VOICE",
        },
      );
      expect(mockVoiceService.streamingTTS.mock.calls[0][4]).toEqual({
        organizationId: "org-id",
        agentId: AGENT_ID,
        chatSessionId: "session-123",
        channel: "VOICE",
      });
    });

    it("finishes and saves the whole reply when the visitor disconnects mid-reply, without more audio", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);
      const res = createMockStreamingResponse();
      let disconnect!: () => void;
      (res.on as jest.Mock).mockImplementation(
        (event: string, handler: () => void) => {
          if (event === "close") disconnect = handler;
          return res;
        },
      );

      async function* mockVoiceStream() {
        yield {
          type: "audio" as const,
          sentenceIndex: 0,
          text: "Hello!",
          audio: "base64audio",
          audioFormat: "audio/mp3",
          audioDurationMs: 1000,
          ttsLatencyMs: 50,
        };
        disconnect();
        yield {
          type: "audio" as const,
          sentenceIndex: 1,
          text: "How can I help?",
          audio: "",
          audioFormat: "audio/mp3",
          audioDurationMs: null,
          ttsLatencyMs: 0,
        };
        yield {
          type: "end" as const,
          fullText: "Hello! How can I help?",
          totalSentences: 2,
        };
      }
      mockVoiceService.streamingTTS.mockReturnValue(mockVoiceStream());

      await controller.voiceConversation(
        createMockAudioFile(),
        { agentId: AGENT_ID, sessionId: SESSION_ID },
        createMockRequest({ accept: "application/x-ndjson" }),
        res,
      );

      const llmSignal = mockDirectChatService.stream.mock.calls[0][0]
        .abortSignal as AbortSignal;
      const stopSpeaking = mockVoiceService.streamingTTS.mock
        .calls[0][5] as AbortSignal;
      expect(llmSignal.aborted).toBe(false);
      expect(stopSpeaking.aborted).toBe(true);
      // transcription + the first sentence; nothing written after the disconnect
      expect(res.write).toHaveBeenCalledTimes(2);
      expect(res.end).not.toHaveBeenCalled();
      expect(mockChatService.saveAssistantMessage).toHaveBeenCalledWith(
        mockSession,
        "Hello! How can I help?",
        expect.any(Object),
      );
      expect(mockVoiceEventLogger.logReplySent).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ clientDisconnected: true }),
        }),
      );
      expect(mockVoiceEventLogger.logStreamFailed).not.toHaveBeenCalled();
    });

    it("notices a visitor who left during transcription: no audio, reply still saved", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);
      const res = Object.assign(createMockStreamingResponse(), {
        destroyed: true,
      });
      async function* mockVoiceStream() {
        yield {
          type: "end" as const,
          fullText: "Hello! How can I help?",
          totalSentences: 1,
        };
      }
      mockVoiceService.streamingTTS.mockReturnValue(mockVoiceStream());

      await controller.voiceConversation(
        createMockAudioFile(),
        { agentId: AGENT_ID, sessionId: SESSION_ID },
        createMockRequest({ accept: "application/x-ndjson" }),
        res,
      );

      const stopSpeaking = mockVoiceService.streamingTTS.mock
        .calls[0][5] as AbortSignal;
      expect(stopSpeaking.aborted).toBe(true);
      expect(mockChatService.saveAssistantMessage).toHaveBeenCalledWith(
        mockSession,
        "Hello! How can I help?",
        expect.any(Object),
      );
      expect(mockVoiceEventLogger.logReplySent).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ clientDisconnected: true }),
        }),
      );
    });

    it("ends a turn that stalls after the visitor left at the idle watchdog, as a timeout", async () => {
      jest.useFakeTimers();
      try {
        mockVoiceService.transcribe.mockResolvedValue(mockSttResult);
        const res = createMockStreamingResponse();
        let disconnect!: () => void;
        (res.on as jest.Mock).mockImplementation(
          (event: string, handler: () => void) => {
            if (event === "close") disconnect = handler;
            return res;
          },
        );
        let markStalled!: () => void;
        const stalled = new Promise<void>((resolve) => (markStalled = resolve));
        async function* mockVoiceStream() {
          yield {
            type: "audio" as const,
            sentenceIndex: 0,
            text: "Hello!",
            audio: "base64audio",
            audioFormat: "audio/mp3",
            audioDurationMs: 1000,
            ttsLatencyMs: 50,
          };
          disconnect();
          const llmSignal = mockDirectChatService.stream.mock.calls[0][0]
            .abortSignal as AbortSignal;
          markStalled();
          await new Promise((resolve) =>
            llmSignal.addEventListener("abort", resolve),
          );
        }
        mockVoiceService.streamingTTS.mockReturnValue(mockVoiceStream());

        const turn = controller.voiceConversation(
          createMockAudioFile(),
          { agentId: AGENT_ID, sessionId: SESSION_ID },
          createMockRequest({ accept: "application/x-ndjson" }),
          res,
        );
        await stalled;
        await jest.advanceTimersByTimeAsync(26_000);
        await turn;

        expect(mockVoiceEventLogger.logStreamFailed).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "timeout", clientAborted: true }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it("handover pause: captures the inbound once (no double-persist) and skips the AI", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);
      // Once, so it can't leak into sibling tests (default stays false).
      mockChatService.isPausedForHuman.mockReturnValueOnce(true);

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockStreamingResponse();

      await controller.voiceConversation(audioFile, dto, req, res);

      // recordPausedInbound persists the transcript — saveUserMessage must NOT
      // also run (that was the double-persist bug that reordering fixed).
      expect(mockChatService.recordPausedInbound).toHaveBeenCalledTimes(1);
      expect(mockChatService.saveUserMessage).not.toHaveBeenCalled();
      // Caller still sees the transcription + a 'paused' chunk; no AI stream.
      const parsed = res.writtenChunks.map((c: string) => JSON.parse(c.trim()));
      expect(
        parsed.some((c: { type: string }) => c.type === "transcription"),
      ).toBe(true);
      expect(parsed.some((c: { type: string }) => c.type === "paused")).toBe(
        true,
      );
      expect(mockVoiceService.streamingTTS).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalled();
    });

    it("emits a handover chunk when a voice turn escalates to a human", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);
      mockChatService.maybeEscalateToHuman.mockResolvedValueOnce(true);
      mockVoiceService.streamingTTS.mockReturnValue(
        (async function* () {
          yield { type: "end" as const, fullText: "ok", totalSentences: 0 };
        })(),
      );

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockStreamingResponse();

      await controller.voiceConversation(audioFile, dto, req, res);

      // The widget reads this chunk to show the "connecting" line + start polling.
      const handover = res.writtenChunks
        .map((c: string) => JSON.parse(c.trim()))
        .find((c: { type: string }) => c.type === "handover");
      expect(handover).toBeDefined();
      expect(handover.handoverState).toBe("REQUESTED");
    });

    it("should write error chunk on streaming failure", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);

      // eslint-disable-next-line require-yield
      async function* failingStream(): AsyncGenerator<never> {
        throw new Error("TTS provider crashed");
      }
      mockVoiceService.streamingTTS.mockReturnValue(failingStream());

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockStreamingResponse();

      await controller.voiceConversation(audioFile, dto, req, res);

      expect(res.end).toHaveBeenCalled();
      // Should have written an error chunk
      const errorChunks = res.writtenChunks
        .map((c: string) => JSON.parse(c.trim()))
        .filter((c: { type: string }) => c.type === "error");
      expect(errorChunks.length).toBe(1);
      expect(errorChunks[0].errorCode).toBeDefined();
    });

    it("should save assistant message after streaming completes", async () => {
      mockVoiceService.transcribe.mockResolvedValue(mockSttResult);

      async function* mockVoiceStream() {
        yield {
          type: "audio" as const,
          sentenceIndex: 0,
          text: "Hello!",
          audio: "base64audio",
          audioFormat: "audio/mp3",
          audioDurationMs: 1000,
          ttsLatencyMs: 50,
        };
        yield { type: "end" as const, fullText: "Hello!", totalSentences: 1 };
      }
      mockVoiceService.streamingTTS.mockReturnValue(mockVoiceStream());

      const audioFile = createMockAudioFile();
      const dto = { agentId: AGENT_ID, sessionId: SESSION_ID };
      const req = createMockRequest({ accept: "application/x-ndjson" });
      const res = createMockStreamingResponse();

      await controller.voiceConversation(audioFile, dto, req, res);

      expect(mockChatService.saveAssistantMessage).toHaveBeenCalledWith(
        mockSession,
        "Hello!",
        expect.objectContaining({
          inputType: "voice",
          streaming: true,
          totalSentences: 1,
          timeToFirstChunkMs: expect.any(Number),
        }),
      );
    });
  });
});
