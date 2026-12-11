# Architecture Decision Records

An ADR records a decision we made, why we made it, and what we gave up. It is a note to whoever has to change this later, including us in six months.

An ADR is not a proposal and not documentation of how the code works. It answers one question: **why is it like this?**

## Index

| #                                                               | Title                                             | Status                                     | Date       |
| --------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------ | ---------- |
| [0001](0001-environments-and-deploy-pipeline.md)                | Environments and deploy pipeline                  | Accepted                                   | 2026-09-16 |
| [0002](0002-production-hosting-and-region.md)                   | Production hosting and region                     | Accepted (storage superseded by 0023)      | 2026-09-16 |
| [0003](0003-widget-shadow-dom-open-mode.md)                     | Widget Shadow DOM open mode                       | Accepted                                   | 2026-09-24 |
| [0004](0004-web-visitor-identity-and-consent-records.md)        | Web visitor identity and consent records          | Accepted                                   | 2026-09-25 |
| [0005](0005-pii-masked-logs-no-app-level-chat-encryption.md)    | PII-masked logs, no app-level chat encryption     | Accepted                                   | 2026-09-25 |
| [0006](0006-agent-verification-skill.md)                        | Agent verification skill                          | Accepted                                   | 2026-09-26 |
| [0007](0007-tenant-key-on-message-rows.md)                      | Tenant key on message rows                        | Accepted                                   | 2026-09-28 |
| [0008](0008-clerk-session-token-for-the-api.md)                 | Clerk session token for the API                   | Accepted                                   | 2026-09-29 |
| [0010](0010-integration-addon-owns-allowed-domains.md)          | Integration add-on owns allowed domains           | Accepted                                   | 2026-10-09 |
| [0011](0011-llm-provider-set.md)                                | LLM providers are OpenAI, Gemini and Sarvam       | Accepted                                   | 2026-10-10 |
| [0012](0012-usage-ledger-and-price-list.md)                     | Usage ledger and price list                       | Accepted                                   | 2026-10-10 |
| [0013](0013-external-monitoring-and-alerting.md)                | External monitoring and alerting                  | Accepted                                   | 2026-10-10 |
| [0014](0014-retire-n8n-chat-routing.md)                         | Retire n8n chat routing                           | Accepted                                   | 2026-10-11 |
| [0015](0015-zod-4-with-zod-3-patch-semantics.md)                | Zod 4, with Zod 3 PATCH semantics kept            | Accepted                                   | 2026-10-26 |
| [0016](0016-theme-patch-field-by-field.md)                      | Theme writes: field-by-field PATCH, one at a time | Accepted                                   | 2026-10-26 |
| [0017](0017-staging-environment-for-client-security-testing.md) | Staging environment for client security testing   | Accepted                                   | 2026-11-03 |
| [0018](0018-ai-guardrails-local-heuristics-and-canary.md)       | AI guardrails: local heuristics and a canary      | Proposed                                   | 2026-11-04 |
| [0019](0019-full-ai-model-calls-in-event-logs.md)               | Full AI model calls in event_logs                 | Accepted                                   | 2026-11-04 |
| [0020](0020-lead-page-url.md)                                   | Lead page URL                                     | Accepted                                   | 2026-11-11 |
| [0021](0021-email-layout-in-code-body-in-db.md)                 | Email layout in code, email body in the database  | Accepted                                   | 2026-11-14 |
| [0022](0022-organization-conversation-limit.md)                 | Organization conversation limit, alert only       | Accepted                                   | 2026-11-14 |
| [0023](0023-s3-api-object-storage.md)                           | File storage over the S3 API, Cloudflare R2 first | Accepted (local bucket superseded by 0024) | 2026-11-20 |
| [0024](0024-local-storage-bucket-separate-from-develop.md)      | Local file storage uses its own bucket            | Accepted                                   | 2026-11-24 |
| [0025](0025-name-type-for-lead-fields.md)                       | A Name type for lead fields                       | Accepted                                   | 2026-11-27 |
| [0026](0026-short-invitation-link.md)                           | A short invitation link that forwards to Clerk    | Accepted                                   | 2026-12-11 |

## When to write one

Write an ADR when the decision is **hard to reverse** OR **spans more than one part of the system**:

- schema or data-model shape
- public API or wire contracts
- adopting, rejecting or dropping a third-party dependency
- auth, tenancy or permission model
- anything with a licence or compliance consequence
- every build-vs-adopt call
- hosting, environments, deploy pipeline

Do **not** write one for reversible local choices: file layout, naming inside a module, which helper to use. Decide those and move on.

## The four questions

Answer these before deciding. They are in the template.

1. **Blast radius.** If this is wrong, what breaks, and who notices? One module, or every tenant?
2. **One-way or two-way door?** Can we undo this next week, or are we married to it? Two-way doors should be decided fast and cheaply.
3. **What does it couple us to?** A vendor, a licence, a data shape, a region, a protocol. Name it.
4. **What does waiting cost?** Sometimes the answer is "nothing", and then we should wait.

When genuinely uncertain, pick the option that is **cheapest to undo**.

## Rules

- Copy `TEMPLATE.md`, number it next in sequence, fill it in.
- **Record the options we rejected and what was genuinely good about them.** An ADR that makes the alternatives look stupid is a justification, not a record. If an option had no upside, it was never a real option.
- **ADRs are immutable.** Changed our mind? Write a new ADR that supersedes the old one, and mark the old one `Superseded by ADR-XXXX`. Never rewrite or delete the original.
- Update the index table above whenever an ADR is added or superseded.
- `Proposed` means the decision is written but not agreed. `Accepted` means we are doing it.

## History

This directory was created on 2026-09-16. Earlier versions of CLAUDE.md referred to ADR-0003 through ADR-0007 for the integrations architecture, but those files do not exist in any branch or commit. They were either never written or lost. Numbering restarts at 0001. If the integrations decisions need recording, write them fresh from the code that exists.
