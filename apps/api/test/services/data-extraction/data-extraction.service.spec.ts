import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import {
  DataExtractionService,
  findLeadPageUrl,
  personName,
} from "../../../src/services/data-extraction.service";
import { PrismaService } from "../../../src/services/prisma.service";
import { AiClassifierService } from "../../../src/common/ai/ai-classifier.service";
import { InternalEventLogger } from "../../../src/common/events/internal.logger";
import { CryptoService } from "../../../src/common/crypto/crypto.service";
import { PiiTokenizerService } from "../../../src/modules/pii/pii-tokenizer.service";
import { HeartbeatService } from "../../../src/modules/monitoring/heartbeat.service";

describe("DataExtractionService", () => {
  let service: DataExtractionService;

  const mockPrisma = {
    chatSession: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    collectedData: { upsert: jest.fn() },
  };
  const mockAi = { extractFields: jest.fn() };
  const mockConfig = { get: jest.fn() };
  // Passthrough crypto: tests assert on plaintext; encryption is unit-tested
  // separately in crypto.service.spec.ts. Implementations are (re)applied in
  // beforeEach because jest.config has resetMocks: true.
  const mockCrypto = {
    encryptFieldValues: jest.fn(),
    decryptFieldValues: jest.fn(),
  };
  // Vault rehydration: passthrough (detokenise is a no-op when messages have no
  // tokens). The vault itself is unit-tested in pii-tokenizer.service.spec.ts.
  const mockPiiTokenizer = { forSession: jest.fn() };
  const mockHeartbeat = { ping: jest.fn() };

  const sessionId = "sess-1";

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCrypto.encryptFieldValues.mockImplementation(
      (d: Record<string, unknown>) => d,
    );
    mockCrypto.decryptFieldValues.mockImplementation(
      (d: Record<string, unknown> | null | undefined) => d ?? {},
    );
    mockConfig.get.mockReturnValue(undefined); // use defaults; timer not started (.compile doesn't call onModuleInit)
    mockPiiTokenizer.forSession.mockResolvedValue({
      detokenize: (s: string) => s,
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        DataExtractionService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: AiClassifierService, useValue: mockAi },
        { provide: ConfigService, useValue: mockConfig },
        {
          provide: InternalEventLogger,
          useValue: {
            logStarted: jest.fn(),
            logCompleted: jest.fn(),
            logFailed: jest.fn(),
          },
        },
        { provide: CryptoService, useValue: mockCrypto },
        { provide: PiiTokenizerService, useValue: mockPiiTokenizer },
        { provide: HeartbeatService, useValue: mockHeartbeat },
      ],
    }).compile();
    service = moduleRef.get(DataExtractionService);
  });

  const baseSession = (overrides: Record<string, unknown> = {}) => ({
    agentId: "agent-1",
    agent: {
      organizationId: "org-1",
      dataFields: [
        { key: "email", label: "Email", type: "EMAIL", description: null },
        { key: "age", label: "Age", type: "NUMBER", description: null },
      ],
    },
    messages: [
      { role: "USER", content: "hi my email is a@b.com" },
      { role: "ASSISTANT", content: "thanks" },
    ],
    collectedData: null,
    ...overrides,
  });

  describe("scheduleExtraction()", () => {
    it("stamps a future extractionDueAt on the session", async () => {
      mockPrisma.chatSession.update.mockResolvedValue({});
      const before = Date.now();
      await service.scheduleExtraction(sessionId);

      expect(mockPrisma.chatSession.update).toHaveBeenCalledTimes(1);
      const arg = mockPrisma.chatSession.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: sessionId });
      expect(arg.data.extractionDueAt).toBeInstanceOf(Date);
      expect(
        (arg.data.extractionDueAt as Date).getTime(),
      ).toBeGreaterThanOrEqual(before);
    });

    it("waits 90 seconds after the message by default", async () => {
      mockPrisma.chatSession.update.mockResolvedValue({});
      const before = Date.now();
      await service.scheduleExtraction(sessionId);

      const dueAt = mockPrisma.chatSession.update.mock.calls[0][0].data
        .extractionDueAt as Date;
      expect(dueAt.getTime()).toBeGreaterThanOrEqual(before + 90_000);
    });

    it("swallows DB errors (must never break the reply)", async () => {
      mockPrisma.chatSession.update.mockRejectedValue(new Error("db down"));
      await expect(
        service.scheduleExtraction(sessionId),
      ).resolves.toBeUndefined();
    });
  });

  describe("extractForSession()", () => {
    it("returns 'empty' (no LLM) when the session is missing", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(null);
      expect(await service.extractForSession(sessionId)).toBe("empty");
      expect(mockAi.extractFields).not.toHaveBeenCalled();
    });

    it("returns 'empty' (no LLM) when the agent has no fields", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(
        baseSession({ agent: { dataFields: [] } }),
      );
      expect(await service.extractForSession(sessionId)).toBe("empty");
      expect(mockAi.extractFields).not.toHaveBeenCalled();
    });

    it("returns 'empty' (no LLM) when there are no messages", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(
        baseSession({ messages: [] }),
      );
      expect(await service.extractForSession(sessionId)).toBe("empty");
      expect(mockAi.extractFields).not.toHaveBeenCalled();
    });

    it("returns 'captured' and upserts mapped values", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(baseSession());
      mockAi.extractFields.mockResolvedValue({ email: "a@b.com" });
      mockPrisma.collectedData.upsert.mockResolvedValue({});

      expect(await service.extractForSession(sessionId)).toBe("captured");
      // EMAIL → string, NUMBER → number mapping passed to the extractor.
      expect(mockAi.extractFields).toHaveBeenCalledWith(
        expect.any(String),
        [
          {
            key: "email",
            label: "Email",
            jsonType: "string",
            description: null,
          },
          { key: "age", label: "Age", jsonType: "number", description: null },
        ],
        // Usage scope for the cost ledger (ADR-0012).
        expect.objectContaining({ chatSessionId: sessionId }),
      );
      expect(mockPrisma.collectedData.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { chatSessionId: sessionId },
          create: expect.objectContaining({
            agentId: "agent-1",
            chatSessionId: sessionId,
            data: { email: "a@b.com" },
          }),
        }),
      );
    });

    describe("NAME fields (VAPT 2026-11-25: HTML typed as a name)", () => {
      const withName = () =>
        baseSession({
          agent: {
            organizationId: "org-1",
            dataFields: [
              { key: "name", label: "Name", type: "NAME", description: null },
              {
                key: "email",
                label: "Email",
                type: "EMAIL",
                description: null,
              },
            ],
          },
        });

      it("drops a name that is not a person's name and keeps the rest of the lead", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(withName());
        mockAi.extractFields.mockResolvedValue({
          name: '<iframe src="https://www.google.com"></iframe>',
          email: "a@b.com",
        });
        mockPrisma.collectedData.upsert.mockResolvedValue({});

        expect(await service.extractForSession(sessionId)).toBe("captured");
        expect(mockPrisma.collectedData.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ data: { email: "a@b.com" } }),
          }),
        );
      });

      it("stores nothing when the only value was a junk name", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(withName());
        mockAi.extractFields.mockResolvedValue({
          name: "%253Ch1%253EHTML%253C%252Fh1%253E",
        });

        expect(await service.extractForSession(sessionId)).toBe("empty");
        expect(mockPrisma.collectedData.upsert).not.toHaveBeenCalled();
      });

      it("stores a real name with its spaces tidied", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(withName());
        mockAi.extractFields.mockResolvedValue({ name: "  Rahul   Mehta " });
        mockPrisma.collectedData.upsert.mockResolvedValue({});

        await service.extractForSession(sessionId);
        expect(mockPrisma.collectedData.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ data: { name: "Rahul Mehta" } }),
          }),
        );
      });

      it("records the drop in event_logs with the field key, never the value", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(withName());
        mockAi.extractFields.mockResolvedValue({
          name: "<img src=x onerror=alert(1)>",
          email: "a@b.com",
        });
        mockPrisma.collectedData.upsert.mockResolvedValue({});
        const internalLog = (
          service as unknown as { internalLog: InternalEventLogger }
        ).internalLog;

        await service.extractForSession(sessionId);
        expect(internalLog.logCompleted).toHaveBeenCalledWith(
          "DATA_FIELD_VALUE_REJECTED",
          expect.objectContaining({
            agentId: "agent-1",
            sessionId,
            metadata: {
              field: "name",
              type: "NAME",
              reason: "not_a_person_name",
            },
          }),
        );
        expect(
          JSON.stringify(jest.mocked(internalLog.logCompleted).mock.calls),
        ).not.toContain("onerror");
      });

      it("removes a junk name stored before this check when the chat is re-extracted", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue({
          ...withName(),
          collectedData: {
            data: { name: "<iframe></iframe>", email: "old@b.com" },
            pageUrl: null,
          },
        });
        mockAi.extractFields.mockResolvedValue({ email: "a@b.com" });
        mockPrisma.collectedData.upsert.mockResolvedValue({});

        await service.extractForSession(sessionId);
        const arg = mockPrisma.collectedData.upsert.mock.calls[0][0];
        expect(arg.update.data).toEqual({ email: "a@b.com" });
      });

      it("takes the lead's page from a kept value, not from the dropped junk name", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(
          baseSession({
            agent: { ...withName().agent, capturePageUrl: true },
            messages: [
              {
                role: "USER",
                content: "my name is <iframe></iframe>",
                pageUrl: "https://s.com/pricing",
              },
              {
                role: "USER",
                content: "email a@b.com",
                pageUrl: "https://s.com/contact",
              },
            ],
          }),
        );
        mockAi.extractFields.mockResolvedValue({
          name: "<iframe></iframe>",
          email: "a@b.com",
        });
        mockPrisma.collectedData.upsert.mockResolvedValue({});

        await service.extractForSession(sessionId);
        const arg = mockPrisma.collectedData.upsert.mock.calls[0][0];
        expect(arg.create.pageUrl).toBe("https://s.com/contact");
      });

      it("tells the extractor a NAME field is the person's own name", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(withName());
        mockAi.extractFields.mockResolvedValue({});

        await service.extractForSession(sessionId);
        const fields = mockAi.extractFields.mock.calls[0][1];
        expect(fields[0].description).toMatch(/person's own name/);
        expect(fields[1].description).toBeNull();
      });
    });

    describe("the business's own contact details are not the visitor's", () => {
      const contactFields = [
        { key: "email", label: "Email", type: "EMAIL", description: null },
        { key: "phone", label: "Phone", type: "PHONE", description: null },
        { key: "city", label: "City", type: "STRING", description: null },
      ];
      const chat = (
        messages: Array<{ role: string; content: string }>,
        agent: Record<string, unknown> = {},
      ) =>
        baseSession({
          agent: {
            organizationId: "org-1",
            dataFields: contactFields,
            systemPrompt:
              "You are the assistant of Acme. Office: 022-2345 6789.",
            knowledge: { content: "Write to Support@Acme.com for help." },
            ...agent,
          },
          messages,
        });
      const stored = () =>
        mockPrisma.collectedData.upsert.mock.calls[0][0].create.data;
      const extract = async (
        messages: Array<{ role: string; content: string }>,
        values: Record<string, unknown>,
        agent?: Record<string, unknown>,
      ) => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(
          chat(messages, agent),
        );
        mockAi.extractFields.mockResolvedValue(values);
        return service.extractForSession(sessionId);
      };

      beforeEach(() => {
        mockPrisma.collectedData.upsert.mockResolvedValue({});
      });

      it("drops the email in the knowledge base and the phone in the prompt", async () => {
        const outcome = await extract(
          [
            { role: "USER", content: "I am in Pune, how do I reach you?" },
            {
              role: "ASSISTANT",
              content: "Write to support@acme.com or call 022-2345 6789.",
            },
          ],
          {
            email: "support@acme.com",
            phone: "+91 22 2345 6789",
            city: "Pune",
          },
        );

        expect(outcome).toBe("captured");
        expect(stored()).toEqual({ city: "Pune" });
      });

      it("stores nothing when the business's detail was the only value", async () => {
        const outcome = await extract(
          [{ role: "USER", content: "how do I reach you?" }],
          { email: "support@acme.com" },
        );

        expect(outcome).toBe("empty");
        expect(mockPrisma.collectedData.upsert).not.toHaveBeenCalled();
      });

      it("keeps the business's detail when the visitor wrote it as their own", async () => {
        await extract(
          [{ role: "USER", content: "I work there, I am SUPPORT@acme.com" }],
          { email: "support@acme.com" },
        );

        expect(stored()).toEqual({ email: "support@acme.com" });
      });

      it.each([
        [
          "typed in capitals and with spaces",
          "Rahul@Gmail.com and 98765 43210",
          "So rahul@gmail.com and +91 9876543210, right?",
          { email: "rahul@gmail.com", phone: "+919876543210" },
        ],
        [
          "a 7-digit office number",
          "office line 2345678",
          "Thanks, 2345678 it is.",
          { phone: "2345678" },
        ],
        [
          "an email spelled out in words",
          "rahul one two three at gmail dot com",
          "Got it: rahul123@gmail.com",
          { email: "rahul123@gmail.com" },
        ],
        [
          "a number in Devanagari digits",
          "मेरा नंबर ९८७६५४३२१० है",
          "आपका नंबर 9876543210 है?",
          { phone: "9876543210" },
        ],
        [
          "a number in spoken words",
          "nine eight seven six five four three two one zero",
          "98765 43210?",
          { phone: "9876543210" },
        ],
        [
          "a +91 number the bot repeats with a leading zero",
          "+91 98765 43210",
          "098765 43210, noted.",
          { phone: "09876543210" },
        ],
        [
          "an email the bot corrected and the visitor confirmed",
          "rahul@gmial.com",
          "Did you mean rahul@gmail.com?",
          { email: "rahul@gmail.com" },
        ],
      ])(
        "keeps the visitor's own detail: %s",
        async (_case, visitorSaid, botSaid, values) => {
          await extract(
            [
              { role: "USER", content: visitorSaid },
              { role: "ASSISTANT", content: botSaid },
            ],
            values,
          );

          expect(stored()).toEqual(values);
        },
      );

      it("keeps a number a human teammate wrote, which may be a read-back", async () => {
        await extract(
          [
            { role: "USER", content: "call me on my usual number" },
            { role: "HUMAN_AGENT", content: "Is it still 98200 12345?" },
          ],
          { phone: "9820012345" },
        );

        expect(stored()).toEqual({ phone: "9820012345" });
      });

      it("keeps everything when the agent has no prompt and no knowledge base", async () => {
        await extract(
          [{ role: "USER", content: "reach me" }],
          { email: "support@acme.com" },
          { systemPrompt: null, knowledge: null },
        );

        expect(stored()).toEqual({ email: "support@acme.com" });
      });

      it("never applies to other field types", async () => {
        await extract([{ role: "USER", content: "yes that one" }], {
          city: "Acme",
        });

        expect(stored()).toEqual({ city: "Acme" });
      });

      it("records the drop with the field key, never the value", async () => {
        const internalLog = (
          service as unknown as { internalLog: InternalEventLogger }
        ).internalLog;

        await extract([{ role: "USER", content: "how do I reach you?" }], {
          email: "support@acme.com",
        });

        expect(internalLog.logCompleted).toHaveBeenCalledWith(
          "DATA_FIELD_VALUE_REJECTED",
          expect.objectContaining({
            metadata: {
              field: "email",
              type: "EMAIL",
              reason: "business_contact",
            },
          }),
        );
        expect(
          JSON.stringify(jest.mocked(internalLog.logCompleted).mock.calls),
        ).not.toContain("acme");
      });
    });

    it("merges new values over previously captured data", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(
        baseSession({ collectedData: { data: { name: "Dhruv" } } }),
      );
      mockAi.extractFields.mockResolvedValue({ email: "a@b.com" });
      mockPrisma.collectedData.upsert.mockResolvedValue({});

      await service.extractForSession(sessionId);

      expect(mockPrisma.collectedData.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            data: { name: "Dhruv", email: "a@b.com" },
          }),
        }),
      );
    });

    describe("lead page URL (ADR-0020)", () => {
      const pagedSession = (overrides: Record<string, unknown> = {}) =>
        baseSession({
          agent: { ...baseSession().agent, capturePageUrl: true },
          messages: [
            { role: "USER", content: "hello", pageUrl: "https://s.com/" },
            { role: "ASSISTANT", content: "hi", pageUrl: null },
            {
              role: "USER",
              content: "my email is a@b.com",
              pageUrl: "https://s.com/pricing",
            },
            { role: "USER", content: "bye", pageUrl: "https://s.com/blog" },
          ],
          ...overrides,
        });

      beforeEach(() => {
        mockAi.extractFields.mockResolvedValue({ email: "a@b.com" });
        mockPrisma.collectedData.upsert.mockResolvedValue({});
      });

      it("stores the page of the message that held the captured value", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(pagedSession());

        await service.extractForSession(sessionId);

        const arg = mockPrisma.collectedData.upsert.mock.calls[0][0];
        expect(arg.create.pageUrl).toBe("https://s.com/pricing");
        expect(arg.update.pageUrl).toBe("https://s.com/pricing");
      });

      it("a fallback guess never moves a page that is already stored", async () => {
        // The value is not in any message, so the result is only a guess.
        mockAi.extractFields.mockResolvedValue({ email: "other@x.com" });
        mockPrisma.chatSession.findUnique.mockResolvedValue(
          pagedSession({
            collectedData: { data: {}, pageUrl: "https://s.com/landing" },
          }),
        );

        await service.extractForSession(sessionId);

        const arg = mockPrisma.collectedData.upsert.mock.calls[0][0];
        expect(arg.update).not.toHaveProperty("pageUrl");
      });

      it("a real match replaces a stored fallback guess", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(
          pagedSession({
            collectedData: { data: {}, pageUrl: "https://s.com/blog" },
          }),
        );

        await service.extractForSession(sessionId);

        const arg = mockPrisma.collectedData.upsert.mock.calls[0][0];
        expect(arg.update.pageUrl).toBe("https://s.com/pricing");
      });

      it("stores the latest page as a guess when the slot is empty and nothing matches", async () => {
        mockAi.extractFields.mockResolvedValue({ email: "other@x.com" });
        mockPrisma.chatSession.findUnique.mockResolvedValue(pagedSession());

        await service.extractForSession(sessionId);

        const arg = mockPrisma.collectedData.upsert.mock.calls[0][0];
        expect(arg.create.pageUrl).toBe("https://s.com/blog");
      });

      it("stores no page when the agent switch is off", async () => {
        mockPrisma.chatSession.findUnique.mockResolvedValue(
          pagedSession({
            agent: { ...baseSession().agent, capturePageUrl: false },
          }),
        );

        await service.extractForSession(sessionId);

        const arg = mockPrisma.collectedData.upsert.mock.calls[0][0];
        expect(arg.create.pageUrl).toBeNull();
        expect(arg.update).not.toHaveProperty("pageUrl");
      });
    });

    it("returns 'empty' and writes nothing when no values are found", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(baseSession());
      mockAi.extractFields.mockResolvedValue({});
      expect(await service.extractForSession(sessionId)).toBe("empty");
      expect(mockPrisma.collectedData.upsert).not.toHaveBeenCalled();
    });

    it("returns 'retry' when the extractor couldn't run (null)", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(baseSession());
      mockAi.extractFields.mockResolvedValue(null);
      expect(await service.extractForSession(sessionId)).toBe("retry");
      expect(mockPrisma.collectedData.upsert).not.toHaveBeenCalled();
    });

    it("feeds the extractor TOKENS and detokenizes its OUTPUT (no raw VAULT to LLM)", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(
        baseSession({
          agent: {
            organizationId: "org-1",
            dataFields: [
              {
                key: "bank_account",
                label: "Bank account",
                type: "STRING",
                description: null,
              },
            ],
          },
          messages: [
            { role: "USER", content: "my bank account is [BANK_ACCOUNT_1]" },
          ],
        }),
      );
      // The vault maps the token back to the real value — applied to the
      // extractor's OUTPUT, not its input.
      mockPiiTokenizer.forSession.mockResolvedValue({
        detokenize: (s: string) =>
          s.replace("[BANK_ACCOUNT_1]", "998877665544"),
      });
      mockAi.extractFields.mockResolvedValue({
        bank_account: "[BANK_ACCOUNT_1]",
      });
      mockPrisma.collectedData.upsert.mockResolvedValue({});

      expect(await service.extractForSession(sessionId)).toBe("captured");

      // The extractor received the TOKEN, never the real number.
      const transcriptArg = mockAi.extractFields.mock.calls[0][0] as string;
      expect(transcriptArg).toContain("[BANK_ACCOUNT_1]");
      expect(transcriptArg).not.toContain("998877665544");

      // The STORED value is the detokenized real number (crypto is passthrough here).
      expect(mockPrisma.collectedData.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            data: { bank_account: "998877665544" },
          }),
        }),
      );
    });

    it("drops SYSTEM rows and labels HUMAN_AGENT as [ASSISTANT] in the transcript", async () => {
      mockPrisma.chatSession.findUnique.mockResolvedValue(
        baseSession({
          messages: [
            { role: "USER", content: "hi my email is me@self.com" },
            { role: "ASSISTANT", content: "reach us at support@biz.com" },
            { role: "SYSTEM", content: "Dhruv took over. AI paused" },
            {
              role: "HUMAN_AGENT",
              content: "this is Dhruv, ping me at dhruv@biz.com",
            },
          ],
        }),
      );
      mockAi.extractFields.mockResolvedValue({ email: "me@self.com" });
      mockPrisma.collectedData.upsert.mockResolvedValue({});

      await service.extractForSession(sessionId);

      const transcript = mockAi.extractFields.mock.calls[0][0] as string;
      expect(transcript).toContain("[USER]: hi my email is me@self.com");
      // A human teammate is the business's side — never tagged [USER].
      expect(transcript).toContain(
        "[ASSISTANT]: this is Dhruv, ping me at dhruv@biz.com",
      );
      // SYSTEM event lines never reach the LLM.
      expect(transcript).not.toContain("took over");
      expect(transcript).not.toContain("[SYSTEM]");
    });
  });

  describe("runDuePass()", () => {
    it("returns 0 and extracts nothing when none are due", async () => {
      mockPrisma.chatSession.findMany.mockResolvedValue([]);
      const spy = jest.spyOn(service, "extractForSession");
      expect(await service.runDuePass()).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    });

    it("records exactly one COMPLETED row on an idle pass (cron liveness)", async () => {
      mockPrisma.chatSession.findMany.mockResolvedValue([]);
      const internalLog = (
        service as unknown as { internalLog: InternalEventLogger }
      ).internalLog;

      await service.runDuePass();

      expect(internalLog.logStarted).not.toHaveBeenCalled();
      expect(internalLog.logCompleted).toHaveBeenCalledTimes(1);
      expect(internalLog.logCompleted).toHaveBeenCalledWith(
        "DATA_EXTRACTION_RUN_COMPLETED",
        expect.objectContaining({ metadata: { due: 0, captured: 0 } }),
      );
    });

    it("queries only sessions whose due time has passed", async () => {
      mockPrisma.chatSession.findMany.mockResolvedValue([]);
      await service.runDuePass();
      const arg = mockPrisma.chatSession.findMany.mock.calls[0][0];
      expect(arg.where.extractionDueAt.not).toBeNull();
      expect(arg.where.extractionDueAt.lte).toBeInstanceOf(Date);
    });
  });

  describe("triggerDuePass()", () => {
    it("starts a background pass and is overlap-guarded (no concurrent pass)", async () => {
      // Make the pass hang so it stays "in flight" across the second call.
      let release!: () => void;
      mockPrisma.chatSession.findMany.mockReturnValue(
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
      );

      expect(service.triggerDuePass()).toBe(true); // first starts
      expect(service.triggerDuePass()).toBe(false); // second is a no-op while running

      release();
      await new Promise((r) => setImmediate(r)); // let the pass settle + clear the guard

      expect(service.triggerDuePass()).toBe(true); // free again
    });

    it("pings the heartbeat only once the background pass has finished", async () => {
      let release!: () => void;
      mockPrisma.chatSession.findMany.mockReturnValue(
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
      );

      service.triggerDuePass();
      await new Promise((r) => setImmediate(r));
      expect(mockHeartbeat.ping).not.toHaveBeenCalled(); // started, not done

      release();
      await new Promise((r) => setImmediate(r));
      expect(mockHeartbeat.ping).toHaveBeenCalledWith("DATA_EXTRACTION");
    });

    it("pings the heartbeat on an idle pass with nothing due", async () => {
      mockPrisma.chatSession.findMany.mockResolvedValue([]);

      service.triggerDuePass();
      await new Promise((r) => setImmediate(r));

      expect(mockPrisma.chatSession.findMany).toHaveBeenCalled();
      expect(mockHeartbeat.ping).toHaveBeenCalledWith("DATA_EXTRACTION");
    });

    it("does not ping the heartbeat when the pass fails", async () => {
      mockPrisma.chatSession.findMany.mockRejectedValue(new Error("db down"));

      service.triggerDuePass();
      await new Promise((r) => setImmediate(r));

      expect(mockHeartbeat.ping).not.toHaveBeenCalled();
    });
  });
});

