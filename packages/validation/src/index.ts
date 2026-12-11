/**
 * @repo/validation
 * Shared Zod schemas for validation across frontend and backend
 */
import { z } from "zod";
import { agentAiConfigUpdateSchema } from "./agent-ai-config.js";
import { voiceConfigSchema } from "./voice.js";

// Re-export zod for convenience
export { z } from "zod";

// Re-export theme schemas and types
export * from "./theme.js";

// WCAG contrast maths, shared by the theme editor's colour pickers
export * from "./contrast.js";

// Re-export chat schemas and types
export * from "./chat.js";
export * from "./chat-limits.js";

// Visitor page URL cleaning (ADR-0020)
export * from "./page-url.js";

// Re-export analytics schemas and types
export * from "./analytics.js";

// Re-export conversations schemas and types
export * from "./conversations.js";

// Re-export voice schemas and types
export * from "./voice.js";

// Re-export agent AI configuration schemas and types
export * from "./agent-ai-config.js";

// Re-export agent knowledge schemas and types
export * from "./agent-knowledge.js";

// Re-export agent data-capture (field definitions) schemas and types
export * from "./agent-data-fields.js";

// Re-export usage and cost console schemas and types (ADR-0012)
export * from "./usage.js";

// Ops console (platform-only) audit / event log queries
export * from "./admin-logs.js";

// ============================================
// Common Schemas
// ============================================

export const emailSchema = z.string().email("Invalid email address");

export const uuidSchema = z.guid("Invalid UUID");

export const paginationSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export type Pagination = z.infer<typeof paginationSchema>;

// ============================================
// Environment Schemas
// ============================================

export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string().url().optional(),
});

export type Env = z.infer<typeof envSchema>;

// ============================================
// API Response Schemas
// ============================================

export const apiErrorSchema = z.object({
  statusCode: z.number(),
  message: z.string(),
  error: z.string().optional(),
  timestamp: z.string().datetime().optional(),
  path: z.string().optional(),
});

export type ApiError = z.infer<typeof apiErrorSchema>;

export const paginatedResponseSchema = <T extends z.ZodTypeAny>(
  itemSchema: T,
) =>
  z.object({
    data: z.array(itemSchema),
    meta: z.object({
      page: z.number(),
      limit: z.number(),
      total: z.number(),
      totalPages: z.number(),
    }),
  });

// ============================================
// Role Enum (mirrors Prisma Role enum)
// ============================================

export const roleEnum = z.enum(["SUPER_ADMIN", "ADMIN", "CLIENT"]);
export type RoleEnum = z.infer<typeof roleEnum>;

// ============================================
// User Profile Schemas
// ============================================

export const updateUserProfileSchema = z.object({
  name: z
    .string()
    .min(1, "Name must be at least 1 character")
    .max(100, "Name must be at most 100 characters")
    .optional(),
});

export type UpdateUserProfileDto = z.infer<typeof updateUserProfileSchema>;

export const organizationSummarySchema = z.object({
  id: z.guid(),
  name: z.string(),
  slug: z.string(),
});

export type OrganizationSummary = z.infer<typeof organizationSummarySchema>;

export const accessScopeEnum = z.enum(["PLATFORM", "ORG"]);
export type AccessScope = z.infer<typeof accessScopeEnum>;

