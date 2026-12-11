# ADR-0026: A short invitation link that forwards to Clerk

- **Status:** Accepted
- **Date:** 2026-12-11
- **Deciders:** Dhruv (asked for a short link in the invitation email, 2026-12-11). The storage and forwarding design below is the implementation choice made for that request.

## Context

The invitation email carries Clerk's sign-up link. That link holds a signed ticket, so it is about 600 characters long. The email prints it under the button as the "copy this link" fallback, where it fills eight lines.

The fallback is needed. Some mail programs, mostly locked-down Outlook in banks and large companies, hide or break the button, and the raw link is the only way in. Our customers include banks.

We cannot shorten Clerk's link, and until now we did not keep it: it existed only inside the email.

## The four questions

- **Blast radius:** the forwarding route sits in front of every new sign-up. If it fails, nobody can accept an invitation. Existing users are not affected.
- **One-way or two-way door:** two-way. The email can carry Clerk's link directly again by changing one return value. The new column can stay unused.
- **Couples us to:** nothing new. We already depend on Clerk invitations and on `CryptoService`.
- **Cost of waiting:** only how the email looks.

## Decision

The email carries a short link of ours: `<dashboard>/invite/<token>`, where `<token>` is the invitation's existing token.

| Step                                              | What happens                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Invitation created, resent or reissued            | Clerk's link is saved on the invitation in `clerkTicketUrl`, encrypted with `CryptoService`. |
| Person opens `/invite/<token>`                    | The dashboard redirects to `GET /invitations/open/:token` on the API.                        |
| Invitation is live                                | The API redirects to Clerk's link. Sign-up continues as before.                              |
| Invitation is cancelled, expired, used or unknown | The API redirects to `/sign-up?invitation=<token>`, which says the link is no longer valid.  |

Rules that follow:

- `clerkTicketUrl` is a bearer secret. It is stored encrypted, it never appears in an API response or an audit row, and it is cleared when the invitation is accepted. Cancelling deletes the row.
- The route is public and rate limited. Its token is masked in access logs like the other invitation routes.
- Emails sent before this change hold Clerk's link directly and keep working.
- If Clerk does not return a link, the email falls back to the old sign-up address, as before.

## Options rejected

### Leave the long link in the email

**Good:** no code, no stored secret, nothing new that can fail in front of sign-up.

**Rejected because:** the email looks broken to the person receiving it, and that email is the first thing a new customer sees from us.

### Remove the raw link and keep only the button

**Good:** a clean email with a one-line template change.

**Rejected because:** it removes the only way in for people whose mail program hides the button, and bank staff are the likely case.

### A third-party link shortener

**Good:** no code on our side.

**Rejected because:** the shortener would hold every sign-up ticket, short codes can be guessed, and spam filters distrust shortened links.

### Keep no copy: ask Clerk for the link at click time

**Good:** no secret stored on our side.

**Rejected because:** Clerk returns the link only when the invitation is created. Getting a new one means revoking and recreating the invitation on every click, which mail scanners would trigger.
