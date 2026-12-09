import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { DataExtractionService } from "../../../src/services/data-extraction.service";
import { PrismaService } from "../../../src/services/prisma.service";
import { AiClassifierService } from "../../../src/common/ai/ai-classifier.service";
import { InternalEventLogger } from "../../../src/common/events/internal.logger";
import { CryptoService } from "../../../src/common/crypto/crypto.service";
import { PiiTokenizerService } from "../../../src/modules/pii/pii-tokenizer.service";
import { HeartbeatService } from "../../../src/modules/monitoring/heartbeat.service";

type Row = { id: string; extractionDueAt: Date | null };
type MarkerWhere = { id: string; extractionDueAt: Date };

const sameInstant = (a: Date | null, b: Date | null) =>
  a?.getTime() === b?.getTime();

/** One shared table, as two API instances see one database. */
function sharedSessionTable(rows: Row[]) {
  const table = new Map(rows.map((r) => [r.id, { ...r }]));
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return {
    table,
    chatSession: {
      findMany: async ({ take }: { take: number }) => {
        await tick();
        const now = Date.now();
        return [...table.values()]
          .filter(
            (r) => r.extractionDueAt && r.extractionDueAt.getTime() <= now,
          )
          .sort(
            (a, b) =>
              a.extractionDueAt!.getTime() - b.extractionDueAt!.getTime(),
          )
          .slice(0, take)
          .map((r) => ({ ...r }));
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: MarkerWhere;
        data: { extractionDueAt: Date | null };
      }) => {
        await tick();
        const row = table.get(where.id);
        if (!row || !sameInstant(row.extractionDueAt, where.extractionDueAt)) {
          return { count: 0 };
        }
        row.extractionDueAt = data.extractionDueAt;
        return { count: 1 };
      },
    },
  };
}

async function buildInstance(prisma: unknown): Promise<DataExtractionService> {
  const moduleRef = await Test.createTestingModule({
    providers: [
      DataExtractionService,
      { provide: PrismaService, useValue: prisma },
      { provide: AiClassifierService, useValue: { extractFields: jest.fn() } },
      { provide: ConfigService, useValue: { get: () => undefined } },
      {
        provide: InternalEventLogger,
        useValue: {
          logStarted: jest.fn(),
          logCompleted: jest.fn(),
          logFailed: jest.fn(),
        },
      },
      { provide: CryptoService, useValue: {} },
      { provide: PiiTokenizerService, useValue: {} },
      { provide: HeartbeatService, useValue: { ping: jest.fn() } },
    ],
  }).compile();
  return moduleRef.get(DataExtractionService);
}

