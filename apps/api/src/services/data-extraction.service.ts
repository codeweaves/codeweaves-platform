import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";

import {
  AiClassifierService,
  type ExtractableField,
} from "../common/ai/ai-classifier.service";

import { PrismaService } from "./prisma.service";
import { CryptoService } from "../common/crypto/crypto.service";
import { PiiTokenizerService } from "../modules/pii/pii-tokenizer.service";
import { InternalEventLogger } from "../common/events/internal.logger";
import { HeartbeatService } from "../modules/monitoring/heartbeat.service";

/** Outcome of one extraction attempt. `retry` leaves the session due. */
type ExtractionOutcome = "captured" | "empty" | "retry";

/**
 * DataExtractionService: pulls an agent's configured data fields out of a
 * finished conversation and stores them in `CollectedData`.
 *
 * Scheduling is Postgres-only — NO Redis/queue:
 *   - `scheduleExtraction()` stamps `ChatSession.extractionDueAt = now + debounce`
 *     after each bot reply, and after each visitor message a human teammate
 *     is handling (each new turn pushes it forward = debounce).
 *   - A built-in timer (this service) calls `runDuePass()` every `pollMs`,
 *     processing every conversation whose due time has passed, then clearing
 *     the marker. The app runs this itself — nothing external to hit.
 *
 * Runs entirely off the reply hot path (zero chat latency) and costs zero Redis
 * commands. See docs/plans/agent-data-and-integrations-plan.md.
 *
 * Deployment note: the in-process timer works on any host that stays running
 * (local dev, always-on servers, Cloud Run with min-instances >= 1). If you
 * ever run somewhere that sleeps when idle and DON'T keep it warm, set
 * DATA_EXTRACT_POLL_ENABLED=false and have an external scheduler POST
 * /internal/data-extraction/run instead.
 */
