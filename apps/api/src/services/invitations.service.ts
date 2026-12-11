import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { PrismaService } from "./prisma.service";
import { EmailService } from "./email.service";
import { EmailTemplateService } from "./email-template.service";
import { ClerkManagementService } from "./clerk-management.service";
import {
  InvitationStatus,
  Prisma,
  Role,
  type UserInvitation,
} from "@prisma/client";
import {
  CreateInvitationDto,
  InvitationListQuery,
} from "../models/invitation.dto";
import { InvitationLoggerService } from "../common/logger/invitation.logger";
import { AppLogger } from "../common/logger/app-logger";
import { PermissionCatalogService } from "../common/rbac/permission-catalog.service";
import { CryptoService } from "../common/crypto/crypto.service";

const INVITATION_EXPIRY_DAYS = 7;
const MAX_REISSUE_COUNT = 5;

export type InvitationCheckReason =
  "cancelled" | "expired" | "accepted" | "not_found";

export type InvitationCheck =
  { valid: true } | { valid: false; reason: InvitationCheckReason };

/**
 * Both tokens and the Clerk link are bearer secrets, so no response or audit
 * row ever carries them.
 */
function toInvitationView(invitation: UserInvitation) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { token, reissueToken, clerkTicketUrl, ...view } = invitation;
  return view;
}

@Injectable()
export class InvitationsService {
  private readonly log = new AppLogger(InvitationsService.name);

  constructor(
    private prisma: PrismaService,
    private emailService: EmailService,
    private readonly emailTemplates: EmailTemplateService,
    private configService: ConfigService,
    private clerkManagement: ClerkManagementService,
    private readonly invitationLogger: InvitationLoggerService,
    private readonly catalog: PermissionCatalogService,
    private readonly crypto: CryptoService,
  ) {}

