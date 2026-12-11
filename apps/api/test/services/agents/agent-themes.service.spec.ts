import { Test, TestingModule } from "@nestjs/testing";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { AgentThemesService } from "../../../src/services/agent-themes.service";
import { PermissionCatalogService } from "../../../src/common/rbac/permission-catalog.service";
import { PrismaService } from "../../../src/services/prisma.service";
import { AgentLoggerService } from "../../../src/common/logger/agent.logger";
import { FilesService } from "../../../src/services/files.service";
import { Role, AccessScope } from "@prisma/client";
import type { CurrentUserData } from "../../../src/decorators/current-user.decorator";
import {
  defaultWidgetTheme,
  widgetThemeSchema,
  partialWidgetThemeSchema,
} from "../../../src/models/agent-theme.dto";
import { ZodValidationPipe } from "../../../src/pipes/zod-validation.pipe";
import type { WidgetTheme } from "../../../src/models/agent-theme.dto";

describe("AgentThemesService", () => {
  let service: AgentThemesService;

  const mockPrismaService = {
    agent: {
      findFirst: jest.fn(),
    },
    agentTheme: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
      createMany: jest.fn(),
    },
    $transaction: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([]),
  };

  const mockAgentLogger = {
    logThemeUpdated: jest.fn(),
    logThemeReset: jest.fn(),
    logConsentNoticeUpdated: jest.fn(),
  };

  const mockFiles = {
    removeFilesDroppedFromTheme: jest.fn(),
    assertNewUploadsExist: jest.fn(),
  };

  const orgId = "123e4567-e89b-12d3-a456-426614174000";
  const otherOrgId = "223e4567-e89b-12d3-a456-426614174000";
  const agentId = "333e4567-e89b-12d3-a456-426614174000";

  const mockAgent = {
    id: agentId,
    organizationId: orgId,
    deletedAt: null,
  };

  const adminUser: CurrentUserData = {
    clerkId: "user_admin",
    email: "admin@test.com",
    id: "admin-user-id",
    role: Role.ADMIN,

    accessScope: AccessScope.PLATFORM,

    roleKeys: [
      "platform.support",
      "platform.ops",
      "platform.privacy",
      "platform.agent_admin",
    ],
    organizationId: orgId,
    organization: { id: orgId, name: "Test Org", slug: "test-org" },
  };

  const superAdminUser: CurrentUserData = {
    clerkId: "user_superadmin",
    email: "superadmin@test.com",
    id: "super-admin-user-id",
    role: Role.SUPER_ADMIN,

    accessScope: AccessScope.PLATFORM,

    roleKeys: ["platform.super_admin"],
    organizationId: null,
    organization: null,
  };

  const clientUser: CurrentUserData = {
    clerkId: "user_client",
    email: "client@test.com",
    id: "client-user-id",
    role: Role.CLIENT,

    accessScope: AccessScope.ORG,

    roleKeys: ["org.owner"],
    organizationId: orgId,
    organization: { id: orgId, name: "Test Org", slug: "test-org" },
  };

  const otherOrgClient: CurrentUserData = {
    clerkId: "user_other",
    email: "other@test.com",
    id: "other-user-id",
    role: Role.CLIENT,

    accessScope: AccessScope.ORG,

    roleKeys: ["org.owner"],
    organizationId: otherOrgId,
    organization: { id: otherOrgId, name: "Other Org", slug: "other-org" },
  };

  const customTheme: WidgetTheme = {
    ...defaultWidgetTheme,
    header: { ...defaultWidgetTheme.header, title: "Custom Title" },
  };

  /** Permissions the caller holds. Reset each test; narrowed where relevant. */
  const ALL_SECTIONS = [
    "AgentTheme:Update",
    "AgentTheme:UpdateBranding",
    "AgentTheme:UpdateConsent",
  ];
  let granted = new Set<string>(ALL_SECTIONS);

  beforeEach(async () => {
    granted = new Set<string>(ALL_SECTIONS);

    // Default: $transaction executes the callback with the mock prisma service itself
    mockPrismaService.$transaction.mockImplementation(
      (cb: (tx: typeof mockPrismaService) => Promise<unknown>) =>
        cb(mockPrismaService),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AgentThemesService,
        {
          provide: PermissionCatalogService,
          // Reads the mutable set below, so a test can revoke branding to
          // exercise the withheld path.
          useValue: { resolvePermissions: () => granted },
        },
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: AgentLoggerService, useValue: mockAgentLogger },
        { provide: FilesService, useValue: mockFiles },
      ],
    }).compile();

    service = module.get<AgentThemesService>(AgentThemesService);
    jest.clearAllMocks();

    // Re-apply $transaction default after clearAllMocks
    mockPrismaService.$transaction.mockImplementation(
      (cb: (tx: typeof mockPrismaService) => Promise<unknown>) =>
        cb(mockPrismaService),
    );
  });

  it("should be defined", () => {
    expect(service).toBeDefined();
  });

  describe("getTheme", () => {
    it("should return default theme with version 0 when no theme record exists (AC9)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue(null);

      return service.getTheme(agentId, adminUser).then((result) => {
        expect(result).toEqual({ config: defaultWidgetTheme, version: 0 });
      });
    });

    it("should return existing theme when record exists (AC1)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: customTheme,
        version: 3,
      });

      return service.getTheme(agentId, adminUser).then((result) => {
        expect(result).toEqual({ config: customTheme, version: 3 });
      });
    });

    it("should throw NotFoundException when agent does not exist", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(null);

      return expect(service.getTheme(agentId, adminUser)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should scope CLIENT users to their own org (AC7)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(null);

      return service.getTheme(agentId, otherOrgClient).catch(() => {
        expect(mockPrismaService.agent.findFirst).toHaveBeenCalledWith({
          where: {
            id: agentId,
            deletedAt: null,
            organizationId: otherOrgId,
          },
        });
      });
    });

    it("should not scope ADMIN users by org", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue(null);

      return service.getTheme(agentId, adminUser).then(() => {
        expect(mockPrismaService.agent.findFirst).toHaveBeenCalledWith({
          where: {
            id: agentId,
            deletedAt: null,
          },
        });
      });
    });

    it("should not scope SUPER_ADMIN users by org (AC7)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue(null);

      return service.getTheme(agentId, superAdminUser).then(() => {
        expect(mockPrismaService.agent.findFirst).toHaveBeenCalledWith({
          where: {
            id: agentId,
            deletedAt: null,
          },
        });
      });
    });
  });

  describe("updateTheme", () => {
    it("should create theme record if none exists via upsert (AC2, AC5)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: customTheme,
        version: 1,
      });

      return service
        .updateTheme(agentId, customTheme, adminUser)
        .then((result) => {
          expect(result).toEqual({ config: customTheme, version: 1 });
          expect(mockPrismaService.agentTheme.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
              where: { agentId },
              create: expect.objectContaining({ agentId, version: 1 }),
              update: expect.objectContaining({ version: { increment: 1 } }),
            }),
          );
          expect(mockAgentLogger.logThemeUpdated).toHaveBeenCalledWith(
            agentId,
            adminUser.id,
          );
        });
    });

    it("should replace full config and increment version (AC2, AC5)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: customTheme,
        version: 4,
      });

      return service
        .updateTheme(agentId, customTheme, adminUser)
        .then((result) => {
          expect(result.version).toBe(4);
          expect(mockPrismaService.agentTheme.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({ version: { increment: 1 } }),
            }),
          );
        });
    });

    it("should throw NotFoundException for non-existent agent", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(null);

      return expect(
        service.updateTheme(agentId, customTheme, adminUser),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe("patchTheme", () => {
    it("should deep merge partial config into existing theme within a transaction (AC3)", () => {
      const existingConfig = { ...defaultWidgetTheme };
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: existingConfig,
        version: 2,
      });

      const mergedConfig = {
        ...existingConfig,
        header: { ...existingConfig.header, title: "Patched Title" },
      };

      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: mergedConfig,
        version: 3,
      });

      return service
        .patchTheme(agentId, { header: { title: "Patched Title" } }, adminUser)
        .then((result) => {
          expect(result.version).toBe(3);
          expect(mockPrismaService.$transaction).toHaveBeenCalled();
          const upsertCall =
            mockPrismaService.agentTheme.upsert.mock.calls[0][0];
          const savedConfig = upsertCall.update.config as WidgetTheme;
          expect(savedConfig.header.title).toBe("Patched Title");
          expect(savedConfig.header.backgroundColor).toBe(
            defaultWidgetTheme.header.backgroundColor,
          );
        });
    });

    it("should merge into default theme when no record exists (AC3, AC9)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue(null);
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: {
          ...defaultWidgetTheme,
          header: { ...defaultWidgetTheme.header, title: "New" },
        },
        version: 1,
      });

      return service
        .patchTheme(agentId, { header: { title: "New" } }, adminUser)
        .then(() => {
          const upsertCall =
            mockPrismaService.agentTheme.upsert.mock.calls[0][0];
          const savedConfig = upsertCall.create.config as WidgetTheme;
          expect(savedConfig.header.title).toBe("New");
          expect(savedConfig.icon).toEqual(defaultWidgetTheme.icon);
        });
    });

    it("should increment version on patch (AC5)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: defaultWidgetTheme,
        version: 5,
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: defaultWidgetTheme,
        version: 6,
      });

      return service
        .patchTheme(agentId, { body: { backgroundColor: "#000" } }, adminUser)
        .then(() => {
          expect(mockPrismaService.agentTheme.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({ version: { increment: 1 } }),
            }),
          );
        });
    });
  });

  /**
   * Branding is the "Powered by Klivo" footer. It shares the theme's single JSONB
   * column with appearance and chat interface, so no permission can separate
   * them — one endpoint writes the whole value. This is the field-level rule
   * that stands in for that, and the reason it must be tested at the service
   * rather than trusted to the editor hiding the section.
   */
  describe("branding is withheld without AgentTheme:UpdateBranding", () => {
    // The permission is what decides now, not the access scope.
    beforeEach(() => {
      granted.delete("AgentTheme:UpdateBranding");
    });

    const storedBranding = {
      enabled: true,
      text: "Powered by Klivo",
      logoUrl: null,
    };

    it("keeps the stored branding when the caller lacks the permission", async () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: { ...customTheme, branding: storedBranding },
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: customTheme,
        version: 2,
      });

      await service.updateTheme(
        agentId,
        {
          ...customTheme,
          branding: { enabled: false, text: "Removed", logoUrl: null },
        } as never,
        clientUser,
      );

      const written = mockPrismaService.agentTheme.upsert.mock.calls[0][0];
      expect(written.update.config.branding).toEqual(storedBranding);
      expect(written.create.config.branding).toEqual(storedBranding);
    });

    it("lets a holder of the permission change branding", async () => {
      granted.add("AgentTheme:UpdateBranding");
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: customTheme,
        version: 2,
      });

      const newBranding = {
        enabled: false,
        text: "White label",
        logoUrl: null,
      };
      await service.updateTheme(
        agentId,
        { ...customTheme, branding: newBranding } as never,
        adminUser,
      );

      const written = mockPrismaService.agentTheme.upsert.mock.calls[0][0];
      expect(written.update.config.branding).toEqual(newBranding);
      // The one read is the consent-notice audit comparison, not a branding
      // read-back: the caller's own branding was written as sent.
      expect(mockPrismaService.agentTheme.findUnique).toHaveBeenCalledTimes(1);
    });

    it("ignores a branding patch from a caller without the permission", async () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: { ...customTheme, branding: storedBranding },
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: customTheme,
        version: 2,
      });

      await service.patchTheme(
        agentId,
        { branding: { enabled: false } } as never,
        clientUser,
      );

      const written = mockPrismaService.agentTheme.upsert.mock.calls[0][0];
      expect(written.update.config.branding).toEqual(storedBranding);
    });
  });

  describe("consent notice", () => {
    const liveConsent = {
      ...defaultWidgetTheme.consent,
      enabled: true,
      privacyPolicyUrl: "https://acme.test/privacy",
    };

    beforeEach(() => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
    });

    it("refuses to turn the notice on without a privacy policy link (PUT)", async () => {
      await expect(
        service.updateTheme(
          agentId,
          { ...customTheme, consent: { ...liveConsent, privacyPolicyUrl: "" } },
          adminUser,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrismaService.agentTheme.upsert).not.toHaveBeenCalled();
    });

    it("judges a PATCH on the merged result: enabling alone fails when no link is stored", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        agentId,
        config: defaultWidgetTheme,
        version: 1,
      });

      await expect(
        service.patchTheme(agentId, { consent: { enabled: true } }, adminUser),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrismaService.agentTheme.upsert).not.toHaveBeenCalled();
    });

    it("a partial consent PATCH keeps the stored wording (no field defaults leak in)", async () => {
      const stored = {
        ...customTheme,
        consent: { ...liveConsent, noticeText: "Our own lawyer text." },
      };
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        agentId,
        config: stored,
        version: 4,
      });
      mockPrismaService.agentTheme.upsert.mockImplementation(
        (args: { update: { config: unknown } }) =>
          Promise.resolve({ agentId, config: args.update.config, version: 5 }),
      );

      // Parse exactly as the controller's ZodValidationPipe does.
      const body = partialWidgetThemeSchema.parse({
        consent: { mode: "notice" },
      });
      await service.patchTheme(agentId, body, adminUser);

      const saved = mockPrismaService.agentTheme.upsert.mock.calls[0][0].update
        .config as WidgetTheme;
      expect(saved.consent.mode).toBe("notice");
      expect(saved.consent.noticeText).toBe("Our own lawyer text.");
      expect(saved.consent.privacyPolicyUrl).toBe("https://acme.test/privacy");
      expect(saved.consent.enabled).toBe(true);
    });

    it("a partial handover PATCH keeps the stored handover wording", async () => {
      const stored = {
        ...customTheme,
        handover: {
          ...defaultWidgetTheme.handover,
          requestedLabel: "One of our advisers will join shortly.",
          endedLabel: "Back with the assistant.",
        },
      };
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        agentId,
        config: stored,
        version: 4,
      });
      mockPrismaService.agentTheme.upsert.mockImplementation(
        (args: { update: { config: unknown } }) =>
          Promise.resolve({ agentId, config: args.update.config, version: 5 }),
      );

      const body = partialWidgetThemeSchema.parse({
        handover: { buttonLabel: "Talk to an adviser" },
      });
      await service.patchTheme(agentId, body, adminUser);

      const saved = mockPrismaService.agentTheme.upsert.mock.calls[0][0].update
        .config as WidgetTheme;
      expect(saved.handover).toEqual({
        ...stored.handover,
        buttonLabel: "Talk to an adviser",
      });
    });

    it("a handover PATCH on a theme stored before handover existed stores a complete section", async () => {
      const stored: Record<string, unknown> = { ...customTheme };
      delete stored.handover;
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        agentId,
        config: stored,
        version: 4,
      });
      mockPrismaService.agentTheme.upsert.mockImplementation(
        (args: { update: { config: unknown } }) =>
          Promise.resolve({ agentId, config: args.update.config, version: 5 }),
      );

      const body = partialWidgetThemeSchema.parse({
        handover: { buttonLabel: "Talk to an adviser" },
      });
      await service.patchTheme(agentId, body, adminUser);

      const saved = mockPrismaService.agentTheme.upsert.mock.calls[0][0].update
        .config as WidgetTheme;
      expect(saved.handover).toEqual({
        ...defaultWidgetTheme.handover,
        buttonLabel: "Talk to an adviser",
      });
    });

    it("a handover PATCH on a partly stored handover fills the missing fields", async () => {
      const stored = {
        ...customTheme,
        handover: {
          buttonLabel: "Talk to us",
          buttonBackgroundColor: "#000000",
          buttonTextColor: "#ffffff",
          connectedLineColor: "#10b981",
        },
      };
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        agentId,
        config: stored,
        version: 4,
      });
      mockPrismaService.agentTheme.upsert.mockImplementation(
        (args: { update: { config: unknown } }) =>
          Promise.resolve({ agentId, config: args.update.config, version: 5 }),
      );

      const body = partialWidgetThemeSchema.parse({
        handover: { buttonLabel: "Talk to an adviser" },
      });
      await service.patchTheme(agentId, body, adminUser);

      const saved = mockPrismaService.agentTheme.upsert.mock.calls[0][0].update
        .config as WidgetTheme;
      expect(saved.handover).toEqual({
        ...defaultWidgetTheme.handover,
        ...stored.handover,
        buttonLabel: "Talk to an adviser",
      });
    });

    it("rejects a starter without a message", () => {
      expect(
        partialWidgetThemeSchema.safeParse({ starters: [{}] }).success,
      ).toBe(false);
      expect(
        partialWidgetThemeSchema.safeParse({ starters: [{ message: "   " }] })
          .success,
      ).toBe(false);
      expect(
        partialWidgetThemeSchema.safeParse({ starters: [{ message: "Hi" }] })
          .success,
      ).toBe(true);
    });

    it("audits a notice change with the before and after wording", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: defaultWidgetTheme,
      });
      const saved = { ...customTheme, consent: liveConsent };
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: saved,
        version: 2,
      });

      await service.updateTheme(agentId, saved, adminUser);

      expect(mockAgentLogger.logConsentNoticeUpdated).toHaveBeenCalledWith(
        agentId,
        adminUser.id,
        expect.objectContaining({ enabled: false, privacyPolicyUrl: "" }),
        expect.objectContaining({
          enabled: true,
          privacyPolicyUrl: "https://acme.test/privacy",
          noticeText: liveConsent.noticeText,
          noticeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
        // The agent's org, not the actor's.
        mockAgent.organizationId,
      );
    });

    it("writes no notice audit when only other theme sections change", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: defaultWidgetTheme,
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: customTheme,
        version: 2,
      });

      await service.updateTheme(agentId, customTheme, adminUser);

      expect(mockAgentLogger.logThemeUpdated).toHaveBeenCalled();
      expect(mockAgentLogger.logConsentNoticeUpdated).not.toHaveBeenCalled();
    });

    it("treats a stored theme without the consent key like the default (no spurious audit)", async () => {
      const { consent: _omit, ...legacy } = defaultWidgetTheme;
      void _omit;
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: legacy,
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: defaultWidgetTheme,
        version: 2,
      });

      await service.updateTheme(agentId, defaultWidgetTheme, adminUser);

      expect(mockAgentLogger.logConsentNoticeUpdated).not.toHaveBeenCalled();
    });

    describe("without AgentTheme:UpdateConsent", () => {
      const storedConsent = {
        ...liveConsent,
        noticeText: "Our own lawyer text.",
      };
      const stored = { ...customTheme, consent: storedConsent };

      beforeEach(() => {
        granted.delete("AgentTheme:UpdateConsent");
        mockPrismaService.agentTheme.findUnique.mockResolvedValue({
          agentId,
          config: stored,
          version: 4,
        });
        mockPrismaService.agentTheme.upsert.mockImplementation(
          (args: { update: { config: unknown } }) =>
            Promise.resolve({
              agentId,
              config: args.update.config,
              version: 5,
            }),
        );
      });

      it("PUT that changes the notice is refused with 403, not dropped silently", async () => {
        await expect(
          service.updateTheme(
            agentId,
            {
              ...customTheme,
              consent: { ...defaultWidgetTheme.consent, enabled: false },
            },
            adminUser,
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(mockPrismaService.agentTheme.upsert).not.toHaveBeenCalled();
      });

      it("PUT that sends the stored notice back unchanged still saves the rest", async () => {
        await service.updateTheme(
          agentId,
          {
            ...customTheme,
            header: { ...customTheme.header, title: "New" },
            consent: storedConsent,
          },
          adminUser,
        );

        const saved = mockPrismaService.agentTheme.upsert.mock.calls[0][0]
          .update.config as WidgetTheme;
        expect(saved.header.title).toBe("New");
        expect(saved.consent).toEqual(storedConsent);
        expect(mockAgentLogger.logConsentNoticeUpdated).not.toHaveBeenCalled();
      });

      it("PATCH that changes the notice is refused with 403", async () => {
        const body = partialWidgetThemeSchema.parse({
          consent: { noticeText: "Hijacked" },
        });
        await expect(
          service.patchTheme(agentId, body, adminUser),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(mockPrismaService.agentTheme.upsert).not.toHaveBeenCalled();
      });

      it("reset resets the theme but keeps the notice live", async () => {
        await service.resetTheme(agentId, adminUser);

        const saved = mockPrismaService.agentTheme.upsert.mock.calls[0][0]
          .update.config as WidgetTheme;
        expect(saved.header.title).toBe(defaultWidgetTheme.header.title);
        expect(saved.consent).toEqual(storedConsent);
        expect(mockAgentLogger.logConsentNoticeUpdated).not.toHaveBeenCalled();
      });

      it("a legacy stored theme without the consent key equals the editor defaults", async () => {
        const { consent: _omit, ...legacy } = customTheme;
        void _omit;
        mockPrismaService.agentTheme.findUnique.mockResolvedValue({
          agentId,
          config: legacy,
          version: 4,
        });

        await expect(
          service.updateTheme(agentId, customTheme, adminUser),
        ).resolves.toBeDefined();
      });
    });

    it("audits a reset that turns a live notice off", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: { ...customTheme, consent: liveConsent },
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: defaultWidgetTheme,
        version: 3,
      });

      await service.resetTheme(agentId, adminUser);

      expect(mockAgentLogger.logConsentNoticeUpdated).toHaveBeenCalledWith(
        agentId,
        adminUser.id,
        expect.objectContaining({ enabled: true }),
        expect.objectContaining({ enabled: false }),
        mockAgent.organizationId,
      );
    });
  });

  describe("resetTheme", () => {
    it("should set config to defaults and increment version (AC4, AC5)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: defaultWidgetTheme,
        version: 4,
      });

      return service.resetTheme(agentId, adminUser).then((result) => {
        expect(result.config).toEqual(defaultWidgetTheme);
        expect(result.version).toBe(4);
        expect(mockPrismaService.agentTheme.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { agentId },
            create: expect.objectContaining({ agentId, version: 1 }),
            update: expect.objectContaining({ version: { increment: 1 } }),
          }),
        );
        expect(mockAgentLogger.logThemeReset).toHaveBeenCalledWith(
          agentId,
          adminUser.id,
        );
      });
    });

    it("should throw NotFoundException for non-existent agent", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(null);

      return expect(service.resetTheme(agentId, adminUser)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("uploaded files the save stops using", () => {
    const oldLogo =
      "https://cdn.example.com/agent-assets/o/a/header-logo/1-old.png";
    const newLogo =
      "https://cdn.example.com/agent-assets/o/a/header-logo/2-new.png";
    const withLogo = (url?: string): WidgetTheme => ({
      ...defaultWidgetTheme,
      header: { ...defaultWidgetTheme.header, logoUrl: url },
    });

    beforeEach(() => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockFiles.removeFilesDroppedFromTheme.mockResolvedValue(undefined);
    });

    it("full save: hands the stored and the saved config to the file cleanup", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: withLogo(oldLogo),
      });
      mockPrismaService.agentTheme.upsert.mockImplementation(
        ({ update }: { update: { config: unknown } }) => ({
          id: "theme-id",
          agentId,
          config: update.config,
          version: 2,
        }),
      );

      await service.updateTheme(agentId, withLogo(newLogo), adminUser);

      expect(mockFiles.removeFilesDroppedFromTheme).toHaveBeenCalledTimes(1);
      const arg = mockFiles.removeFilesDroppedFromTheme.mock.calls[0][0];
      expect(arg).toMatchObject({
        agentId,
        organizationId: orgId,
        userId: adminUser.id,
      });
      expect(arg.previousConfig.header.logoUrl).toBe(oldLogo);
      expect(arg.newConfig.header.logoUrl).toBe(newLogo);
    });

    it("field-by-field save: passes the merged result, not the partial", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: withLogo(oldLogo),
      });
      mockPrismaService.agentTheme.upsert.mockImplementation(
        ({ update }: { update: { config: unknown } }) => ({
          id: "theme-id",
          agentId,
          config: update.config,
          version: 3,
        }),
      );

      await service.patchTheme(
        agentId,
        { header: { title: "New title" } },
        adminUser,
      );

      const arg = mockFiles.removeFilesDroppedFromTheme.mock.calls[0][0];
      // The logo is untouched by this PATCH, so it is still in the new config
      // and the cleanup will not treat it as dropped.
      expect(arg.previousConfig.header.logoUrl).toBe(oldLogo);
      expect(arg.newConfig.header.logoUrl).toBe(oldLogo);
      expect(arg.newConfig.header.title).toBe("New title");
    });

    it("reset: passes the stored config and the defaults", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: withLogo(oldLogo),
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: defaultWidgetTheme,
        version: 5,
      });

      await service.resetTheme(agentId, adminUser);

      const arg = mockFiles.removeFilesDroppedFromTheme.mock.calls[0][0];
      expect(arg.previousConfig.header.logoUrl).toBe(oldLogo);
      expect(arg.newConfig).toEqual(defaultWidgetTheme);
    });

    it("does not wait for the cleanup: a slow storage delete never delays the save", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: withLogo(oldLogo),
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        id: "theme-id",
        agentId,
        config: withLogo(newLogo),
        version: 2,
      });
      mockFiles.removeFilesDroppedFromTheme.mockReturnValue(
        new Promise(() => undefined),
      );

      await expect(
        service.updateTheme(agentId, withLogo(newLogo), adminUser),
      ).resolves.toMatchObject({ version: 2 });
    });

    it("checks new uploads inside the locked write, for both save paths", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: withLogo(oldLogo),
      });
      mockPrismaService.agentTheme.upsert.mockImplementation(
        ({ update }: { update: { config: unknown } }) => ({
          id: "theme-id",
          agentId,
          config: update.config,
          version: 2,
        }),
      );

      await service.updateTheme(agentId, withLogo(newLogo), adminUser);
      await service.patchTheme(
        agentId,
        { header: { logoUrl: newLogo } },
        adminUser,
      );

      expect(mockFiles.assertNewUploadsExist).toHaveBeenCalledTimes(2);
      for (const [tx, arg] of mockFiles.assertNewUploadsExist.mock.calls) {
        expect(tx).toBe(mockPrismaService);
        expect(arg).toMatchObject({ agentId, organizationId: orgId });
        expect(arg.previousConfig.header.logoUrl).toBe(oldLogo);
        expect(arg.newConfig.header.logoUrl).toBe(newLogo);
      }
    });

    it("stores nothing when the save adds an upload that no longer exists", async () => {
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        config: withLogo(oldLogo),
      });
      mockFiles.assertNewUploadsExist.mockRejectedValue(
        new BadRequestException("An uploaded image is no longer available."),
      );

      await expect(
        service.updateTheme(agentId, withLogo(newLogo), adminUser),
      ).rejects.toThrow(BadRequestException);
      expect(mockPrismaService.agentTheme.upsert).not.toHaveBeenCalled();
      expect(mockFiles.removeFilesDroppedFromTheme).not.toHaveBeenCalled();
    });

    it("runs no cleanup when the save is refused", async () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(null);

      await expect(
        service.updateTheme(agentId, withLogo(newLogo), adminUser),
      ).rejects.toThrow(NotFoundException);
      expect(mockFiles.removeFilesDroppedFromTheme).not.toHaveBeenCalled();
    });
  });

  describe("expectedVersion (stale editor copies)", () => {
    type StoredTheme = { agentId: string; config: unknown; version: number };
    let stored: StoredTheme | null;

    // One in-memory row that answers each call the way Postgres would, so a
    // conditional write only lands when its version filter really matches.
    beforeEach(() => {
      stored = { agentId, config: defaultWidgetTheme, version: 3 };
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockImplementation(async () =>
        stored ? { ...stored } : null,
      );
      mockPrismaService.agentTheme.findUniqueOrThrow.mockImplementation(
        async () => {
          if (!stored) throw new Error("No AgentTheme found");
          return { ...stored };
        },
      );
      mockPrismaService.agentTheme.updateMany.mockImplementation(
        async ({
          where,
          data,
        }: {
          where: { agentId: string; version: number };
          data: { config: unknown; version: { increment: number } };
        }) => {
          if (
            !stored ||
            stored.agentId !== where.agentId ||
            stored.version !== where.version
          ) {
            return { count: 0 };
          }
          stored = {
            ...stored,
            config: data.config,
            version: stored.version + data.version.increment,
          };
          return { count: 1 };
        },
      );
      mockPrismaService.agentTheme.createMany.mockImplementation(
        async ({ data }: { data: StoredTheme }) => {
          if (stored) return { count: 0 };
          stored = { ...data };
          return { count: 1 };
        },
      );
      mockPrismaService.agentTheme.upsert.mockImplementation(
        async ({
          create,
          update,
        }: {
          create: StoredTheme;
          update: { config: unknown };
        }) => {
          stored = stored
            ? { ...stored, config: update.config, version: stored.version + 1 }
            : { ...create };
          return { ...stored };
        },
      );
    });

    const storedTitle = () =>
      (stored?.config as WidgetTheme | undefined)?.header.title;
    const storedVersion = () => stored?.version;

    it("saves and increments when the version matches", async () => {
      const result = await service.updateTheme(
        agentId,
        customTheme,
        adminUser,
        3,
      );

      expect(result.version).toBe(4);
      expect(stored?.version).toBe(4);
      expect(storedTitle()).toBe("Custom Title");
    });

    it("refuses a stale version with 409 and stores nothing", async () => {
      await expect(
        service.updateTheme(agentId, customTheme, adminUser, 2),
      ).rejects.toThrow(
        new ConflictException(
          "Someone else changed this agent. Reload to see their changes.",
        ),
      );

      expect(stored?.version).toBe(3);
      expect(storedTitle()).toBe(defaultWidgetTheme.header.title);
      expect(mockAgentLogger.logThemeUpdated).not.toHaveBeenCalled();
      expect(mockFiles.removeFilesDroppedFromTheme).not.toHaveBeenCalled();
    });

    it("saves as before when no version is sent", async () => {
      const result = await service.updateTheme(agentId, customTheme, adminUser);

      expect(result.version).toBe(4);
      expect(storedTitle()).toBe("Custom Title");
      expect(mockPrismaService.agentTheme.updateMany).not.toHaveBeenCalled();
    });

    it("lets only the first of two saves from the same loaded version through", async () => {
      await service.updateTheme(agentId, customTheme, adminUser, 3);
      const otherTab: WidgetTheme = {
        ...defaultWidgetTheme,
        icon: { ...defaultWidgetTheme.icon, position: "left" },
      };

      await expect(
        service.updateTheme(agentId, otherTab, adminUser, 3),
      ).rejects.toThrow(ConflictException);
      expect(stored?.version).toBe(4);
      expect(storedTitle()).toBe("Custom Title");
    });

    it("treats a missing theme as version 0", async () => {
      stored = null;

      const first = await service.updateTheme(
        agentId,
        customTheme,
        adminUser,
        0,
      );
      expect(first.version).toBe(1);

      await expect(
        service.updateTheme(agentId, customTheme, adminUser, 0),
      ).rejects.toThrow(ConflictException);
      expect(storedVersion()).toBe(1);
    });

    it("guards the field-by-field save and the reset too", async () => {
      await expect(
        service.patchTheme(agentId, { header: { title: "T" } }, adminUser, 2),
      ).rejects.toThrow(ConflictException);
      await expect(service.resetTheme(agentId, adminUser, 2)).rejects.toThrow(
        ConflictException,
      );
      expect(stored?.version).toBe(3);

      const patched = await service.patchTheme(
        agentId,
        { header: { title: "T" } },
        adminUser,
        3,
      );
      expect(patched.version).toBe(4);
      const reset = await service.resetTheme(agentId, adminUser, 4);
      expect(reset.version).toBe(5);
    });
  });

  describe("concurrent writes", () => {
    const lockSql = () =>
      (mockPrismaService.$queryRaw.mock.calls[0][0] as string[]).join("?");

    beforeEach(() => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue({
        agentId,
        config: defaultWidgetTheme,
        version: 1,
      });
      mockPrismaService.agentTheme.upsert.mockResolvedValue({
        agentId,
        config: defaultWidgetTheme,
        version: 2,
      });
    });

    it.each([
      [
        "updateTheme",
        () => service.updateTheme(agentId, defaultWidgetTheme, adminUser),
      ],
      [
        "patchTheme",
        () =>
          service.patchTheme(agentId, { header: { title: "T" } }, adminUser),
      ],
      ["resetTheme", () => service.resetTheme(agentId, adminUser)],
    ])(
      "%s locks the agent row in a transaction before reading the theme",
      async (_name, write) => {
        await write();

        expect(mockPrismaService.$transaction).toHaveBeenCalledTimes(1);
        // NO KEY UPDATE: excludes other theme writers, not FK inserts.
        expect(lockSql()).toMatch(
          /FROM agents WHERE id = \? FOR NO KEY UPDATE/,
        );
        expect(mockPrismaService.$queryRaw.mock.calls[0][1]).toBe(agentId);
        const lockedAt =
          mockPrismaService.$queryRaw.mock.invocationCallOrder[0];
        const readAt =
          mockPrismaService.agentTheme.findUnique.mock.invocationCallOrder[0];
        expect(Number(lockedAt)).toBeLessThan(Number(readAt));
      },
    );
  });

  describe("ensureAgentAccess (via CLIENT scoping)", () => {
    it("should allow CLIENT to access own org agent (AC7)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(mockAgent);
      mockPrismaService.agentTheme.findUnique.mockResolvedValue(null);

      return service.getTheme(agentId, clientUser).then((result) => {
        expect(result).toBeDefined();
        expect(mockPrismaService.agent.findFirst).toHaveBeenCalledWith({
          where: {
            id: agentId,
            deletedAt: null,
            organizationId: orgId,
          },
        });
      });
    });

    it("should reject CLIENT accessing another org agent (AC7)", () => {
      mockPrismaService.agent.findFirst.mockResolvedValue(null);

      return expect(service.getTheme(agentId, otherOrgClient)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("validation (AC8)", () => {
    it("should reject invalid config via ZodValidationPipe on PUT", () => {
      const pipe = new ZodValidationPipe(widgetThemeSchema);
      const invalidConfig = { header: { title: "only header" } };

      expect(() => pipe.transform(invalidConfig)).toThrow(BadRequestException);
    });
  });
});