export const userProfileResponseSchema = z.object({
  id: z.guid(),
  email: z.string().email(),
  name: z.string().nullable(),
  role: roleEnum,
  /** Which rows this account may touch. PLATFORM = all orgs, ORG = its own. */
  accessScope: accessScopeEnum,
  /** Roles held. The UI shows these; it never decides anything from them. */
  roleKeys: z.array(z.string()),
  /**
   * Everything the held roles add up to, computed server-side. The client reads
   * this and never re-implements a rule, which is what stopped the six inline
   * role comparisons from drifting out of sync with the API.
   */
  permissions: z.array(z.string()),
  organization: organizationSummarySchema.nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type UserProfileResponse = z.infer<typeof userProfileResponseSchema>;

// ============================================
// Organization Management Schemas
// ============================================

export const slugSchema = z
  .string()
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "Slug must start/end with a letter or number, and contain only lowercase letters, numbers, and hyphens",
  )
  .min(2, "Slug must be at least 2 characters")
  .max(100, "Slug must be at most 100 characters");

export const organizationListQuerySchema = paginationSchema.extend({
  search: z.string().optional(),
  sortBy: z
    .enum(["name", "slug", "createdAt", "usersCount", "agentsCount"])
    .default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
});

export type OrganizationListQuery = z.infer<typeof organizationListQuerySchema>;

export const ORGANIZATION_NAME_MIN_LENGTH = 3;
export const ORGANIZATION_NAME_MAX_LENGTH = 100;

const organizationNameSchema = z
  .string()
  .trim()
  .min(
    ORGANIZATION_NAME_MIN_LENGTH,
    `Name must be at least ${ORGANIZATION_NAME_MIN_LENGTH} characters`,
  )
  .max(
    ORGANIZATION_NAME_MAX_LENGTH,
    `Name must be ${ORGANIZATION_NAME_MAX_LENGTH} characters or fewer`,
  );

export const createOrganizationSchema = z.object({
  name: organizationNameSchema,
  slug: slugSchema.optional(),
});

export type CreateOrganizationDto = z.infer<typeof createOrganizationSchema>;

export const updateOrganizationSchema = z
  .object({
    name: organizationNameSchema.optional(),
    slug: slugSchema.optional(),
  })
  .refine((data) => data.name !== undefined || data.slug !== undefined, {
    message: "At least one field (name or slug) must be provided",
  });

export type UpdateOrganizationDto = z.infer<typeof updateOrganizationSchema>;

/** Highest conversation limit staff can set. A typo guard, not a business cap. */
export const CONVERSATION_LIMIT_MAX = 100_000_000;

/**
 * Platform staff set an organization's contract start date and conversation
 * limit (ADR-0022). `null` clears a field. Sending `conversationLimit` always
 * restarts the usage count, even when the number is unchanged.
 */
export const updateOrganizationContractSchema = z
  .object({
    // z.iso.date() is strict YYYY-MM-DD and rejects days that do not exist
    // (2026-02-30), including the leap-year rule.
    contractStartDate: z.iso
      .date("Contract start date must be a real date in YYYY-MM-DD format")
      .nullable()
      .optional(),
    conversationLimit: z
      .number("Conversation limit must be a number")
      .int("Conversation limit must be a whole number")
      .min(1, "Conversation limit must be at least 1")
      .max(
        CONVERSATION_LIMIT_MAX,
        `Conversation limit must be at most ${CONVERSATION_LIMIT_MAX}`,
      )
      .nullable()
      .optional(),
  })
  .refine(
    (data) =>
      data.contractStartDate !== undefined ||
      data.conversationLimit !== undefined,
    {
      message:
        "At least one field (contractStartDate or conversationLimit) must be provided",
    },
  );

export type UpdateOrganizationContractDto = z.infer<
  typeof updateOrganizationContractSchema
>;

// ============================================
// Agent Management Schemas
// ============================================

export const agentStatusEnum = z.enum(["ACTIVE", "INACTIVE"]);
export type AgentStatusEnum = z.infer<typeof agentStatusEnum>;

// Domain validation schemas
export const domainSchema = z
  .string()
  .min(1, "Domain cannot be empty")
  .max(253, "Domain too long")
  .transform((val) =>
    val
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*/, "")
      .replace(/\/$/, ""),
  );

export const allowedDomainsSchema = z
  .array(domainSchema)
  .max(50, "Maximum 50 domains allowed");

export const createAgentSchema = z.object({
  name: z
    .string()
    .min(2, "Name must be at least 2 characters")
    .max(100, "Name must be at most 100 characters"),
  organizationId: z.guid("Invalid organization ID"),
});

export type CreateAgentDto = z.infer<typeof createAgentSchema>;

// 24 categories per agent is well above any realistic taxonomy
// ("Pricing, Support, Refunds, Product, …"); names are kept short and
// non-empty so the LLM has something concrete to pick from. Trimming is
// applied via .transform so trailing spaces don't fragment analytics.
export const categoryKeywordSchema = z
  .string()
  .trim()
  .min(1, "Category cannot be empty")
  .max(60, "Category must be at most 60 characters");

export const categoryKeywordsSchema = z
  .array(categoryKeywordSchema)
  .max(24, "At most 24 categories per agent");

// Phrases the agent replies with when it can't answer from its knowledge.
// Injected into the system prompt and fuzzy-matched against replies to flag
// "couldn't answer" in analytics. One short polite sentence each, capped at 3.
export const fallbackPhraseSchema = z
  .string()
  .trim()
  .min(1, "Phrase cannot be empty")
  .max(200, "Phrase must be at most 200 characters");

export const fallbackPhrasesSchema = z
  .array(fallbackPhraseSchema)
  .max(3, "At most 3 fallback phrases per agent");

// Languages the agent owner wants conversations classified against. Mostly
// ISO 639-1 codes; `hinglish` is a non-standard sentinel for code-mixed
// Hindi-English (no ISO code exists for it). Kept as an enum so the agent
// editor's multi-select and the AI classifier's response schema both
// reference a single source of truth.
export const supportedLanguageEnum = z.enum([
  "en",
  "hi",
  "mr",
  "bn",
  "ta",
  "te",
  "gu",
  "pa",
  "kn",
  "ml",
  "ur",
  "es",
  "fr",
  "de",
  "pt",
  "it",
  "nl",
  "ja",
  "ko",
  "zh",
  "ar",
  "ru",
  "hinglish",
]);
export type SupportedLanguage = z.infer<typeof supportedLanguageEnum>;

export const supportedLanguagesSchema = z
  .array(supportedLanguageEnum)
  .max(15, "At most 15 languages per agent")
  // The classifier de-dupes server-side anyway, but rejecting up front gives
  // a clearer error than a silent dedupe on save.
  .refine((langs) => new Set(langs).size === langs.length, {
    message: "Duplicate languages are not allowed",
  });