  async create(dto: CreateInvitationDto, invitedById: string) {
    const email = dto.email.toLowerCase();
    this.log.debug("create", "creating invitation", {
      roleKeys: dto.roleKeys,
      organizationId: dto.organizationId ?? null,
    });

    // Every requested role must exist. A typo would otherwise create an invite
    // that provisions an account with fewer roles than intended, silently.
    const unknown = dto.roleKeys.filter((k) => !this.catalog.getRole(k));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown role(s): ${unknown.join(", ")}`);
    }

    // An org-scoped invite may only carry roles an ORG account can hold.
    const isOrgInvite = dto.roleKeys.every((k) => k.startsWith("org."));
    if (isOrgInvite) {
      const platformOnly = dto.roleKeys.filter(
        (k) => !this.catalog.getRole(k)?.orgAllowed,
      );
      if (platformOnly.length > 0) {
        throw new BadRequestException(
          `Not available to organization users: ${platformOnly.join(", ")}`,
        );
      }
    }

    // The legacy tier is still written so a pending invitation remains readable
    // by anything that has not moved to roleKeys yet.
    const legacyRole = isOrgInvite ? Role.CLIENT : Role.SUPER_ADMIN;

    // Check if email already registered
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });
    if (existingUser) {
      throw new BadRequestException("User with this email already exists");
    }

    // Check for pending invitation
    const existingInvitation = await this.prisma.userInvitation.findFirst({
      where: {
        email,
        status: InvitationStatus.PENDING,
      },
    });
    if (existingInvitation) {
      throw new BadRequestException(
        "Pending invitation already exists for this email",
      );
    }

    try {
      const invitation = await this.prisma.userInvitation.create({
        data: {
          email,
          role: legacyRole,
          roleKeys: dto.roleKeys,
          organizationId: dto.organizationId ?? null,
          invitedBy: invitedById,
          expiresAt: new Date(
            Date.now() + INVITATION_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
          ),
        },
      });

      // Create a Clerk invitation and generate the password-setup ticket link
      const passwordSetupUrl =
        await this.createClerkInvitationTicket(invitation);

      await this.sendInvitationEmail(invitation, passwordSetupUrl);

      // A platform-staff invite has no organization and is logged without one.
      await this.invitationLogger.logInvitationCreated(
        invitation.id,
        { response: toInvitationView(invitation), request: dto },
        invitation.organizationId,
      );
      this.log.info("create", "invitation created", {
        invitationId: invitation.id,
      });
      return toInvitationView(invitation);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new BadRequestException(
          "Pending invitation already exists for this email",
        );
      }
      this.log.error("create", "invitation creation failed", error);
      await this.invitationLogger.logInvitationCreationException(
        email,
        error,
        { request: dto },
        dto.organizationId,
      );
      throw error;
    }
  }

  async findAll(
    query: InvitationListQuery = {
      page: 1,
      limit: 20,
      sortBy: "createdAt",
      sortOrder: "desc",
    },
  ) {
    const { page, limit, search, status, statuses, sortBy, sortOrder } = query;
    const skip = (page - 1) * limit;

    // Combine the legacy single-status filter with the multi-select array.
    // Both client forms map to the same `IN (...)` query.
    const statusList = [...(status ? [status] : []), ...(statuses ?? [])];

    const where: Prisma.UserInvitationWhereInput = {
      ...(search
        ? { email: { contains: search, mode: "insensitive" as const } }
        : {}),
      ...(statusList.length > 0 ? { status: { in: statusList } } : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.userInvitation.findMany({
        where,
        orderBy: { [sortBy]: sortOrder },
        skip,
        take: limit,
      }),
      this.prisma.userInvitation.count({ where }),
    ]);

    return {
      data: data.map(toInvitationView),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findById(id: string) {
    const invitation = await this.prisma.userInvitation.findUnique({
      where: { id },
    });

    if (!invitation) {
      throw new NotFoundException("Invitation not found");
    }

    return toInvitationView(invitation);
  }

  async resend(id: string) {
    const invitation = await this.prisma.userInvitation.findUnique({
      where: { id },
    });

    if (!invitation) {
      throw new NotFoundException("Invitation not found");
    }

    if (invitation.status !== InvitationStatus.PENDING) {
      throw new BadRequestException("Can only resend pending invitations");
    }

    try {
      // A new token makes the link in the earlier email read as no longer
      // valid when the sign-up page checks it, matching its revoked Clerk ticket.
      const updated = await this.prisma.userInvitation.update({
        where: { id },
        data: {
          token: randomUUID(),
          expiresAt: new Date(
            Date.now() + INVITATION_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
          ),
        },
      });

      // Generate new password setup link
      const passwordSetupUrl = await this.createClerkInvitationTicket(updated);

      await this.sendInvitationEmail(updated, passwordSetupUrl);

      await this.invitationLogger.logInvitationResent(
        updated.id,
        { response: toInvitationView(updated) },
        updated.organizationId,
      );
      this.log.info("resend", "invitation resent", {
        invitationId: updated.id,
      });
      return toInvitationView(updated);
    } catch (error) {
      this.log.error("resend", "invitation resend failed", error, {
        invitationId: id,
      });
      await this.invitationLogger.logInvitationResentException(
        id,
        error,
        { invitationId: id },
        invitation.organizationId,
      );
      throw error;
    }
  }

  async reissue(reissueToken: string) {
    const invitation = await this.prisma.userInvitation.findUnique({
      where: { reissueToken },
    });

    if (!invitation) {
      throw new NotFoundException("Invalid reissue token");
    }

    if (invitation.status === InvitationStatus.ACCEPTED) {
      throw new BadRequestException("Invitation already accepted");
    }

    if (invitation.expiresAt > new Date()) {
      throw new BadRequestException("Invitation is still valid");
    }

    if (invitation.reissueCount >= MAX_REISSUE_COUNT) {
      throw new BadRequestException("Maximum reissue attempts reached");
    }

    const updated = await this.prisma.userInvitation.update({
      where: { id: invitation.id },
      data: {
        token: randomUUID(),
        status: InvitationStatus.PENDING,
        reissueCount: { increment: 1 },
        expiresAt: new Date(
          Date.now() + INVITATION_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
        ),
      },
    });

    // Generate new password setup link
    const passwordSetupUrl = await this.createClerkInvitationTicket(updated);

    await this.sendInvitationEmail(updated, passwordSetupUrl);

    await this.invitationLogger.logInvitationReissued(
      invitation.id,
      { response: toInvitationView(updated) },
      invitation.organizationId,
    );
    this.log.info("reissue", "invitation reissued", {
      invitationId: invitation.id,
      reissueCount: updated.reissueCount,
    });
    return { message: "Invitation reissued successfully" };
  }

  async validate(token: string) {
    const invitation = await this.prisma.userInvitation.findUnique({
      where: { token },
    });

    if (!invitation) {
      throw new NotFoundException("Invalid invitation token");
    }

    if (invitation.status === InvitationStatus.ACCEPTED) {
      throw new BadRequestException("Invitation has already been used");
    }

    if (
      invitation.status === InvitationStatus.EXPIRED ||
      invitation.expiresAt <= new Date()
    ) {
      throw new BadRequestException({
        message: "Invitation has expired",
        reissueToken: invitation.reissueToken,
      });
    }

    return {
      email: invitation.email,
      organizationId: invitation.organizationId,
      role: invitation.role,
      // The additive roles this invite actually provisions. `role` above is the
      // legacy single-value column, kept only so an invitation issued before
      // roleKeys existed still renders something on the signup page.
      roleKeys: invitation.roleKeys ?? [],
    };
  }

  /**
   * Lets the sign-up page refuse a dead link before the person types a
   * password. It answers only the link's state, never who it was for.
   * Cancelling deletes the row, so a cancelled link answers `not_found`.
   */
  async check(token: string): Promise<InvitationCheck> {
    const invitation = await this.prisma.userInvitation.findUnique({
      where: { token },
      select: { status: true, expiresAt: true },
    });

    if (!invitation) return { valid: false, reason: "not_found" };
    if (invitation.status === InvitationStatus.ACCEPTED) {
      return { valid: false, reason: "accepted" };
    }
    if (invitation.status === InvitationStatus.REVOKED) {
      return { valid: false, reason: "cancelled" };
    }
    if (
      invitation.status === InvitationStatus.EXPIRED ||
      invitation.expiresAt <= new Date()
    ) {
      return { valid: false, reason: "expired" };
    }
    return { valid: true };
  }

  async cancel(id: string) {
    const invitation = await this.prisma.userInvitation.findUnique({
      where: { id },
    });

    if (!invitation) {
      throw new NotFoundException("Invitation not found");
    }

    if (invitation.status === InvitationStatus.ACCEPTED) {
      throw new BadRequestException("Cannot cancel an accepted invitation");
    }

    // Revoke the Clerk invitation if one was issued — must succeed before
    // removing the invitation row so the ticket link can no longer be used.
    if (invitation.clerkInvitationId) {
      try {
        await this.clerkManagement.revokeInvitation(
          invitation.clerkInvitationId,
          invitation.organizationId,
        );
      } catch (error) {
        this.log.error(
          "cancel",
          `failed to revoke Clerk invitation ${invitation.clerkInvitationId}`,
          error,
          { invitationId: id },
        );
        throw new ServiceUnavailableException(
          "Failed to revoke Clerk invitation; invitation was not cancelled. Please retry.",
        );
      }
    }

    try {
      const deleted = await this.prisma.userInvitation.delete({
        where: { id },
      });
      await this.invitationLogger.logInvitationCancelled(
        id,
        { response: toInvitationView(deleted) },
        invitation.organizationId,
      );
      this.log.info("cancel", "invitation cancelled", { invitationId: id });
      return toInvitationView(deleted);
    } catch (error) {
      this.log.error("cancel", "invitation cancel failed", error, {
        invitationId: id,
      });
      await this.invitationLogger.logInvitationCancelledException(
        id,
        error,
        { invitationId: id },
        invitation.organizationId,
      );
      throw error;
    }
  }

  /**
   * Creates a Clerk invitation for the given invitation row and returns the
   * ticket URL the user clicks to set their password. Any previously-issued
   * Clerk invitation is revoked first (best-effort) so the email always carries
   * a fresh, valid ticket. Returns null on failure — the caller falls back to
   * the plain signup link.
   */
  /**
   * Where the email's short link leads: Clerk's sign-up link while the
   * invitation is live, otherwise the sign-up page, which says why it is not.
   */
  async open(token: string): Promise<string> {
    const dashboardUrl = this.configService.get<string>(
      "DASHBOARD_URL",
      "http://localhost:3000",
    );
    const signUpPage = `${dashboardUrl}/sign-up?invitation=${encodeURIComponent(token)}`;

    const state = await this.check(token);
    if (!state.valid) return signUpPage;

    const invitation = await this.prisma.userInvitation.findUnique({
      where: { token },
      select: { clerkTicketUrl: true },
    });
    if (!invitation?.clerkTicketUrl) return signUpPage;
    try {
      return this.crypto.decrypt(invitation.clerkTicketUrl);
    } catch (error) {
      this.log.error("open", "could not decrypt the Clerk link", error);
      return signUpPage;
    }
  }

  private async createClerkInvitationTicket(invitation: {
    id: string;
    email: string;
    token: string;
    clerkInvitationId: string | null;
    organizationId: string | null;
  }): Promise<string | null> {
    try {
      const dashboardUrl = this.configService.get<string>(
        "DASHBOARD_URL",
        "http://localhost:3000",
      );

      // Revoke a stale invitation (resend/reissue) before issuing a new one.
      if (invitation.clerkInvitationId) {
        try {
          await this.clerkManagement.revokeInvitation(
            invitation.clerkInvitationId,
            invitation.organizationId,
          );
        } catch (error) {
          this.log.warn(
            "createClerkInvitationTicket",
            `failed to revoke stale Clerk invitation ${invitation.clerkInvitationId}`,
            { err: error instanceof Error ? error.message : "Unknown error" },
          );
        }
      }

      const created = await this.clerkManagement.createInvitation({
        email: invitation.email,
        // Clerk appends `__clerk_ticket` to this URL. Our token rides along so
        // the page can call GET /invitations/check/:token before the password.
        redirectUrl: `${dashboardUrl}/sign-up?invitation=${encodeURIComponent(invitation.token)}`,
        expiresInDays: INVITATION_EXPIRY_DAYS,
        organizationId: invitation.organizationId,
      });

      await this.prisma.userInvitation.update({
        where: { id: invitation.id },
        data: {
          clerkInvitationId: created.id,
          clerkTicketUrl: created.url ? this.crypto.encrypt(created.url) : null,
        },
      });

      // The email carries our short link, which `open` forwards to Clerk's.
      return created.url
        ? `${dashboardUrl}/invite/${encodeURIComponent(invitation.token)}`
        : null;
    } catch (error) {
      this.log.error(
        "createClerkInvitationTicket",
        `failed to create Clerk invitation for invitation ${invitation.id}`,
        error,
      );
      return null;
    }
  }

  /**
   * Send the invite using the DB-backed TEAM_INVITATION template, so the copy
   * can be changed from Utilities → Email without a deploy. Rendering (and the
   * escaping of every substituted value) lives in EmailTemplateService.
   */
  private async sendInvitationEmail(
    invitation: {
      email: string;
      token: string;
      reissueToken: string;
      organizationId?: string | null;
    },
    passwordSetupUrl: string | null,
  ) {
    const dashboardUrl = this.configService.get<string>(
      "DASHBOARD_URL",
      "http://localhost:3000",
    );

    // Use password setup URL if available, fallback to signup URL
    const actionUrl =
      passwordSetupUrl ?? `${dashboardUrl}/signup?token=${invitation.token}`;
    const actionLabel = passwordSetupUrl
      ? "Set Your Password"
      : "Create Your Account";

    // Platform-level invites have no organization; the template reads naturally
    // with the product name in that slot.
    let orgName = "Klivo";
    if (invitation.organizationId) {
      const org = await this.prisma.organization.findUnique({
        where: { id: invitation.organizationId },
        select: { name: true },
      });
      if (org?.name) orgName = org.name;
    }

    try {
      const { subject, html, text } = await this.emailTemplates.render(
        "TEAM_INVITATION",
        {
          orgName,
          actionUrl,
          actionLabel,
          expiresIn: `${INVITATION_EXPIRY_DAYS} days`,
        },
      );

      await this.emailService.send({
        to: invitation.email,
        subject,
        html,
        text,
        tags: { type: "TEAM_INVITATION" },
        organizationId: invitation.organizationId,
      });
    } catch (error) {
      // Matches EmailService's own contract: a mail problem must not roll back
      // an invitation that is already created in the DB (and in Clerk).
      this.log.error(
        "sendInvitationEmail",
        "failed to render or send the invitation email",
        error,
      );
    }
  }
}
