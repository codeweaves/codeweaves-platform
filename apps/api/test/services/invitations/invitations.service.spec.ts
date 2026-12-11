import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InvitationsService } from "../../../src/services/invitations.service";
import { PermissionCatalogService } from "../../../src/common/rbac/permission-catalog.service";
import { PrismaService } from "../../../src/services/prisma.service";
import { EmailService } from "../../../src/services/email.service";
import { EmailTemplateService } from "../../../src/services/email-template.service";
import { ClerkManagementService } from "../../../src/services/clerk-management.service";
import { InvitationLoggerService } from "../../../src/common/logger/invitation.logger";
import { CryptoService } from "../../../src/common/crypto/crypto.service";
import { InvitationStatus, Prisma, Role } from "@prisma/client";

describe("InvitationsService", () => {
  let service: InvitationsService;
  let auditLogger: jest.Mocked<InvitationLoggerService>;

  const mockPrisma = {
    user: {
      findUnique: jest.fn(),
    },
    userInvitation: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    },
    // The invite template greets the inviting organization by name.
    organization: {
      findUnique: jest.fn(),
    },
  };

  const mockEmailService = {
    send: jest.fn(),
  };

  // The invite body now comes from the DB-backed TEAM_INVITATION template.
  const mockEmailTemplates = { render: jest.fn() };

  const mockConfigService = {
    get: (key: string, defaultValue?: string) => {
      const config: Record<string, string> = {
        DASHBOARD_URL: "http://localhost:3000",
      };
      return config[key] ?? defaultValue;
    },
  };

  const mockCrypto = { encrypt: jest.fn(), decrypt: jest.fn() };

  const mockClerkManagement = {
    createInvitation: jest.fn(),
    revokeInvitation: jest.fn(),
  };

  // A stored row carries both: roleKeys is what signup provisions from, and the
  // legacy `role` is still written so pre-RBAC pending invitations stay readable.
  const mockInvitation = {
    id: "inv-uuid-1",
    email: "new@example.com",
    role: Role.CLIENT,
    roleKeys: ["org.owner"],
    organizationId: "org-uuid-1",
    token: "token-uuid-1",
    reissueToken: "reissue-uuid-1",
    reissueCount: 0,
    status: InvitationStatus.PENDING,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    invitedBy: "user-uuid-1",
    clerkInvitationId: null as string | null,
  };

  // What a response may show of that row. toEqual treats an undefined key as
  // absent, so a response that still carries either token fails the match.
  const invitationView = {
    ...mockInvitation,
    token: undefined,
    reissueToken: undefined,
  };

  beforeEach(async () => {
    // jest.config sets resetMocks: true, so implementations are (re)established
    // here rather than at declaration.
    mockEmailTemplates.render.mockResolvedValue({
      subject: "You have been invited to Klivo",
      html: "<p>invite</p>",
      text: "invite",
    });
    mockPrisma.organization.findUnique.mockResolvedValue({ name: "Test Org" });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitationsService,
        {
          provide: PermissionCatalogService,
          useValue: {
            // Mirrors the seeded catalog closely enough for the scope checks.
            getRole: (key: string) =>
              key.startsWith("org.")
                ? {
                    key,
                    orgAllowed: true,
                    clientGrantable: key !== "org.owner",
                  }
                : { key, orgAllowed: false, clientGrantable: false },
          },
        },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EmailService, useValue: mockEmailService },
        { provide: EmailTemplateService, useValue: mockEmailTemplates },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: ClerkManagementService, useValue: mockClerkManagement },
        { provide: CryptoService, useValue: mockCrypto },
        {
          provide: InvitationLoggerService,
          useValue: {
            logInvitationCreated: jest.fn(),
            logInvitationCreationFailed: jest.fn(),
            logInvitationCreationException: jest.fn(),
            logInvitationResent: jest.fn(),
            logInvitationResentException: jest.fn(),
            logInvitationCancelled: jest.fn(),
            logInvitationCancelledException: jest.fn(),
            logInvitationReissued: jest.fn(),
            logInvitationReissuedException: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<InvitationsService>(InvitationsService);
    auditLogger = module.get(InvitationLoggerService);

    // Reset mocks but preserve config service (plain function, not jest.fn)
    jest.clearAllMocks();
    mockEmailService.send.mockResolvedValue({ id: "email-id" });

    // Default Clerk mock behavior
    mockClerkManagement.createInvitation.mockResolvedValue({
      id: "clerk_inv_new",
      url: "https://accounts.klivo.app/accept?__clerk_ticket=abc123",
    });
    mockClerkManagement.revokeInvitation.mockResolvedValue(undefined);
    mockCrypto.encrypt.mockImplementation((plain: string) => `enc(${plain})`);
    mockCrypto.decrypt.mockImplementation((enc: string) => enc.slice(4, -1));

    // Default prisma update mock (for clerkInvitationId updates)
    mockPrisma.userInvitation.update.mockImplementation(
      async ({
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => ({
        ...mockInvitation,
        ...data,
      }),
    );
  });

  describe("create", () => {
    const createDto = {
      email: "new@example.com",
      roleKeys: ["org.owner"],
      organizationId: "org-uuid-1",
    };

    it("should create an invitation with correct expiration", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      mockPrisma.userInvitation.create.mockResolvedValue(mockInvitation);

      const result = await service.create(createDto, "user-uuid-1");

      expect(result).toEqual(invitationView);
      expect(mockPrisma.userInvitation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          email: "new@example.com",
          roleKeys: ["org.owner"],
          organizationId: "org-uuid-1",
          invitedBy: "user-uuid-1",
        }),
      });

      // Verify expiration is ~7 days from now
      const createCall = mockPrisma.userInvitation.create.mock.calls[0][0];
      const expiresAt = createCall.data.expiresAt as Date;
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      expect(expiresAt.getTime()).toBeGreaterThan(
        Date.now() + sevenDaysMs - 5000,
      );
      expect(expiresAt.getTime()).toBeLessThanOrEqual(
        Date.now() + sevenDaysMs + 5000,
      );
    });

    it("should normalize email to lowercase", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      mockPrisma.userInvitation.create.mockResolvedValue(mockInvitation);

      await service.create(
        { ...createDto, email: "NEW@EXAMPLE.COM" },
        "user-uuid-1",
      );

      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { email: "new@example.com" },
      });
      expect(mockPrisma.userInvitation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ email: "new@example.com" }),
      });
    });

    it("should reject if user already exists", async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: "existing-user" });

      await expect(service.create(createDto, "user-uuid-1")).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.create(createDto, "user-uuid-1")).rejects.toThrow(
        "User with this email already exists",
      );
    });

    it("should reject if pending invitation already exists", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(mockInvitation);

      await expect(service.create(createDto, "user-uuid-1")).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.create(createDto, "user-uuid-1")).rejects.toThrow(
        "Pending invitation already exists for this email",
      );
    });

    it("should handle P2002 unique constraint violation", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      const p2002Error = new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed",
        { code: "P2002", clientVersion: "6.0.0" },
      );
      mockPrisma.userInvitation.create.mockRejectedValue(p2002Error);

      await expect(service.create(createDto, "user-uuid-1")).rejects.toThrow(
        new BadRequestException(
          "Pending invitation already exists for this email",
        ),
      );
    });

    it("should send invitation email after creation", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      mockPrisma.userInvitation.create.mockResolvedValue(mockInvitation);

      await service.create(createDto, "user-uuid-1");

      // The body now comes from the DB-backed TEAM_INVITATION template, so the
      // assertion is on the variables handed to the renderer rather than on
      // inline HTML (which the founders can now edit at will).
      expect(mockEmailTemplates.render).toHaveBeenCalledWith(
        "TEAM_INVITATION",
        expect.objectContaining({
          orgName: "Test Org",
          actionLabel: "Set Your Password",
          expiresIn: "7 days",
        }),
      );
      expect(mockEmailService.send).toHaveBeenCalledWith({
        to: mockInvitation.email,
        subject: "You have been invited to Klivo",
        html: "<p>invite</p>",
        text: "invite",
        tags: { type: "TEAM_INVITATION" },
        organizationId: mockInvitation.organizationId,
      });
    });

    it("falls back to the product name when the invite has no organization", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      mockPrisma.userInvitation.create.mockResolvedValue({
        ...mockInvitation,
        organizationId: null,
      });

      await service.create(createDto, "user-uuid-1");

      expect(mockPrisma.organization.findUnique).not.toHaveBeenCalled();
      expect(mockEmailTemplates.render).toHaveBeenCalledWith(
        "TEAM_INVITATION",
        expect.objectContaining({ orgName: "Klivo" }),
      );
    });

    // An invitation is already persisted (and created in Clerk) by this point —
    // a template/mail problem must not roll it back.
    it("still creates the invitation when the email render fails", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      mockPrisma.userInvitation.create.mockResolvedValue(mockInvitation);
      mockEmailTemplates.render.mockRejectedValue(
        new Error("template missing"),
      );

      const result = await service.create(createDto, "user-uuid-1");

      expect(result).toEqual(invitationView);
      expect(mockEmailService.send).not.toHaveBeenCalled();
    });

    it("should create a Clerk invitation and store its id on create", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      mockPrisma.userInvitation.create.mockResolvedValue(mockInvitation);

      await service.create(createDto, "user-uuid-1");

      expect(mockClerkManagement.createInvitation).toHaveBeenCalledWith({
        email: "new@example.com",
        redirectUrl: "http://localhost:3000/sign-up?invitation=token-uuid-1",
        expiresInDays: 7,
        organizationId: "org-uuid-1",
      });
      // Fresh invitation has no prior Clerk invitation → nothing to revoke
      expect(mockClerkManagement.revokeInvitation).not.toHaveBeenCalled();
      // Should store the Clerk invitation id on the invitation row
      expect(mockPrisma.userInvitation.update).toHaveBeenCalledWith({
        where: { id: mockInvitation.id },
        data: {
          clerkInvitationId: "clerk_inv_new",
          clerkTicketUrl:
            "enc(https://accounts.klivo.app/accept?__clerk_ticket=abc123)",
        },
      });
    });

    it("should handle Clerk failure gracefully on create", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.userInvitation.findFirst.mockResolvedValue(null);
      mockPrisma.userInvitation.create.mockResolvedValue(mockInvitation);
      mockClerkManagement.createInvitation.mockRejectedValue(
        new Error("Clerk API down"),
      );

      // Should not throw — invitation is still created
      const result = await service.create(createDto, "user-uuid-1");

      expect(result).toEqual(invitationView);
      // Email still sent, with the fallback signup URL + label.
      expect(mockEmailTemplates.render).toHaveBeenCalledWith(
        "TEAM_INVITATION",
        expect.objectContaining({
          actionLabel: "Create Your Account",
          actionUrl: expect.stringContaining("/signup?token="),
        }),
      );
      expect(mockEmailService.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: mockInvitation.email }),
      );
    });
  });

  describe("findAll", () => {
    it("should return paginated invitations with defaults", async () => {
      const invitations = [mockInvitation];
      mockPrisma.userInvitation.findMany.mockResolvedValue(invitations);
      mockPrisma.userInvitation.count.mockResolvedValue(1);

      const result = await service.findAll();

      expect(result).toEqual({
        data: [invitationView],
        meta: { page: 1, limit: 20, total: 1, totalPages: 1 },
      });
      expect(mockPrisma.userInvitation.findMany).toHaveBeenCalledWith({
        where: {},
        orderBy: { createdAt: "desc" },
        skip: 0,
        take: 20,
      });
      expect(mockPrisma.userInvitation.count).toHaveBeenCalledWith({
        where: {},
      });
    });

    it("should apply search filter on email", async () => {
      mockPrisma.userInvitation.findMany.mockResolvedValue([]);
      mockPrisma.userInvitation.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 10,
        search: "test@",
        sortBy: "createdAt",
        sortOrder: "desc",
      });

      const expectedWhere = {
        email: { contains: "test@", mode: "insensitive" },
      };
      expect(mockPrisma.userInvitation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
      expect(mockPrisma.userInvitation.count).toHaveBeenCalledWith({
        where: expectedWhere,
      });
    });

    it("should apply status filter (single value translates to IN clause)", async () => {
      mockPrisma.userInvitation.findMany.mockResolvedValue([]);
      mockPrisma.userInvitation.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 10,
        status: InvitationStatus.PENDING,
        sortBy: "createdAt",
        sortOrder: "desc",
      });

      // Single + multi status filters share one `IN (...)` query path.
      const expectedWhere = { status: { in: [InvitationStatus.PENDING] } };
      expect(mockPrisma.userInvitation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
    });

    it("should apply multi-status filter via statuses array", async () => {
      mockPrisma.userInvitation.findMany.mockResolvedValue([]);
      mockPrisma.userInvitation.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 10,
        statuses: [InvitationStatus.PENDING, InvitationStatus.EXPIRED],
        sortBy: "createdAt",
        sortOrder: "desc",
      });

      const expectedWhere = {
        status: { in: [InvitationStatus.PENDING, InvitationStatus.EXPIRED] },
      };
      expect(mockPrisma.userInvitation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
    });

    it("should apply both search and status filters", async () => {
      mockPrisma.userInvitation.findMany.mockResolvedValue([]);
      mockPrisma.userInvitation.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 10,
        search: "admin",
        status: InvitationStatus.EXPIRED,
        sortBy: "createdAt",
        sortOrder: "desc",
      });

      const expectedWhere = {
        email: { contains: "admin", mode: "insensitive" },
        status: { in: [InvitationStatus.EXPIRED] },
      };
      expect(mockPrisma.userInvitation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
    });

    it("should handle pagination correctly", async () => {
      mockPrisma.userInvitation.findMany.mockResolvedValue([]);
      mockPrisma.userInvitation.count.mockResolvedValue(25);

      const result = await service.findAll({
        page: 2,
        limit: 10,
        sortBy: "createdAt",
        sortOrder: "desc",
      });

      expect(result.meta).toEqual({
        page: 2,
        limit: 10,
        total: 25,
        totalPages: 3,
      });
      expect(mockPrisma.userInvitation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 10, take: 10 }),
      );
    });

    it("should apply sorting", async () => {
      mockPrisma.userInvitation.findMany.mockResolvedValue([]);
      mockPrisma.userInvitation.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 10,
        sortBy: "email",
        sortOrder: "asc",
      });

      expect(mockPrisma.userInvitation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { email: "asc" } }),
      );
    });
  });

  describe("findById", () => {
    it("should return invitation by id", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);

      const result = await service.findById("inv-uuid-1");

      expect(result).toEqual(invitationView);
    });

    it("should throw NotFoundException if not found", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(null);

      await expect(service.findById("not-found")).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("resend", () => {
    it("should resend a pending invitation with updated expiration", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);
      const updatedInvitation = { ...mockInvitation, token: "token-uuid-2" };
      mockPrisma.userInvitation.update.mockResolvedValueOnce(updatedInvitation);

      const result = await service.resend("inv-uuid-1");

      expect(result).toEqual(invitationView);
      expect(mockPrisma.userInvitation.update).toHaveBeenCalledWith({
        where: { id: "inv-uuid-1" },
        data: { token: expect.any(String), expiresAt: expect.any(Date) },
      });
      expect(mockEmailService.send).toHaveBeenCalled();
    });

    it("should throw NotFoundException if invitation not found", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(null);

      await expect(service.resend("not-found")).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should reject resend for non-pending invitations", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        status: InvitationStatus.ACCEPTED,
      });

      await expect(service.resend("inv-uuid-1")).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.resend("inv-uuid-1")).rejects.toThrow(
        "Can only resend pending invitations",
      );
    });

    it("should generate a fresh Clerk ticket on resend", async () => {
      const invitationWithClerk = {
        ...mockInvitation,
        clerkInvitationId: "clerk_inv_old",
      };
      mockPrisma.userInvitation.findUnique.mockResolvedValue(
        invitationWithClerk,
      );
      mockPrisma.userInvitation.update.mockResolvedValueOnce(
        invitationWithClerk,
      );

      await service.resend("inv-uuid-1");

      // Stale Clerk invitation revoked, fresh one issued
      expect(mockClerkManagement.revokeInvitation).toHaveBeenCalledWith(
        "clerk_inv_old",
        mockInvitation.organizationId,
      );
      expect(mockClerkManagement.createInvitation).toHaveBeenCalled();
      expect(mockEmailTemplates.render).toHaveBeenCalledWith(
        "TEAM_INVITATION",
        expect.objectContaining({ actionLabel: "Set Your Password" }),
      );
      expect(mockEmailService.send).toHaveBeenCalled();
    });
  });

  describe("reissue", () => {
    it("should reissue an expired invitation", async () => {
      const expiredInvitation = {
        ...mockInvitation,
        status: InvitationStatus.EXPIRED,
        expiresAt: new Date(Date.now() - 1000),
        reissueCount: 0,
      };
      mockPrisma.userInvitation.findUnique.mockResolvedValue(expiredInvitation);
      mockPrisma.userInvitation.update.mockResolvedValueOnce({
        ...expiredInvitation,
        status: InvitationStatus.PENDING,
        reissueCount: 1,
      });

      const result = await service.reissue("reissue-uuid-1");

      expect(result).toEqual({ message: "Invitation reissued successfully" });
      expect(mockPrisma.userInvitation.update).toHaveBeenCalledWith({
        where: { id: mockInvitation.id },
        data: {
          token: expect.any(String),
          status: InvitationStatus.PENDING,
          reissueCount: { increment: 1 },
          expiresAt: expect.any(Date),
        },
      });
    });

    it("should throw NotFoundException for invalid reissue token", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(null);

      await expect(service.reissue("bad-token")).rejects.toThrow(
        NotFoundException,
      );
      await expect(service.reissue("bad-token")).rejects.toThrow(
        "Invalid reissue token",
      );
    });

    it("should reject reissue for accepted invitations", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        status: InvitationStatus.ACCEPTED,
      });

      await expect(service.reissue("reissue-uuid-1")).rejects.toThrow(
        new BadRequestException("Invitation already accepted"),
      );
    });

    it("should reject reissue for non-expired invitations", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        status: InvitationStatus.PENDING,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });

      await expect(service.reissue("reissue-uuid-1")).rejects.toThrow(
        new BadRequestException("Invitation is still valid"),
      );
    });

    it("should enforce maximum reissue count", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        status: InvitationStatus.EXPIRED,
        expiresAt: new Date(Date.now() - 1000),
        reissueCount: 5,
      });

      await expect(service.reissue("reissue-uuid-1")).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.reissue("reissue-uuid-1")).rejects.toThrow(
        "Maximum reissue attempts reached",
      );
    });

    it("should send email after reissue", async () => {
      const expiredInvitation = {
        ...mockInvitation,
        status: InvitationStatus.EXPIRED,
        expiresAt: new Date(Date.now() - 1000),
        reissueCount: 2,
      };
      mockPrisma.userInvitation.findUnique.mockResolvedValue(expiredInvitation);
      mockPrisma.userInvitation.update.mockResolvedValueOnce({
        ...expiredInvitation,
        status: InvitationStatus.PENDING,
        reissueCount: 3,
      });

      await service.reissue("reissue-uuid-1");

      expect(mockEmailService.send).toHaveBeenCalled();
    });

    it("should generate a fresh Clerk ticket on reissue", async () => {
      const expiredInvitation = {
        ...mockInvitation,
        status: InvitationStatus.EXPIRED,
        expiresAt: new Date(Date.now() - 1000),
        reissueCount: 0,
        clerkInvitationId: "clerk_inv_old",
      };
      mockPrisma.userInvitation.findUnique.mockResolvedValue(expiredInvitation);
      mockPrisma.userInvitation.update.mockResolvedValueOnce({
        ...expiredInvitation,
        status: InvitationStatus.PENDING,
        reissueCount: 1,
      });

      await service.reissue("reissue-uuid-1");

      expect(mockClerkManagement.revokeInvitation).toHaveBeenCalledWith(
        "clerk_inv_old",
        mockInvitation.organizationId,
      );
      expect(mockClerkManagement.createInvitation).toHaveBeenCalled();
    });
  });

  describe("validate", () => {
    it("should return invitation details for a valid token", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);

      const result = await service.validate("token-uuid-1");

      expect(result).toEqual({
        email: mockInvitation.email,
        organizationId: mockInvitation.organizationId,
        role: mockInvitation.role,
        // The additive roles the signup page labels from. `role` is only the
        // legacy fallback for invitations issued before roleKeys existed.
        roleKeys: mockInvitation.roleKeys,
      });
      expect(mockPrisma.userInvitation.findUnique).toHaveBeenCalledWith({
        where: { token: "token-uuid-1" },
      });
    });

    it("should throw NotFoundException for invalid token", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(null);

      await expect(service.validate("bad-token")).rejects.toThrow(
        NotFoundException,
      );
      await expect(service.validate("bad-token")).rejects.toThrow(
        "Invalid invitation token",
      );
    });

    it("should throw BadRequestException for already-used invitation", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        status: InvitationStatus.ACCEPTED,
      });

      await expect(service.validate("token-uuid-1")).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.validate("token-uuid-1")).rejects.toThrow(
        "Invitation has already been used",
      );
    });

    it("should throw BadRequestException for EXPIRED status invitation", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        status: InvitationStatus.EXPIRED,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // not yet expired by date
      });

      try {
        await service.validate("token-uuid-1");
        fail("Expected BadRequestException");
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
        const response = (error as BadRequestException).getResponse();
        expect(response).toEqual(
          expect.objectContaining({
            message: "Invitation has expired",
            reissueToken: mockInvitation.reissueToken,
          }),
        );
      }
    });

    it("should throw BadRequestException with reissueToken for expired invitation", async () => {
      const expiredInvitation = {
        ...mockInvitation,
        expiresAt: new Date(Date.now() - 1000),
      };
      mockPrisma.userInvitation.findUnique.mockResolvedValue(expiredInvitation);

      try {
        await service.validate("token-uuid-1");
        fail("Expected BadRequestException");
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
        const response = (error as BadRequestException).getResponse();
        expect(response).toEqual(
          expect.objectContaining({
            message: "Invitation has expired",
            reissueToken: mockInvitation.reissueToken,
          }),
        );
      }
    });
  });

  describe("bearer tokens in responses", () => {
    it("never returns token or reissueToken from list, read, resend or cancel", async () => {
      mockPrisma.userInvitation.findMany.mockResolvedValue([mockInvitation]);
      mockPrisma.userInvitation.count.mockResolvedValue(1);
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);
      mockPrisma.userInvitation.delete.mockResolvedValue(mockInvitation);

      const responses = [
        ...(await service.findAll()).data,
        await service.findById("inv-uuid-1"),
        await service.resend("inv-uuid-1"),
        await service.cancel("inv-uuid-1"),
      ];

      for (const response of responses) {
        expect(response).not.toHaveProperty("token");
        expect(response).not.toHaveProperty("reissueToken");
        expect(response).toHaveProperty("email", mockInvitation.email);
      }
    });

    it("keeps token and reissueToken out of the audit rows for resend and cancel", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);
      mockPrisma.userInvitation.delete.mockResolvedValue(mockInvitation);

      await service.resend("inv-uuid-1");
      await service.cancel("inv-uuid-1");

      const audited = [
        auditLogger.logInvitationResent,
        auditLogger.logInvitationCancelled,
      ].map((log) => log.mock.calls[0]?.[1].response);
      for (const row of audited) {
        expect(row).not.toHaveProperty("token");
        expect(row).not.toHaveProperty("reissueToken");
        expect(row).toHaveProperty("email", mockInvitation.email);
      }
    });

    it("puts the rotated token, not the old one, in the Clerk redirect on resend", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);

      await service.resend("inv-uuid-1");

      const [{ data }] = mockPrisma.userInvitation.update.mock.calls[0];
      expect(data.token).not.toBe(mockInvitation.token);
      expect(mockClerkManagement.createInvitation).toHaveBeenCalledWith(
        expect.objectContaining({
          redirectUrl: `http://localhost:3000/sign-up?invitation=${data.token}`,
        }),
      );
    });
  });

  describe("short link", () => {
    const clerkUrl = "https://accounts.klivo.app/accept?__clerk_ticket=abc123";
    const signUpPage = "http://localhost:3000/sign-up?invitation=token-uuid-1";
    const live = {
      status: InvitationStatus.PENDING,
      expiresAt: mockInvitation.expiresAt,
    };

    it("stores the Clerk link encrypted and emails the short link instead", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);
      mockEmailTemplates.render.mockResolvedValue({
        subject: "s",
        html: "h",
        text: "t",
      });

      await service.resend("inv-uuid-1");

      const saved = mockPrisma.userInvitation.update.mock.calls
        .map(([args]) => args.data)
        .find((data) => "clerkTicketUrl" in data);
      expect(saved.clerkTicketUrl).toBe(`enc(${clerkUrl})`);
      const [, variables] = mockEmailTemplates.render.mock.calls[0];
      expect(variables.actionUrl).toMatch(
        /^http:\/\/localhost:3000\/invite\/[0-9a-f-]{36}$/,
      );
      expect(JSON.stringify(variables)).not.toContain("__clerk_ticket");
    });

    it("never returns the stored Clerk link in a response", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        clerkTicketUrl: `enc(${clerkUrl})`,
      });

      expect(await service.findById("inv-uuid-1")).not.toHaveProperty(
        "clerkTicketUrl",
      );
    });

    it("forwards a live link to Clerk", async () => {
      mockPrisma.userInvitation.findUnique
        .mockResolvedValueOnce(live)
        .mockResolvedValueOnce({ clerkTicketUrl: `enc(${clerkUrl})` });

      await expect(service.open("token-uuid-1")).resolves.toBe(clerkUrl);
    });

    it("sends a revoked, expired, used or unknown link to the sign-up page", async () => {
      const dead = [
        null,
        { ...live, status: InvitationStatus.REVOKED },
        { ...live, status: InvitationStatus.ACCEPTED },
        { ...live, expiresAt: new Date(Date.now() - 1000) },
      ];
      for (const state of dead) {
        mockPrisma.userInvitation.findUnique.mockResolvedValueOnce(state);
        await expect(service.open("token-uuid-1")).resolves.toBe(signUpPage);
      }
      expect(mockCrypto.decrypt).not.toHaveBeenCalled();
    });

    it("sends a live link with no stored Clerk link to the sign-up page", async () => {
      mockPrisma.userInvitation.findUnique
        .mockResolvedValueOnce(live)
        .mockResolvedValueOnce({ clerkTicketUrl: null });

      await expect(service.open("token-uuid-1")).resolves.toBe(signUpPage);
    });
  });

  describe("check", () => {
    const stored = (overrides: {
      status?: InvitationStatus;
      expiresAt?: Date;
    }) => ({
      status: overrides.status ?? mockInvitation.status,
      expiresAt: overrides.expiresAt ?? mockInvitation.expiresAt,
    });

    it("reports a pending, unexpired link as valid", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(stored({}));

      await expect(service.check("token-uuid-1")).resolves.toEqual({
        valid: true,
      });
      expect(mockPrisma.userInvitation.findUnique).toHaveBeenCalledWith({
        where: { token: "token-uuid-1" },
        select: { status: true, expiresAt: true },
      });
    });

    it("reports an unknown token as not_found", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(null);

      await expect(service.check("nope")).resolves.toEqual({
        valid: false,
        reason: "not_found",
      });
    });

    it("reports an accepted link as accepted", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(
        stored({ status: InvitationStatus.ACCEPTED }),
      );

      await expect(service.check("token-uuid-1")).resolves.toEqual({
        valid: false,
        reason: "accepted",
      });
    });

    it("reports a revoked link as cancelled", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(
        stored({ status: InvitationStatus.REVOKED }),
      );

      await expect(service.check("token-uuid-1")).resolves.toEqual({
        valid: false,
        reason: "cancelled",
      });
    });

    it("reports an EXPIRED or past-expiry link as expired", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValueOnce(
        stored({ status: InvitationStatus.EXPIRED }),
      );
      mockPrisma.userInvitation.findUnique.mockResolvedValueOnce(
        stored({ expiresAt: new Date(Date.now() - 1000) }),
      );

      for (let i = 0; i < 2; i++) {
        await expect(service.check("token-uuid-1")).resolves.toEqual({
          valid: false,
          reason: "expired",
        });
      }
    });
  });

  describe("cancel", () => {
    it("should delete the invitation", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);
      mockPrisma.userInvitation.delete.mockResolvedValue(mockInvitation);

      const result = await service.cancel("inv-uuid-1");

      expect(result).toEqual(invitationView);
      expect(mockPrisma.userInvitation.delete).toHaveBeenCalledWith({
        where: { id: "inv-uuid-1" },
      });
    });

    it("should throw NotFoundException if invitation not found", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(null);

      await expect(service.cancel("not-found")).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should reject cancellation of accepted invitations", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue({
        ...mockInvitation,
        status: InvitationStatus.ACCEPTED,
      });

      await expect(service.cancel("inv-uuid-1")).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.cancel("inv-uuid-1")).rejects.toThrow(
        "Cannot cancel an accepted invitation",
      );
    });

    it("should revoke the Clerk invitation when cancelling one with clerkInvitationId", async () => {
      const invitationWithClerk = {
        ...mockInvitation,
        clerkInvitationId: "clerk_inv_x",
      };
      mockPrisma.userInvitation.findUnique.mockResolvedValue(
        invitationWithClerk,
      );
      mockPrisma.userInvitation.delete.mockResolvedValue(invitationWithClerk);

      await service.cancel("inv-uuid-1");

      expect(mockClerkManagement.revokeInvitation).toHaveBeenCalledWith(
        "clerk_inv_x",
        mockInvitation.organizationId,
      );
      expect(mockPrisma.userInvitation.delete).toHaveBeenCalledWith({
        where: { id: "inv-uuid-1" },
      });
    });

    it("should not revoke a Clerk invitation when none was issued", async () => {
      mockPrisma.userInvitation.findUnique.mockResolvedValue(mockInvitation);
      mockPrisma.userInvitation.delete.mockResolvedValue(mockInvitation);

      await service.cancel("inv-uuid-1");

      expect(mockClerkManagement.revokeInvitation).not.toHaveBeenCalled();
    });

    it("should throw ServiceUnavailableException when Clerk revoke fails on cancel", async () => {
      const invitationWithClerk = {
        ...mockInvitation,
        clerkInvitationId: "clerk_inv_x",
      };
      mockPrisma.userInvitation.findUnique.mockResolvedValue(
        invitationWithClerk,
      );
      mockClerkManagement.revokeInvitation.mockRejectedValue(
        new Error("Clerk API down"),
      );

      // Should throw — invitation must NOT be deleted to preserve clerkInvitationId
      await expect(service.cancel("inv-uuid-1")).rejects.toThrow(
        "Failed to revoke Clerk invitation; invitation was not cancelled. Please retry.",
      );

      expect(mockPrisma.userInvitation.delete).not.toHaveBeenCalled();
    });
  });
});
