import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { PrismaService } from "./prisma.service";
import { Prisma, Agent } from "@prisma/client";
import { agentAiConfigUpdateSchema, voiceConfigSchema } from "@repo/validation";
import { ZodError } from "zod";
import type {
  CreateAgentDto,
  UpdateAgentDto,
  AgentListQuery,
} from "../models/agent.dto";
import type { CurrentUserData } from "../decorators/current-user.decorator";
import { generatePublicId } from "../utils/public-id";
import { deduplicateDomains, isValidDomain } from "../utils/domain";
import { AgentLoggerService } from "../common/logger/agent.logger";
import { AgentCacheService } from "../common/cache/agent-cache.service";
import { WidgetCorsCacheService } from "../common/cache/widget-cors-cache.service";
import { PermissionCatalogService } from "../common/rbac/permission-catalog.service";
import type { PermissionKey } from "../common/rbac/rbac.types";
import { AppLogger } from "../common/logger/app-logger";
import { isOrgScoped } from "../utils/tenant-filter";
import {
  computeNoticeHash,
  isNoticeActive,
  readConsentConfig,
  withNormalizedConsent,
} from "../utils/consent-notice";

const MAX_PUBLIC_ID_RETRIES = 3;

/**
 * Dedupes a list of category keywords case-insensitively while preserving the
 * casing of the FIRST occurrence. Whitespace-only entries are dropped — Zod
 * already trims them but defending against future schema drift is cheap.
 */
function dedupeCategoryKeywords(keywords: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of keywords) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

@Injectable()
export class AgentsService {
  private readonly log = new AppLogger(AgentsService.name);

  constructor(
    private prisma: PrismaService,
    private readonly agentLogger: AgentLoggerService,
    private readonly agentCache: AgentCacheService,
    private readonly widgetCorsCache: WidgetCorsCacheService,
    private readonly catalog: PermissionCatalogService,
  ) {}

  async create(dto: CreateAgentDto, user: CurrentUserData) {
    this.log.debug("create", "creating agent", {
      organizationId: dto.organizationId,
    });
    const org = await this.prisma.organization.findUnique({
      where: { id: dto.organizationId },
    });
    if (!org) {
      throw new NotFoundException("Organization not found");
    }

    for (let attempt = 0; attempt < MAX_PUBLIC_ID_RETRIES; attempt++) {
      const publicId = generatePublicId();

      try {
        const agent = await this.prisma.agent.create({
          data: {
            publicId,
            name: dto.name,
            organizationId: dto.organizationId,
          },
        });
        await this.agentLogger.logAgentCreated(agent.id, {
          agent,
          request: dto,
          userId: user.id,
        });
        this.log.info("create", "agent created", {
          agentId: agent.id,
          organizationId: dto.organizationId,
        });
        return agent;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002" &&
          Array.isArray(error.meta?.["target"]) &&
          (error.meta["target"] as string[]).includes("publicId")
        ) {
          this.log.warn(
            "create",
            `publicId collision, retrying (attempt ${attempt + 1}/${MAX_PUBLIC_ID_RETRIES})`,
          );
          if (attempt === MAX_PUBLIC_ID_RETRIES - 1) {
            throw new ConflictException(
              "Unable to generate a unique public ID. Please try again.",
            );
          }
          continue;
        }
        this.log.error("create", "agent creation failed", error, {
          organizationId: dto.organizationId,
        });
        await this.agentLogger.logAgentCreationException(
          dto.organizationId,
          error,
          { request: dto, userId: user.id },
        );
        throw error;
      }
    }