describe("DataExtractionService on two API instances", () => {
  const dueRows = (count: number): Row[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `s${i + 1}`,
      extractionDueAt: new Date(Date.now() - (count - i) * 1000),
    }));

  const slowExtraction = (
    instance: DataExtractionService,
    seen: string[],
    outcome: "captured" | "retry",
  ) =>
    jest
      .spyOn(instance, "extractForSession")
      .mockImplementation(async (id: string) => {
        seen.push(id);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return outcome;
      });

  it("extracts each due conversation once when both run a pass together", async () => {
    const db = sharedSessionTable(dueRows(6));
    const [a, b] = await Promise.all([buildInstance(db), buildInstance(db)]);
    const extracted: string[] = [];
    slowExtraction(a, extracted, "captured");
    slowExtraction(b, extracted, "captured");

    const [capturedA, capturedB] = await Promise.all([
      a.runDuePass(),
      b.runDuePass(),
    ]);

    expect([...extracted].sort()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
    expect(capturedA + capturedB).toBe(6);
    expect(
      [...db.table.values()].every((r) => r.extractionDueAt === null),
    ).toBe(true);
  });

  it("puts a failed conversation back as due at its original time", async () => {
    const rows = dueRows(2);
    const db = sharedSessionTable(rows);
    const instance = await buildInstance(db);
    slowExtraction(instance, [], "retry");

    await instance.runDuePass();

    for (const row of rows) {
      expect(db.table.get(row.id)!.extractionDueAt).toEqual(
        row.extractionDueAt,
      );
    }
  });

  it("leaves a conversation due when the visitor wrote again during extraction", async () => {
    const db = sharedSessionTable(dueRows(1));
    const instance = await buildInstance(db);
    const rescheduled = new Date(Date.now() + 60_000);
    jest.spyOn(instance, "extractForSession").mockImplementation(async () => {
      db.table.get("s1")!.extractionDueAt = rescheduled;
      return "captured";
    });

    await instance.runDuePass();

    expect(db.table.get("s1")!.extractionDueAt).toEqual(rescheduled);
  });

  describe("run log", () => {
    const logsOf = (instance: DataExtractionService) =>
      (
        instance as unknown as {
          internalLog: Record<
            "logStarted" | "logCompleted" | "logFailed",
            jest.Mock
          >;
        }
      ).internalLog;

    it("writes STARTED and COMPLETED with the counts of a busy pass", async () => {
      const instance = await buildInstance(sharedSessionTable(dueRows(1)));
      slowExtraction(instance, [], "captured");

      await instance.runDuePass();

      expect(logsOf(instance).logStarted).toHaveBeenCalledWith(
        "DATA_EXTRACTION_RUN_STARTED",
        { due: 1 },
      );
      expect(logsOf(instance).logCompleted).toHaveBeenCalledWith(
        "DATA_EXTRACTION_RUN_COMPLETED",
        expect.objectContaining({
          metadata: { due: 1, claimed: 1, captured: 1, retried: 0 },
        }),
      );
    });

    it("writes FAILED, not COMPLETED, when every conversation failed (LLM down)", async () => {
      const instance = await buildInstance(sharedSessionTable(dueRows(2)));
      slowExtraction(instance, [], "retry");

      await instance.runDuePass();

      expect(logsOf(instance).logCompleted).not.toHaveBeenCalled();
      expect(logsOf(instance).logFailed).toHaveBeenCalledWith(
        "DATA_EXTRACTION_RUN_FAILED",
        expect.any(Error),
        { metadata: { due: 2, claimed: 2, retried: 2 } },
      );
    });

    it("writes COMPLETED when only some conversations failed", async () => {
      const instance = await buildInstance(sharedSessionTable(dueRows(2)));
      jest
        .spyOn(instance, "extractForSession")
        .mockResolvedValueOnce("captured")
        .mockResolvedValueOnce("retry");

      await instance.runDuePass();

      expect(logsOf(instance).logFailed).not.toHaveBeenCalled();
      expect(logsOf(instance).logCompleted).toHaveBeenCalledWith(
        "DATA_EXTRACTION_RUN_COMPLETED",
        expect.objectContaining({
          metadata: { due: 2, claimed: 2, captured: 1, retried: 1 },
        }),
      );
    });

    it("does not ping the heartbeat after a pass where every conversation failed", async () => {
      const instance = await buildInstance(sharedSessionTable(dueRows(1)));
      const extract = slowExtraction(instance, [], "retry");
      const heartbeat = (
        instance as unknown as { heartbeat: { ping: jest.Mock } }
      ).heartbeat;

      instance.triggerDuePass();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(extract).toHaveBeenCalled();
      expect(heartbeat.ping).not.toHaveBeenCalled();
    });
  });

  it("does not report a stalled pass when the other instance took every conversation", async () => {
    const db = sharedSessionTable(dueRows(3));
    const instance = await buildInstance(db);
    const extract = jest.spyOn(instance, "extractForSession");
    const takenElsewhere = new Date(Date.now() + 300_000);
    const findMany = db.chatSession.findMany;
    db.chatSession.findMany = async (args) => {
      const due = await findMany(args);
      for (const row of db.table.values()) row.extractionDueAt = takenElsewhere;
      return due;
    };
    const internalLog = (
      instance as unknown as { internalLog: { logFailed: jest.Mock } }
    ).internalLog;

    await instance.runDuePass();

    expect(extract).not.toHaveBeenCalled();
    expect(internalLog.logFailed).not.toHaveBeenCalled();
  });
});