@Injectable()
export class DataExtractionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DataExtractionService.name);

  private static readonly MAX_PER_PASS = 200;
  /**
   * How long one instance owns a conversation it claimed. Longer than the
   * slowest extraction, so a live claim never expires; short enough that a
   * conversation claimed by an instance that died is picked up again soon.
   */
  private static readonly CLAIM_LEASE_MS = 5 * 60_000;
  private static readonly TRANSCRIPT_CHAR_CAP = 24000;
  private static readonly DEFAULT_DEBOUNCE_MS = 90_000;
  private static readonly DEFAULT_POLL_MS = 30_000;

  private readonly debounceMs: number;
  private readonly pollMs: number;
  private readonly pollEnabled: boolean;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiClassifierService,
    private readonly config: ConfigService,
    private readonly internalLog: InternalEventLogger,
    private readonly crypto: CryptoService,
    private readonly piiTokenizer: PiiTokenizerService,
    private readonly heartbeat: HeartbeatService,
  ) {
    // Both default to sensible values; override in .env to watch it run fast
    // while testing (e.g. DATA_EXTRACT_DEBOUNCE_MS=5000, DATA_EXTRACT_POLL_MS=5000).
    this.debounceMs = this.readMsConfig(
      "DATA_EXTRACT_DEBOUNCE_MS",
      DataExtractionService.DEFAULT_DEBOUNCE_MS,
    );
    this.pollMs = this.readMsConfig(
      "DATA_EXTRACT_POLL_MS",
      DataExtractionService.DEFAULT_POLL_MS,
    );
    this.pollEnabled =
      this.config.get<string>("DATA_EXTRACT_POLL_ENABLED") !== "false";
  }

  onModuleInit(): void {
    if (!this.pollEnabled || this.pollMs <= 0) {
      this.logger.log(
        "Data-extraction poller OFF (expecting an external scheduler to call /internal/data-extraction/run).",
      );
      return;
    }
    this.pollTimer = setInterval(() => this.triggerDuePass(), this.pollMs);
    // Never keep the process alive just for this timer.
    this.pollTimer.unref?.();
    this.logger.log(
      `Data-extraction poller ON — every ${this.pollMs}ms, debounce ${this.debounceMs}ms.`,
    );
  }

  onModuleDestroy(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Kick off a due pass in the BACKGROUND and return immediately. Used by both
   * the in-process timer and the external cron endpoint so the HTTP caller
   * (e.g. Supabase pg_cron, whose timeout is capped at 5s) gets an instant ack
   * instead of waiting out the whole LLM batch.
   *
   * Overlap-guarded: if a pass is already running, this is a no-op — so an
   * every-minute cron can never start a second concurrent pass (which would
   * double-spend on the LLM). Returns whether a new pass was started.
   */
  triggerDuePass(): boolean {
    if (this.polling) return false;
    this.polling = true;
    void this.runPass()
      // The HTTP trigger only started the pass; this is where it finished.
      // A stalled pass (nothing could be extracted) does not ping, so Better
      // Stack alerts the same way as when the job stops running.
      .then(({ stalled }) => {
        if (!stalled) this.heartbeat.ping("DATA_EXTRACTION");
      })
      .catch((err) => {
        this.logger.warn(
          `Extraction pass failed: ${err instanceof Error ? err.message : "unknown"}`,
        );
      })
      .finally(() => {
        this.polling = false;
      });
    return true;
  }

  /**
   * Mark a conversation as due for extraction `debounceMs` from now. Called
   * fire-and-forget after each user-facing reply (only when the agent has
   * fields), and after each visitor message during a handover, where no bot
   * reply follows. Re-stamping on the next turn pushes the window forward — the
   * debounce. Fully fail-soft: a failure here must never affect the reply.
   */
  async scheduleExtraction(chatSessionId: string): Promise<void> {
    const dueAt = new Date(Date.now() + this.debounceMs);
    try {
      await this.prisma.chatSession.update({
        where: { id: chatSessionId },
        data: { extractionDueAt: dueAt },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to schedule extraction for session ${chatSessionId}: ${err instanceof Error ? err.message : "unknown"}`,
      );
    }
  }

  /**
   * Process every conversation whose extraction is due. Driven by the built-in
   * timer (and exposed via the internal endpoint). Idempotent.
   *
   * Returns the number of sessions that had data captured this pass.
   */
  async runDuePass(): Promise<number> {
    return (await this.runPass()).captured;
  }

  /**
   * One pass. `stalled` is true when sessions were due and every one failed
   * (for example, the LLM is down): the job ran but did no work, so it is
   * logged as FAILED instead of COMPLETED and must not count as healthy.
   */
  private async runPass(): Promise<{ captured: number; stalled: boolean }> {
    const now = new Date();
    const due = await this.prisma.chatSession.findMany({
      where: { extractionDueAt: { not: null, lte: now } },
      orderBy: { extractionDueAt: "asc" },
      take: DataExtractionService.MAX_PER_PASS,
      select: { id: true, extractionDueAt: true },
    });

    if (due.length === 0) {
      // Every pass leaves exactly one row, so the ops console can tell an
      // idle job from a dead one. Idle passes skip STARTED: one row per run.
      this.internalLog.logCompleted("DATA_EXTRACTION_RUN_COMPLETED", {
        latencyMs: 0,
        metadata: { due: 0, captured: 0 },
      });
      return { captured: 0, stalled: false };
    }
    const start = Date.now();
    this.logger.log(`Extraction poll: ${due.length} session(s) due.`);
    this.internalLog.logStarted("DATA_EXTRACTION_RUN_STARTED", {
      due: due.length,
    });

    let claimed = 0;
    let captured = 0;
    let retried = 0;
    for (const session of due) {
      const lease = await this.claim(session.id, session.extractionDueAt);
      if (!lease) continue;
      claimed += 1;

      const outcome = await this.extractForSession(session.id).catch((err) => {
        this.logger.warn(
          `Extraction failed for session ${session.id}: ${err instanceof Error ? err.message : "unknown"}`,
        );
        return "retry" as const;
      });

      // Both writes match on the lease, so they change nothing when a newer
      // turn re-stamped the due time meanwhile: that conversation stays due
      // and the next pass merges the newer data.
      if (outcome === "retry") {
        retried += 1;
        await this.swapMarker(session.id, lease, session.extractionDueAt);
        continue;
      }
      await this.swapMarker(session.id, lease, null);
      if (outcome === "captured") captured += 1;
    }

    this.logger.log(
      `Extraction poll done: captured ${captured}/${claimed} (${due.length} due).`,
    );
    if (claimed > 0 && retried === claimed) {
      this.internalLog.logFailed(
        "DATA_EXTRACTION_RUN_FAILED",
        new Error("every due conversation failed to extract"),
        { metadata: { due: due.length, claimed, retried } },
      );
      return { captured, stalled: true };
    }
    this.internalLog.logCompleted("DATA_EXTRACTION_RUN_COMPLETED", {
      latencyMs: Date.now() - start,
      metadata: { due: due.length, claimed, captured, retried },
    });
    return { captured, stalled: false };
  }

  /**
   * Take ownership of one due conversation. Several API instances run passes
   * at the same time, so the due marker is swapped for a lease in one atomic
   * write: only one instance's write matches, the others skip the row.
   * Returns the lease, or null when another instance owns the conversation.
   */
  private async claim(
    chatSessionId: string,
    dueAt: Date | null,
  ): Promise<Date | null> {
    const lease = new Date(Date.now() + DataExtractionService.CLAIM_LEASE_MS);
    const won = await this.swapMarker(chatSessionId, dueAt, lease);
    return won ? lease : null;
  }

  private async swapMarker(
    chatSessionId: string,
    expected: Date | null,
    next: Date | null,
  ): Promise<boolean> {
    const { count } = await this.prisma.chatSession.updateMany({
      where: { id: chatSessionId, extractionDueAt: expected },
      data: { extractionDueAt: next },
    });
    return count === 1;
  }

  /**
   * Extract + persist captured data for one conversation. Pure: does NOT touch
   * the `extractionDueAt` marker (the caller owns that). Returns:
   *   - 'captured' — found values and upserted them
   *   - 'empty'    — ran successfully but nothing to capture (or no fields/msgs)
   *   - 'retry'    — the extractor couldn't run (unconfigured key / failed call)
   */
  async extractForSession(chatSessionId: string): Promise<ExtractionOutcome> {
    const session = await this.prisma.chatSession.findUnique({
      where: { id: chatSessionId },
      select: {
        agentId: true,
        agent: {
          select: {
            organizationId: true,
            capturePageUrl: true,
            systemPrompt: true,
            knowledge: { select: { content: true } },
            dataFields: {
              orderBy: { order: "asc" },
              select: { key: true, label: true, type: true, description: true },
            },
          },
        },
        messages: {
          orderBy: { createdAt: "asc" },
          select: { role: true, content: true, pageUrl: true },
        },
        collectedData: { select: { data: true, pageUrl: true } },
      },
    });

    if (!session || session.agent.dataFields.length === 0) return "empty";
    if (session.messages.length === 0) return "empty";

    const extractable: ExtractableField[] = session.agent.dataFields.map(
      (field) => ({
        key: field.key,
        label: field.label,
        jsonType: toJsonType(field.type),
        description:
          field.type === "NAME"
            ? [field.description, NAME_FIELD_HINT].filter(Boolean).join(" ")
            : field.description,
      }),
    );
    const typeByKey = new Map(
      session.agent.dataFields.map((f) => [f.key, f.type] as const),
    );

    // Nothing from the user → nothing of theirs to capture; skip the LLM call.
    if (!session.messages.some((m) => m.role === "USER")) return "empty";

    // The extractor LLM must NEVER see real VAULT-tier values. Build the
    // transcript from the STORED (tokenised) messages, so it only ever sees
    // placeholders like [BANK_ACCOUNT_1]/[DOB_1]; we detokenise its OUTPUT
    // below. This preserves the "no raw VAULT PII to the LLM" guarantee for the
    // extraction call too, not just the chat call.
    const transcript = this.buildTranscript(session.messages);
    const rawValues = await this.ai.extractFields(transcript, extractable, {
      organizationId: session.agent.organizationId,
      agentId: session.agentId,
      chatSessionId,
    });

    // null = the extractor didn't actually run (unconfigured key or a failed
    // call). Retry rather than marking this conversation done, so a transient
    // blip doesn't drop a lead.
    if (rawValues === null) return "retry";
    if (Object.keys(rawValues).length === 0) return "empty";

    // Detokenise the extracted VALUES via the session vault: a captured
    // [BANK_ACCOUNT_1] becomes the real account number before we encrypt it.
    // No-op for non-token values (names, emails). Net effect: the real value is
    // captured WITHOUT the LLM ever having seen it.
    const piiCtx = await this.piiTokenizer.forSession(
      session.agent.organizationId,
      chatSessionId,
    );
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawValues)) {
      const plain =
        typeof value === "string" ? piiCtx.detokenize(value) : value;
      const type = typeByKey.get(key);
      if (
        (type === "EMAIL" || type === "PHONE") &&
        isBusinessContact(
          [session.agent.systemPrompt, session.agent.knowledge?.content],
          session.messages,
          value,
        )
      ) {
        this.logger.warn(
          `Dropped field "${key}" for session ${chatSessionId}: the business's own contact detail`,
        );
        this.internalLog.logCompleted("DATA_FIELD_VALUE_REJECTED", {
          agentId: session.agentId,
          sessionId: chatSessionId,
          organizationId: session.agent.organizationId,
          metadata: { field: key, type, reason: "business_contact" },
        });
        continue;
      }
      if (type === "NAME") {
        const name = typeof plain === "string" ? personName(plain) : null;
        if (name === null) {
          // Visitors type HTML, encoded strings or symbols as a "name" (VAPT,
          // 2026-11-25). The value itself is never logged.
          this.logger.warn(
            `Dropped field "${key}" for session ${chatSessionId}: not a person's name`,
          );
          this.internalLog.logCompleted("DATA_FIELD_VALUE_REJECTED", {
            agentId: session.agentId,
            sessionId: chatSessionId,
            organizationId: session.agent.organizationId,
            metadata: { field: key, type: "NAME", reason: "not_a_person_name" },
          });
          continue;
        }
        values[key] = name;
        continue;
      }
      values[key] = plain;
    }
    if (Object.keys(values).length === 0) return "empty";

    // Merge over anything captured earlier (latest value wins, e.g. a corrected
    // email), so re-extraction on a resumed conversation never drops fields.
    // Stored values are encrypted (S1) — decrypt before merging so the merge
    // compares plaintext, then re-encrypt the whole record on write.
    const existing = this.crypto.decryptFieldValues(
      session.collectedData?.data as Record<string, unknown> | null,
    );
    // A name stored before the NAME check existed may be junk: drop it here so
    // a re-extraction does not write it back.
    for (const [key, value] of Object.entries(existing)) {
      if (
        typeByKey.get(key) === "NAME" &&
        (typeof value !== "string" || personName(value) === null)
      ) {
        delete existing[key];
      }
    }
    const merged = this.crypto.encryptFieldValues({ ...existing, ...values });

    // The page where the lead was given (ADR-0020), matched on the RAW
    // (tokenised) values because the stored messages hold the same tokens.
    // A match always wins: it is the earliest message holding a value, so it
    // stays put as the chat grows, and it corrects an earlier fallback guess.
    // A fallback guess only fills an empty slot, so a resumed chat never moves
    // a stored page to wherever the visitor went later.
    const keptRawValues = Object.fromEntries(
      Object.entries(rawValues).filter(([key]) => key in values),
    );
    const found = session.agent.capturePageUrl
      ? findLeadPageUrl(session.messages, keptRawValues)
      : null;
    const pageUrl =
      found && (found.matched || !session.collectedData?.pageUrl)
        ? found.pageUrl
        : null;

    const now = new Date();
    await this.prisma.collectedData.upsert({
      where: { chatSessionId },
      create: {
        agentId: session.agentId,
        chatSessionId,
        data: merged as Prisma.InputJsonValue,
        extractedAt: now,
        pageUrl,
      },
      update: {
        data: merged as Prisma.InputJsonValue,
        extractedAt: now,
        ...(pageUrl ? { pageUrl } : {}),
      },
    });

    this.logger.log(
      `Captured ${Object.keys(values).length} field(s) for session ${chatSessionId}.`,
    );
    return "captured";
  }

  private buildTranscript(
    messages: Array<{ role: string; content: string }>,
  ): string {
    // Full conversation, labelled by speaker. Assistant turns are kept as
    // CONTEXT so the model can interpret short user replies — but the extraction
    // prompt forbids capturing values from them, and to read intent (only the
    // user's OWN data, e.g. "my email is…", never the business's "your email
    // is…?"). A detail may appear in the first message, so keep the whole thing;
    // only an extreme outlier exceeds the cap (then keep the most recent).
    const joined = messages
      // SYSTEM rows are event markers ("Visitor asked for a human", "X took
      // over") — never real conversation, so keep them out of the LLM context.
      .filter((m) => m.role !== "SYSTEM")
      // Only the visitor (USER) is the data subject. The bot AND any human
      // teammate who took the chat over (HUMAN_AGENT) are the business's side,
      // so both collapse to [ASSISTANT] — used as context, never as a source.
      .map((m) => `[${m.role === "USER" ? "USER" : "ASSISTANT"}]: ${m.content}`)
      .join("\n");
    if (joined.length <= DataExtractionService.TRANSCRIPT_CHAR_CAP) {
      return joined;
    }
    return joined.slice(-DataExtractionService.TRANSCRIPT_CHAR_CAP);
  }

  private readMsConfig(key: string, fallback: number): number {
    const raw = this.config.get<string>(key);
    const parsed = raw ? parseInt(raw, 10) : NaN;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }
}