    throw new ConflictException(
      "Unable to generate a unique public ID. Please try again.",
    );
  }

  async findAll(
    query: AgentListQuery = {
      page: 1,
      limit: 20,
      sortBy: "createdAt",
      sortOrder: "desc",
    },
    user: CurrentUserData,
  ) {
    const { page, limit, search, sortBy, sortOrder, status, organizationId } =
      query;
    const skip = (page - 1) * limit;

    const where: Prisma.AgentWhereInput = {
      deletedAt: null,
      ...(isOrgScoped(user) && { organizationId: user.organizationId! }),
      ...(!isOrgScoped(user) && organizationId && { organizationId }),
      ...(search && {
        name: { contains: search, mode: "insensitive" as const },
      }),
      ...(status && { status }),
    };

    const orderBy: Prisma.AgentOrderByWithRelationInput = {
      [sortBy]: sortOrder,
    };

    const [data, total] = await Promise.all([
      this.prisma.agent.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        include: { organization: { select: { id: true, name: true } } },
      }),
      this.prisma.agent.count({ where }),
    ]);

    return {
      data: data.map((agent) => this.stripSensitiveFields(agent, user)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findById(id: string, user: CurrentUserData) {
    const agent = await this.prisma.agent.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(isOrgScoped(user) && { organizationId: user.organizationId! }),
      },
      include: { organization: { select: { id: true, name: true } } },
    });

    if (!agent) {
      throw new NotFoundException("Agent not found");
    }

    return this.stripSensitiveFields(agent, user);
  }

  async update(id: string, dto: UpdateAgentDto, user: CurrentUserData) {
    this.log.debug("update", "updating agent", {
      agentId: id,
      fields: Object.keys(dto),
    });
    const existing = await this.findByIdRaw(id, user);

    // The route only requires Agent:Update, which covers the everyday config.
    // Prompt, handover and routing are separately grantable sections that happen
    // to live on the same row, so they are checked here per field.
    this.assertSectionAccess(dto, user);

    // Validate, normalize, and deduplicate domains before saving
    if (dto.allowedDomains !== undefined) {
      const invalidDomains = dto.allowedDomains.filter(
        (d) => !isValidDomain(d),
      );
      if (invalidDomains.length > 0) {
        throw new BadRequestException(
          `Invalid domain(s): ${invalidDomains.join(", ")}`,
        );
      }
    }
    const normalizedDomains =
      dto.allowedDomains !== undefined
        ? deduplicateDomains(dto.allowedDomains)
        : undefined;

    // Validate voiceConfig with Zod before writing to DB
    let voiceConfigData:
      Prisma.InputJsonValue | typeof Prisma.DbNull | undefined;
    if (dto.voiceConfig !== undefined) {
      if (dto.voiceConfig === null) {
        voiceConfigData = Prisma.DbNull;
      } else {
        try {
          const parsed = voiceConfigSchema.parse(dto.voiceConfig);
          // Zod output is plain JS object with JSON-safe primitives (booleans, strings, numbers)
          voiceConfigData = parsed as Prisma.InputJsonValue;
        } catch (error) {
          if (error instanceof ZodError) {
            throw new BadRequestException(
              `Invalid voice configuration: ${error.issues.map((e) => e.message).join(", ")}`,
            );
          }
          throw error;
        }
      }
    }

    // Prevent enabling voice without a voiceConfig present
    if (dto.voiceEnabled === true && voiceConfigData === undefined) {
      // Check if the existing agent already has a voiceConfig
      if (!existing.voiceConfig) {
        throw new BadRequestException(
          "Cannot enable voice without a voice configuration. Provide voiceConfig in the same request.",
        );
      }
    }

    // Validate aiConfig (Phase 1: AI orchestration layer). Stored as JSONB,
    // null clears the override (agent falls back to schema defaults).
    // Merge with existing config so partial PATCH updates don't blow away other fields.
    let aiConfigData: Prisma.InputJsonValue | typeof Prisma.DbNull | undefined;
    if (dto.aiConfig !== undefined) {
      if (dto.aiConfig === null) {
        aiConfigData = Prisma.DbNull;
      } else {
        try {
          const existingAiConfig =
            (existing.aiConfig as Record<string, unknown> | null) ?? {};
          const merged = { ...existingAiConfig, ...dto.aiConfig };
          const parsed = agentAiConfigUpdateSchema.parse(merged);
          // routingMode is accepted for old payloads but never stored (ADR-0014).
          delete parsed.routingMode;
          aiConfigData = parsed as Prisma.InputJsonValue;
        } catch (error) {
          if (error instanceof ZodError) {
            throw new BadRequestException(
              `Invalid AI configuration: ${error.issues.map((e) => e.message).join(", ")}`,
            );
          }
          throw error;
        }
      }
    }

    try {
      // When `categoryKeywords` changes, previously-classified sessions are
      // still labelled against the OLD list. We don't auto-reclassify here
      // (would be expensive on a big agent) — the next message into a session
      // re-opens it, then the cron will pick it up again. Stale labels on
      // closed sessions stay until manually refreshed, which is acceptable
      // for an MVP and surfaceable later as a "reclassify all" admin action.
      const updated = await this.prisma.agent.update({
        where: { id },
        data: {
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.status !== undefined && { status: dto.status }),
          ...(normalizedDomains !== undefined && {
            allowedDomains: normalizedDomains,
          }),
          ...(dto.voiceEnabled !== undefined && {
            voiceEnabled: dto.voiceEnabled,
          }),
          ...(voiceConfigData !== undefined && {
            voiceConfig: voiceConfigData,
          }),
          ...(dto.welcomeMessage !== undefined && {
            welcomeMessage: dto.welcomeMessage,
          }),
          ...(dto.systemPrompt !== undefined && {
            systemPrompt: dto.systemPrompt,
          }),
          ...(aiConfigData !== undefined && { aiConfig: aiConfigData }),
          ...(dto.categoryKeywords !== undefined && {
            // Dedupe case-insensitively but preserve the user's casing for the
            // first occurrence — Sentry vs sentry shouldn't both end up in
            // the analytics dropdown.
            categoryKeywords: dedupeCategoryKeywords(dto.categoryKeywords),
          }),
          ...(dto.supportedLanguages !== undefined && {
            // Zod already enforces enum membership + de-duplication; storing
            // verbatim. Order is preserved so the UI can echo back the agent
            // owner's chosen ordering on edit.
            supportedLanguages: dto.supportedLanguages,
          }),
          ...(dto.sessionLifetimeHours !== undefined && {
            sessionLifetimeHours: dto.sessionLifetimeHours,
          }),
          ...(dto.fallbackPhrases !== undefined && {
            fallbackPhrases: dto.fallbackPhrases,
          }),
          ...(dto.humanTakeoverEnabled !== undefined && {
            humanTakeoverEnabled: dto.humanTakeoverEnabled,
          }),
          ...(dto.showTalkToHumanButton !== undefined && {
            showTalkToHumanButton: dto.showTalkToHumanButton,
          }),
          ...(dto.humanConnectedLabel !== undefined && {
            humanConnectedLabel: dto.humanConnectedLabel,
          }),
          ...(dto.handoverEmailEnabled !== undefined && {
            handoverEmailEnabled: dto.handoverEmailEnabled,
          }),
          ...(dto.handoverEmailRecipients !== undefined && {
            handoverEmailRecipients: dto.handoverEmailRecipients,
          }),
          ...(dto.capturePageUrl !== undefined && {
            capturePageUrl: dto.capturePageUrl,
          }),
        },
        include: { organization: { select: { id: true, name: true } } },
      });

      // Audit: domain changes
      if (normalizedDomains !== undefined) {
        await this.agentLogger.logDomainsUpdated(updated.id, {
          oldDomains: existing.allowedDomains,
          newDomains: normalizedDomains,
          userId: user.id,
        });
      }

      // Audit: status changes
      if (dto.status !== undefined && dto.status !== existing.status) {
        await this.agentLogger.logStatusChanged(updated.id, {
          oldStatus: existing.status,
          newStatus: dto.status,
        });
      }

      // Audit: voice configuration changes
      if (
        dto.voiceEnabled !== undefined &&
        dto.voiceEnabled !== existing.voiceEnabled
      ) {
        await this.agentLogger.logAgentUpdated(updated.id, {
          event: "AGENT_VOICE_TOGGLED",
          oldVoiceEnabled: existing.voiceEnabled,
          newVoiceEnabled: dto.voiceEnabled,
          userId: user.id,
        });
      }
      if (dto.voiceConfig !== undefined) {
        await this.agentLogger.logAgentUpdated(updated.id, {
          event: "AGENT_VOICE_CONFIG_UPDATED",
          userId: user.id,
        });
      }

      // Audit: AI config changes get a dedicated event so a dashboard timeline
      // can show when an agent's model or sampling settings changed.
      if (dto.aiConfig !== undefined) {
        await this.agentLogger.logAgentUpdated(updated.id, {
          event: "AGENT_AI_CONFIG_UPDATED",
          changedFields: Object.keys(dto.aiConfig ?? {}),
          userId: user.id,
        });
      }

      await this.agentLogger.logAgentUpdated(updated.id, {
        agent: updated,
        request: dto,
        userId: user.id,
      });
      this.log.info("update", "agent updated", { agentId: updated.id });
      // Bust the cache so the next chat turn reads fresh aiConfig / systemPrompt /
      // voiceConfig. Invalidation is best-effort (fail-open, see AgentCacheService).
      await this.agentCache.invalidate(updated.id);
      // If allowedDomains changed, also bust the per-replica CORS cache so the
      // very next widget request from this node sees the new list — without
      // this, dashboard edits sit behind the 10-min TTL.
      if (normalizedDomains !== undefined) {
        this.widgetCorsCache.invalidate({
          id: updated.id,
          publicId: updated.publicId,
        });
      }
      return this.stripSensitiveFields(updated, user);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        throw new NotFoundException("Agent not found");
      }
      this.log.error("update", "agent update failed", error, { agentId: id });
      await this.agentLogger.logAgentUpdateException(id, error, {
        request: dto,
        userId: user.id,
      });
      throw error;
    }
  }

  async softDelete(id: string, user: CurrentUserData) {
    await this.findByIdRaw(id, user);

    const deleted = await this.prisma.agent.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    await this.agentLogger.logAgentDeleted(deleted.id, {
      agent: deleted,
      userId: user.id,
    });
    this.log.info("softDelete", "agent soft-deleted", { agentId: deleted.id });
    return deleted;
  }

  /**
   * Check if an agent is active. For future use by widget/chat API.
   */
  async checkAgentActive(agentId: string): Promise<boolean> {
    const agent = await this.prisma.agent.findFirst({
      where: { id: agentId, deletedAt: null },
      select: { status: true },
    });
    return agent?.status === "ACTIVE";
  }

  /**
   * Public: fetch agent info for the demo page (no auth required).
   * Only returns active, non-deleted agents with safe public fields.
   */
  async getDemoInfo(id: string) {
    const agent = await this.prisma.agent.findFirst({
      where: { id, deletedAt: null, status: "ACTIVE" },
      select: {
        id: true,
        publicId: true,
        name: true,
        welcomeMessage: true,
        voiceEnabled: true,
        voiceConfig: true,
      },
    });

    if (!agent) {
      throw new NotFoundException("Agent not found");
    }

    const theme = await this.prisma.agentTheme.findUnique({
      where: { agentId: id },
    });

    const demoConsent = readConsentConfig(theme?.config);
    return {
      id: agent.id,
      publicId: agent.publicId,
      name: agent.name,
      welcomeMessage: agent.welcomeMessage,
      theme: withNormalizedConsent(theme?.config ?? null),
      // The demo page is public too: its visitors see the same notice.
      consentNoticeHash: isNoticeActive(demoConsent)
        ? computeNoticeHash(demoConsent)
        : null,
      voiceConfig:
        agent.voiceEnabled && agent.voiceConfig
          ? this.sanitizeVoiceConfigForWidget(
              agent.voiceConfig as Record<string, unknown>,
            )
          : null,
    };
  }

  /**
   * Public: fetch widget configuration by publicId (no auth required).
   * Returns theme, agent info, allowed domains, and an ETag for the payload.
   *
   * The ETag is a hash of the exact config returned, not the theme version:
   * agent columns (name, greeting, voice, handover switches, allowed domains)
   * are in the payload too, and a theme-only tag let browsers and the widget's
   * cache keep them stale indefinitely after a save.
   */
  async getWidgetConfig(publicId: string) {
    const agent = await this.prisma.agent.findFirst({
      where: { publicId, deletedAt: null, status: "ACTIVE" },
      select: {
        id: true,
        name: true,
        welcomeMessage: true,
        allowedDomains: true,
        voiceEnabled: true,
        voiceConfig: true,
        humanTakeoverEnabled: true,
        showTalkToHumanButton: true,
        humanConnectedLabel: true,
        capturePageUrl: true,
      },
    });

    if (!agent) {
      throw new NotFoundException("Agent not found");
    }

    const theme = await this.prisma.agentTheme.findUnique({
      where: { agentId: agent.id },
    });

    const themeConfig = (theme?.config ?? null) as Record<
      string,
      unknown
    > | null;
    const consent = readConsentConfig(themeConfig);
    const starters: string[] = Array.isArray(themeConfig?.starters)
      ? (themeConfig.starters as Array<{ message?: string }>)
          .map((s) => (typeof s === "string" ? s : (s?.message ?? "")))
          .filter(Boolean)
      : [];

    const config = {
      // Consent section fully defaulted: the widget shows exactly the
      // wording that computeNoticeHash covers and the consent row snapshots.
      theme: withNormalizedConsent(themeConfig),
      agent: {
        name: agent.name,
        greeting: agent.welcomeMessage ?? "",
        starters,
        voiceEnabled: agent.voiceEnabled && !!agent.voiceConfig,
        voiceConfig:
          agent.voiceEnabled && agent.voiceConfig
            ? this.sanitizeVoiceConfigForWidget(
                agent.voiceConfig as Record<string, unknown>,
              )
            : null,
        // Human handover (live agent takeover). The widget renders the
        // "Talk to a human" button only when both are true; humanConnectedLabel
        // is the text shown when a teammate joins.
        humanTakeoverEnabled: agent.humanTakeoverEnabled,
        showTalkToHumanButton:
          agent.humanTakeoverEnabled && agent.showTalkToHumanButton,
        humanConnectedLabel: agent.humanConnectedLabel,
        // "Record the page" (ADR-0020): the widget sends the visitor's page
        // with each message only when this is true. The API still drops the
        // page when the switch is off, because a request can come from anywhere.
        capturePageUrl: agent.capturePageUrl,
        // Revision of the chat-start privacy notice (null = notice off). The
        // widget stores the hash it consented to and asks again on change,
        // and sends it back with a GRANT so the server can refuse a stale one.
        consentNoticeHash: isNoticeActive(consent)
          ? computeNoticeHash(consent)
          : null,
      },
      allowedDomains: agent.allowedDomains,
    };
    const etag = `"${createHash("sha256").update(JSON.stringify(config)).digest("base64url").slice(0, 22)}"`;
    return { config, etag };
  }

  /** Strip provider internals from voiceConfig before exposing to public widget endpoint */
  private sanitizeVoiceConfigForWidget(config: Record<string, unknown>) {
    return {
      ttsEnabled: config.ttsEnabled ?? true,
      defaultLanguage: config.defaultLanguage ?? "en",
      supportedLanguages: config.supportedLanguages ?? ["en"],
      autoDetectLanguage: config.autoDetectLanguage ?? true,
    };
  }

  // ==========================================
  // Internal helpers
  // ==========================================

  /**
   * Internal: fetch agent without stripping sensitive fields.
   * Used by update/softDelete which need the full agent record.
   */
  private async findByIdRaw(id: string, user: CurrentUserData): Promise<Agent> {
    const agent = await this.prisma.agent.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(isOrgScoped(user) && { organizationId: user.organizationId! }),
      },
    });

    if (!agent) {
      throw new NotFoundException("Agent not found");
    }

    return agent;
  }

  /**
   * Agent-editor sections that are separately grantable but share the agents row.
   *
   * `PATCH /agents/:id` is one endpoint writing one row, so `Agent:Update` alone
   * would let anyone who can rename an agent also rewrite its system prompt or
   * turn off human handover. Each slice below therefore needs its own permission,
   * checked against the fields actually present in the request.
   */
  private static readonly GATED_SECTIONS: ReadonlyArray<{
    permission: PermissionKey;
    label: string;
    fields: readonly (keyof UpdateAgentDto)[];
  }> = [
    {
      permission: "Agent:UpdatePrompt",
      label: "the system prompt",
      fields: ["systemPrompt"],
    },
    {
      permission: "Agent:UpdateHandover",
      label: "human-handover settings",
      fields: [
        "humanTakeoverEnabled",
        "showTalkToHumanButton",
        "humanConnectedLabel",
        "handoverEmailEnabled",
        "handoverEmailRecipients",
      ],
    },
    {
      permission: "Agent:UpdateIntegration",
      label: "integration settings",
      fields: ["aiConfig", "allowedDomains"],
    },
    {
      // Lives in the Data Capture section, beside the data fields, so it needs
      // the same permission as editing those fields.
      permission: "AgentDataField:Update",
      label: "data-capture settings",
      fields: ["capturePageUrl"],
    },
  ];

  private assertSectionAccess(
    dto: UpdateAgentDto,
    user: CurrentUserData,
  ): void {
    const granted = this.catalog.resolvePermissions(user.roleKeys ?? []);

    for (const section of AgentsService.GATED_SECTIONS) {
      // `undefined` means "not in this PATCH". An explicit null IS a change.
      const touched = section.fields.filter((f) => dto[f] !== undefined);
      if (touched.length === 0) continue;

      if (!granted.has(section.permission)) {
        this.log.warn("assertSectionAccess", "agent section write denied", {
          userId: user.id,
          permission: section.permission,
          fields: touched,
        });
        throw new ForbiddenException(
          `You do not have permission to change ${section.label}`,
        );
      }
    }

    // aiConfig.systemPromptTemplate replaces the system prompt at chat time, so
    // it needs the prompt permission on top of the integration one. A null
    // aiConfig clears the stored template, which changes the prompt as well.
    const changesPromptOverride =
      dto.aiConfig === null || dto.aiConfig?.systemPromptTemplate !== undefined;
    if (changesPromptOverride && !granted.has("Agent:UpdatePrompt")) {
      throw new ForbiddenException(
        "You do not have permission to change the system prompt",
      );
    }
  }

  /**
   * Allowed domains belong to the Integration section: an org user sees them
   * only with Agent:UpdateIntegration, the same permission that writes them.
   * Showing the list to someone who cannot change it, or hiding it from someone
   * who can, would let a save replace domains they never saw.
   *
   * The system prompt follows the same rule with Agent:UpdatePrompt: Agent:Read
   * is held by every org role, including the inbox and read-only ones.
   */
  private stripSensitiveFields<T extends Agent>(
    agent: T,
    user: CurrentUserData,
  ): Partial<Pick<T, "allowedDomains" | "systemPrompt">> &
    Omit<T, "allowedDomains" | "systemPrompt"> {
    if (!isOrgScoped(user)) return agent;
    const granted = this.catalog.resolvePermissions(user.roleKeys ?? []);
    const { allowedDomains, systemPrompt, ...rest } = agent;
    const canReadPrompt = granted.has("Agent:UpdatePrompt");
    return {
      ...rest,
      aiConfig: canReadPrompt
        ? agent.aiConfig
        : withoutPromptOverride(agent.aiConfig),
      ...(granted.has("Agent:UpdateIntegration") && { allowedDomains }),
      ...(canReadPrompt && { systemPrompt }),
    } as Partial<Pick<T, "allowedDomains" | "systemPrompt">> &
      Omit<T, "allowedDomains" | "systemPrompt">;
  }
}

function withoutPromptOverride(aiConfig: Agent["aiConfig"]): Agent["aiConfig"] {
  if (!aiConfig || typeof aiConfig !== "object" || Array.isArray(aiConfig)) {
    return aiConfig;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { systemPromptTemplate, ...rest } = aiConfig;
  return rest;
}