describe("findLeadPageUrl (ADR-0020)", () => {
  const user = (content: string, pageUrl: string | null) => ({
    role: "USER",
    content,
    pageUrl,
  });
  const hit = (pageUrl: string) => ({ pageUrl, matched: true });
  const guess = (pageUrl: string) => ({ pageUrl, matched: false });

  it("returns the page of the first visitor message holding a value", () => {
    expect(
      findLeadPageUrl(
        [
          user("hi", "https://s.com/"),
          user("call me on 98765 43210", "https://s.com/contact"),
          user("again 9876543210", "https://s.com/later"),
        ],
        { phone: "9876543210" },
      ),
    ).toEqual(hit("https://s.com/contact"));
  });

  it("matches a phone typed with dashes", () => {
    expect(
      findLeadPageUrl(
        [
          user("hi", "https://s.com/a"),
          user("98765-43210", "https://s.com/pricing"),
          user("bye", "https://s.com/contact"),
        ],
        { phone: "9876543210" },
      ),
    ).toEqual(hit("https://s.com/pricing"));
  });

  it("does not match part of a longer number", () => {
    expect(
      findLeadPageUrl(
        [
          user("ref 9876543210", "https://s.com/a"),
          user("ok", "https://s.com/b"),
        ],
        { pin: "43210" },
      ),
    ).toEqual(guess("https://s.com/b"));
  });

  it("matches text ignoring case, and plain numbers", () => {
    expect(
      findLeadPageUrl(
        [
          user("hi", "https://s.com/a"),
          user("ME@X.COM, 42 seats", "https://s.com/b"),
        ],
        { email: "me@x.com" },
      ),
    ).toEqual(hit("https://s.com/b"));
    expect(
      findLeadPageUrl(
        [
          user("hi", "https://s.com/a"),
          user("we need 1500 units", "https://s.com/b"),
        ],
        { qty: 1500 },
      ),
    ).toEqual(hit("https://s.com/b"));
  });

  it("matches text only as a whole word", () => {
    expect(
      findLeadPageUrl(
        [
          user("planning a trip yesterday", "https://s.com/blog"),
          user("I am Ann", "https://s.com/contact"),
        ],
        { name: "Ann", consent: "yes" },
      ),
    ).toEqual(hit("https://s.com/contact"));
  });

  it("matches a multi-word value across extra spaces", () => {
    expect(
      findLeadPageUrl(
        [
          user("hi", "https://s.com/a"),
          user("name: Ravi   Kumar", "https://s.com/b"),
        ],
        { name: "Ravi Kumar" },
      ),
    ).toEqual(hit("https://s.com/b"));
  });

  it("matches PII tokens, because messages and raw values use the same tokens", () => {
    expect(
      findLeadPageUrl(
        [
          user("hi", "https://s.com/a"),
          user("pan [PAN_1]", "https://s.com/kyc"),
        ],
        { pan: "[PAN_1]" },
      ),
    ).toEqual(hit("https://s.com/kyc"));
  });

  it("falls back to the latest visitor page, marked as a guess, when no message holds a value", () => {
    expect(
      findLeadPageUrl(
        [
          user("hi", "https://s.com/a"),
          { role: "ASSISTANT", content: "ok", pageUrl: null },
          user("my name is Ravi Kumar", "https://s.com/b"),
          user("thanks", null),
        ],
        { name: "R. Kumar-Singh" },
      ),
    ).toEqual(guess("https://s.com/b"));
  });

  it("skips values too short to match safely, and booleans", () => {
    expect(
      findLeadPageUrl(
        [user("no", "https://s.com/a"), user("ok then", "https://s.com/b")],
        { answer: "no", agreed: true },
      ),
    ).toEqual(guess("https://s.com/b"));
  });

  it("returns null when no visitor message has a page", () => {
    expect(
      findLeadPageUrl([user("a@b.com", null)], { email: "a@b.com" }),
    ).toBeNull();
  });
});

describe("personName", () => {
  it.each([
    ["Rahul Mehta", "Rahul Mehta"],
    ["राहुल शर्मा", "राहुल शर्मा"],
    ["A. P. J. Kalam", "A. P. J. Kalam"],
    ["Anne-Marie D'Souza", "Anne-Marie D'Souza"],
    ["  Priya   Shah ", "Priya Shah"],
    // iOS and macOS type a curly apostrophe by default.
    ["Anne D’Souza", "Anne D’Souza"],
    // Malayalam (and some Indic and Persian names) use an invisible joiner.
    ["നിര്‍മ്മല", "നിര്‍മ്മല"],
  ])("keeps a real name: %s", (input, expected) => {
    expect(personName(input)).toBe(expected);
  });

  it.each([
    '<iframe src="https://www.google.com" title="test"></iframe>',
    "<img src=x onerror=alert(1)>",
    "%253Ch1%253EHTML%253C%252Fh1%253E",
    "123<h1>HTML</h1>123",
    "Rahul123",
    "9930973651",
    "javascript:alert(1)",
    "@rahul",
    "R",
    "x".repeat(81),
  ])("rejects: %s", (input) => {
    expect(personName(input)).toBeNull();
  });
});
