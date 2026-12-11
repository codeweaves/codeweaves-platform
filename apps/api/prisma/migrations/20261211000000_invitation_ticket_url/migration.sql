-- The Clerk sign-up link of a pending invitation, encrypted (ADR-0026). The
-- invitation email carries a short link of ours that forwards to it.
ALTER TABLE "user_invitations" ADD COLUMN "clerkTicketUrl" TEXT;