// Maximum age of a single chat session (from createdAt) before the backend
// rotates the visitor to a new sessionId on their next message. Bounded to
// 6-24 hours: under 6h causes too much session churn for analytics, over 24h
// makes a single "conversation" span multiple distinct visits and degrades
// the category/language buckets.
export const sessionLifetimeHoursSchema = z
  .number()
  .int()
  .min(6, "Session lifetime must be at least 6 hours")
  .max(24, "Session lifetime must be at most 24 hours");

/**
 * Extra addresses to notify when a visitor asks for a human. Empty = fall back
 * to every member of the owning organization.
 *
 * Capped at 20 and normalised to lowercase here so the cap and the shape are
 * enforced at the edge, not just defensively in the mailer. Note this list is
 * NOT ownership-verified — see the plan's note on why that matters if these
 * ever become self-serve at scale.
 */
export const handoverEmailRecipientsSchema = z
  .array(z.string().trim().toLowerCase().email("Enter a valid email address"))
  .max(20, "At most 20 recipients")
  .transform((emails) => [...new Set(emails)]);

export const WELCOME_MESSAGE_MAX_LENGTH = 500;
export const HUMAN_CONNECTED_LABEL_MAX_LENGTH = 160;

export const updateAgentSchema = z
  .object({
    name: z
      .string()
      .min(2, "Name must be at least 2 characters")
      .max(100, "Name must be at most 100 characters")
      .optional(),
    status: agentStatusEnum.optional(),
    allowedDomains: allowedDomainsSchema.optional(),
    voiceEnabled: z.boolean().optional(),
    voiceConfig: voiceConfigSchema.nullable().optional(),
    // Empty is a valid choice: the widget then opens with no greeting.
    welcomeMessage: z
      .string()
      .max(
        WELCOME_MESSAGE_MAX_LENGTH,
        `Greeting message must be ${WELCOME_MESSAGE_MAX_LENGTH} characters or fewer`,
      )
      .nullable()
      .optional(),
    // 50K chars (~12K tokens) accommodates most persona + inline KB cases.
    // For larger knowledge bases, use AgentKnowledge (supports up to 500KB /
    // ~125K tokens) and let the chat pipeline append it at assembly time.
    systemPrompt: z.string().max(50000).nullable().optional(),
    aiConfig: agentAiConfigUpdateSchema.nullable().optional(),
    categoryKeywords: categoryKeywordsSchema.optional(),
    supportedLanguages: supportedLanguagesSchema.optional(),
    sessionLifetimeHours: sessionLifetimeHoursSchema.optional(),
    fallbackPhrases: fallbackPhrasesSchema.optional(),
    // --- Human handover (live agent takeover) ---
    humanTakeoverEnabled: z.boolean().optional(),
    showTalkToHumanButton: z.boolean().optional(),
    // null means "use the default line"; an empty string would show the
    // visitor a blank divider.
    humanConnectedLabel: z
      .string()
      .trim()
      .min(1, "Connected message cannot be empty")
      .max(
        HUMAN_CONNECTED_LABEL_MAX_LENGTH,
        `Connected message must be ${HUMAN_CONNECTED_LABEL_MAX_LENGTH} characters or fewer`,
      )
      .nullable()
      .optional(),
    handoverEmailEnabled: z.boolean().optional(),
    handoverEmailRecipients: handoverEmailRecipientsSchema.optional(),
    // --- Data capture ---
    capturePageUrl: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.status !== undefined ||
      data.allowedDomains !== undefined ||
      data.voiceEnabled !== undefined ||
      data.voiceConfig !== undefined ||
      data.welcomeMessage !== undefined ||
      data.systemPrompt !== undefined ||
      data.aiConfig !== undefined ||
      data.categoryKeywords !== undefined ||
      data.supportedLanguages !== undefined ||
      data.sessionLifetimeHours !== undefined ||
      data.fallbackPhrases !== undefined ||
      data.humanTakeoverEnabled !== undefined ||
      data.showTalkToHumanButton !== undefined ||
      data.humanConnectedLabel !== undefined ||
      data.handoverEmailEnabled !== undefined ||
      data.handoverEmailRecipients !== undefined ||
      data.capturePageUrl !== undefined,
    { message: "At least one field must be provided" },
  );

export type UpdateAgentDto = z.infer<typeof updateAgentSchema>;

export const agentListQuerySchema = paginationSchema.extend({
  search: z.string().optional(),
  organizationId: z.guid().optional(),
  status: agentStatusEnum.optional(),
  sortBy: z.enum(["name", "createdAt", "updatedAt"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
});

export type AgentListQuery = z.infer<typeof agentListQuerySchema>;

// ============================================
// Utility Functions
// ============================================

/**
 * Validate data against a schema and throw if invalid
 */
export function validate<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown,
): z.infer<T> {
  return schema.parse(data);
}

/**
 * Safely validate data against a schema
 */
export function safeValidate<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown,
): z.ZodSafeParseResult<z.infer<T>> {
  return schema.safeParse(data);
}
