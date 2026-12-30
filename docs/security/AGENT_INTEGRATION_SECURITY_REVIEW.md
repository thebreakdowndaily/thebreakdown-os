---
title: Agent Integration Security Review (Phase 1 Spec)
date: 2026-12-30
status: SPECIFICATION — NO SECURITY CONTROLS WEAKENED
---

# Agent Integration Security Review

## 1. Non-Negotiable Governance Invariants
All existing protections remain locked and unchanged:
- **Editorial Constitution v1.1** (`docs/editorial/editorial-constitution.md`).
- **Human EIC Publication Authority:** Ed25519 signature verification via `services/newsroom/release-broker.ts`; atomic fenced publication & retraction (`supabase/migrations/035`–`054`).
- **Universal Forbidden Operations (On `feature/ce-live-001-acceptance` — not yet on `main`):** On that separate working tree, the 23 registered agents are blocked by `NewsroomPermissionGuard` from `direct_db_write`, `claim_self_approval`, `human_verification_creation`, `audit_record_forgery`, `source_snapshot_mutation`, `direct_story_publish`, `bypass_gate_evaluation`, `unbounded_network_crawl`, `secret_access`, `arbitrary_http_fetch`, and `mint_eic_authorization`. *(These registry files are excluded from PR #221 and require a separately verified integration PR before being active on `main`.)*
- **Supabase RLS:** Remains authoritative; service-role key restricted to isolated server boundaries.

## 2. Threat Model & Mitigations

| Threat | Affected Surface | Current Defense | Required Hardening |
| :--- | :--- | :--- | :--- |
| **Client-tampered AI context** | `app/api/ai/copilot/route.ts` | Rate limit + 4,000 char prompt cap | **HIGH:** Stop accepting raw `context` from client body; load `PublicStoryContext` server-side by `slug`/`id` only. |
| **Prompt injection via article/source text** | Reader AI ("Ask The Breakdown") & Research/Evidence agents | `SK-21` `inspectAndRedactUntrustedText` | Delimit all retrieved text as untrusted data; forbid tool/authority actions inside reader AI; enforce strict citation-ID allowlist & refusal when unsupported. |
| **Confidential newsroom data leakage** | Public APIs, Story AI, `/api/v2/newsroom/*` | `guardIntelModule('newsroom')` on newsroom routes | Enforce strict `PublicStoryContext` allowlist so escalations, right-of-reply drafts, and internal audit notes cannot serialize publicly. |
| **SSRF / arbitrary external fetch** | `SourceAcquisitionAgent`, `ResearchAgent` | `isSafeExternalUrl` (`services/radar/collectors/security.ts`) | Retain fail-closed blocking of link-local, loopback, private IPs, and DNS rebinding. |
| **CSP weakening / XSS** | `next.config.js` | Security headers (`X-Frame-Options: DENY`, `nosniff`, `frame-ancestors 'none'`) | Plan migration away from `'unsafe-inline' 'unsafe-eval'` in `script-src` to nonce-based CSP; validate GA4 `connect-src` / `img-src` in staging. |
| **Mock result masquerading as live evidence** | `NewsroomSupervisor`, `AgentResultEnvelope` | Explicit `isMockResult` flag + `ProviderResolver` fail-closed mode | Never allow `isMockResult: true` outputs to satisfy publication gates. |
| **Skill-ID drift causing wrong capability audits** | `agents/registry.ts` vs `skills/registry.ts` *(not yet on `main`)* | Fixed in separate working tree (`feature/ce-live-001-acceptance`); **NOT integrated in PR #221** | Port registry + add CI assertion verifying every `requiredSkills` ID exists in `NewsroomSkillRegistry` in a separate PR. |
| **Unauthorized agent replay / budget exhaustion** | `NewsroomSupervisor`, `newsroom.workflow_jobs` | Deterministic idempotency keys + pre-flight budget check | Keep per-run & per-agent budget ceilings enforced before execution. |

## 3. Verification Checklist Before Enabling Reader Story AI
1. Adversarial prompt-injection test suite (system-prompt extraction, fake citation injection, privilege escalation).
2. Negative authorization test proving `PublicStoryContext` contains zero internal newsroom fields.
3. Grounding test proving questions outside published sources return an explicit unsupported-evidence refusal.
4. Rate-limit & payload-size boundary tests on `/api/ai/copilot`.