/** A lead page, and whether a captured value was found in that message. */
export interface LeadPage {
  pageUrl: string;
  /** False = no message held a value; this is the visitor's latest page. */
  matched: boolean;
}

/**
 * The page the visitor was on when they gave the captured values: the page of
 * the first USER message that contains one of `values`. When no message
 * contains one (the visitor wrote it in another form, or the model reworded
 * it), fall back to the visitor's latest message that has a page, with
 * `matched: false`. Null when no USER message has a page (switch was off, or a
 * channel with no page).
 */
export function findLeadPageUrl(
  messages: ReadonlyArray<{
    role: string;
    content: string;
    pageUrl: string | null;
  }>,
  values: Record<string, unknown>,
): LeadPage | null {
  const matchers = Object.values(values).flatMap(valueMatcher);

  let latest: string | null = null;
  for (const m of messages) {
    if (m.role !== "USER" || !m.pageUrl) continue;
    if (matchers.some((matches) => matches(m.content))) {
      return { pageUrl: m.pageUrl, matched: true };
    }
    latest = m.pageUrl;
  }
  return latest ? { pageUrl: latest, matched: false } : null;
}

/** Phone numbers and other values made only of digits and separators. */
const NUMBER_LIKE = /^[+\d\s\-().]+$/;
/** A run of digits, allowing the separators people type inside numbers. */
const DIGIT_RUN = /\d(?:[\s\-().]*\d)*/g;

/**
 * How to find one captured value in a message:
 *   - Number-like values (5+ digits) compare digits only, so "98765 43210"
 *     matches "9876543210".
 *   - Text values must appear as a whole word or phrase, ignoring case, so
 *     "Ann" does not match "planning". Text shorter than 3 characters and
 *     booleans are skipped: they would match almost anything.
 */
function valueMatcher(value: unknown): Array<(content: string) => boolean> {
  const text =
    typeof value === "string"
      ? value.trim()
      : typeof value === "number"
        ? String(value)
        : "";
  const digits = text.replace(/\D/g, "");

  if (NUMBER_LIKE.test(text) && digits.length >= 5) {
    return [
      (content) =>
        (content.match(DIGIT_RUN) ?? []).some(
          (run) => run.replace(/\D/g, "") === digits,
        ),
    ];
  }
  if (text.length < 3) return [];

  const phrase = text
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s+");
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])${phrase}(?![\\p{L}\\p{N}])`,
    "iu",
  );
  return [(content) => pattern.test(content)];
}

/**
 * True when a captured phone or email is the business's own: it is written in
 * the agent's prompt or knowledge base, and the visitor never wrote it. The
 * bot's replies are not a source, because the bot also reads a visitor's
 * details back to them. Every doubt keeps the value.
 */
export function isBusinessContact(
  businessTexts: ReadonlyArray<string | null | undefined>,
  messages: ReadonlyArray<{ role: string; content: string }>,
  value: unknown,
): boolean {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  const holds = contactMatcher(text);
  if (!holds) return false;
  return (
    businessTexts.some((t) => !!t && holds(t.toLowerCase())) &&
    !messages.some((m) => m.role === "USER" && holds(m.content.toLowerCase()))
  );
}

/** Shortest digit run that can stand for a phone number. */
const MIN_PHONE_DIGITS = 5;

/** A phone's digits without India's country code or trunk zero. */
function nationalDigits(digits: string): string {
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return digits;
}

/** How to find one phone or email in a lower-cased text. Null for neither. */
function contactMatcher(text: string): ((content: string) => boolean) | null {
  const digits = text.replace(/\D/g, "");
  if (NUMBER_LIKE.test(text) && digits.length >= MIN_PHONE_DIGITS) {
    const wanted = nationalDigits(digits);
    return (content) =>
      (content.match(DIGIT_RUN) ?? []).some(
        (run) => nationalDigits(run.replace(/\D/g, "")) === wanted,
      );
  }
  if (text.indexOf("@") <= 0) return null;
  return (content) => content.includes(text);
}

/** Map a stored DataFieldType to the JSON primitive the extractor emits. */
function toJsonType(type: string): ExtractableField["jsonType"] {
  if (type === "NUMBER") return "number";
  if (type === "BOOLEAN") return "boolean";
  // STRING, NAME, EMAIL, PHONE, DATE all serialise as strings.
  return "string";
}

/** Extra extractor guidance for NAME fields, after the operator's own hint. */
const NAME_FIELD_HINT =
  "The person's own name only, in letters. Return null if what they gave is not a real name (code, HTML, symbols, numbers).";

/**
 * Letters in any script (Devanagari keeps its combining marks), joined by
 * spaces, dots, apostrophes or hyphens: "Rahul Mehta", "राहुल", "A. P. J. Kalam",
 * "D'Souza", "Anne-Marie". Also the curly apostrophe phones type (’, ʼ), the
 * Unicode hyphen, and the invisible joiners Malayalam and some Indic and
 * Persian names need (ZWNJ, ZWJ), but never as the first or last character.
 */
const PERSON_NAME = /^[\p{L}\p{M}](?:[\p{L}\p{M} .'’ʼ‐-]|‌|‍)*[\p{L}\p{M}.]$/u;

/**
 * The value as a person's name with spaces tidied, or null when it is not one
 * (HTML, encoded strings, digits, symbols, or too short or long to be a name).
 */
export function personName(value: string): string | null {
  const name = value.replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 80) return null;
  return PERSON_NAME.test(name) ? name : null;
}
