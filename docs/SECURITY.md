# Application security

This document covers how the backend authenticates, authorizes, isolates tenants, limits abuse and protects data. AWS-level controls (IAM, KMS, WAF, network, GuardDuty, CloudTrail, SCPs) are in [../infra/docs/SECURITY.md](../infra/docs/SECURITY.md).

Verified against the code on **2026-12-19** at `cfaa1ffe`. Production values come from the production tfvars ("TF-defined") and have **not** been checked against the running service. Labels follow [README.md](README.md#verification-labels). The history of earlier security audits is in the git-ignored archive (`docs/archive/security/`). Those findings are **not** current facts unless they are repeated here.

## 1. Staff authentication [VERIFIED]

### 1.1 Credentials and cookies
- **Passwords** are hashed with `bcrypt` (`src/modules/auth/auth.service.ts`).
- **Login lockout:** after `AUTH_LOGIN_MAX_FAILED_ATTEMPTS` failures (default 5), login is locked for `AUTH_LOGIN_LOCKOUT_TTL_SECONDS` (default 900).
- **Sessions are cookie-based** (`src/modules/auth/cookie.service.ts`):

| Cookie | HttpOnly | Contents |
|---|---|---|
| `access_token` | yes | JWT HS256, `JWT_ACCESS_TTL` default `15m` |
| `refresh_token` | yes | Opaque token; its path is limited to `/api/v1/auth` |
| `csrf_token` | no | Readable by the frontend so it can echo the token |

  `Secure` and `SameSite` are set from configuration.
- **JWT strategy** (`strategies/jwt.strategy.ts`): the token is read from the cookie. A `Bearer` header is accepted **only outside production**. It uses `algorithms: ['HS256']` and `ignoreExpiration: false`.
- **Signing secrets** `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` are held in Secrets Manager.

### 1.2 Refresh tokens
Refresh tokens rotate on every use (`JWT_REFRESH_TTL` default `7d`).
- **Families:** each login starts a token family (`refresh_tokens.family_id`).
- **Replay:** replaying a rotated token revokes **that family only** (`handleRefreshReuse`, `revokeFamily`).
- **Concurrent rotation:** a client that loses a race for the same token gets a bare 401 with no revocation. This case is metered.
- **Retries:** `AUTH_REFRESH_MAX_RETRIES` (default 3) bounds the grace path.
- The design history is in [AUTH_CONCURRENCY_GC_AUDIT.md](AUTH_CONCURRENCY_GC_AUDIT.md).

### 1.3 CSRF
`CsrfGuard` is a double-submit-cookie check. It applies only to state-changing requests **that carry the `access_token` cookie**: the `X-CSRF-Token` header must equal the `csrf_token` cookie. Tokens are bound to the session. `CSRF_ALLOW_LEGACY_TOKEN=true` is refused in production, and tfvars pin it to `"false"`.

### 1.4 Forced password change
`PasswordChangeGuard` blocks every route except the ones marked `@AllowPasswordChangePending` until the user sets a new password.

### 1.5 MFA (TOTP) [PARTIALLY VERIFIED: built, not enforced in production]
- **Implementation:** `src/modules/auth/mfa/` (`totp.ts`, `mfa.service.ts`, `mfa-policy.ts`).
- **Policy tiers:**
  - **privileged**: super admin, platform staff, clinic owner, manager and branch manager. Enforced from `MFA_ENFORCE_FROM`.
  - **clinical**: doctors, nurses, and anyone holding clinical-records access. Enforced from `MFA_ENFORCE_CLINICAL_FROM`.
  - **none**: everyone else. Patients may still enroll.
- **Step-up:** `MfaStepUpGuard` asks for a fresh code on money-moving platform actions when `MFA_STEP_UP_ENABLED=true`.
- **Production state:** `MFA_ENFORCE_FROM`, `MFA_ENFORCE_CLINICAL_FROM` and `MFA_STEP_UP_ENABLED` are **commented out** in the production tfvars, so enrollment is optional and step-up is off. The rollout procedure is `infra/runbooks/mfa-rollout.md`.

## 2. Other principals [VERIFIED]

| Principal | How it authenticates | Code |
|---|---|---|
| ZiyaraBooking patient | Phone OTP over SMS, then a patient session with its own cookies and secrets, checked through the `PATIENT_ACCESS_GUARD` token. `PATIENT_OTP_ENABLED` defaults to `false` and is not set in the production tfvars. | `modules/patient-auth` |
| Guest (anonymous AI chat) | Short-lived guest token, signed with the access secret | `modules/guest-chat` |
| Partner system | API key `zk_…` (hashed at rest). Checked for active, expiry, tenant status, scopes (`IntegrationScopeGuard`) and a per-key token bucket | `modules/platform` (`ApiKeyAuthGuard`) |
| Provider webhook | The provider's signature over the raw body | [API_AND_INTEGRATIONS.md §2](API_AND_INTEGRATIONS.md#2-inbound-webhooks-verified) |
| AI-initiated write | The per-tenant, least-privilege `ai-bot` role | `modules/ai-bot-actor` |
| Metrics scraper | `METRICS_TOKEN` | `MetricsAuthGuard` |

## 3. Authorization [VERIFIED]

`src/rbac/rbac.constants.ts` is the single contract. Permissions are written `<domain>.<action>`, and an unknown slug is a compile error.

**Roles.** There are 11 roles:
- platform: `super_admin`, `platform_support`, `platform_sales`;
- clinic: `owner`, `manager`, `branch_manager`, `receptionist`, `doctor`, `nurse`;
- `customer`;
- `ai-bot`.

**Permissions.** There are 192. Clinics can create custom roles from delegable permissions. `RESERVED_PERMISSION_SLUGS` (roles, users, tenants and feature-flag management, and platform NPHIES diagnostics) can never be granted by a clinic.

**How routes use them.**
- Tenant routes use `@RequirePermissions` / `@RequireAnyPermission` with `PermissionsGuard`.
- Platform routes use `@Roles` with `RolesGuard`.
- Sockets check permissions inside the gateway, because REST guards do not run there.

**Scoping below the tenant:**
- Branch scope: `src/core/branch-scope`.
- Staff scope: `src/core/staff-scope`.
- Attribute-based permissions such as `appointments.read_own`.
- The nurse permission `appointments.status.update` admits queue and status actions only.

**Commercial gates** are separate from permissions:
- `SubscriptionAccessGuard` handles billing lock.
- `FeatureGuard` checks plan entitlements: `@RequireFeature`, `@NoEntitlementRequired`.
- `MaintenanceGuard` handles platform maintenance and suspended tenants.
- **Privacy requests are exempt from billing lock.** A clinic locked for billing keeps no operational access, but data-subject requests stay possible: see [PRIVACY-REQUESTS-LOCK-POLICY.md](PRIVACY-REQUESTS-LOCK-POLICY.md).

**Pinned by tests:**
- `test/security/*`: the route manifest, route authorization and the public-routes allow-list (`public-routes.allowlist.json`);
- the role e2e suites `test/{doctor,nurse}-role.e2e-spec.ts` and `test/staff-role-scoping.e2e-spec.ts`;
- `src/rbac/*.spec.ts`.

## 4. Tenant isolation

- **[VERIFIED]** The tenant always comes from the authenticated principal (`TenantContextService` on AsyncLocalStorage), never from the request body or URL.
- **[VERIFIED]** Every raw SQL template on a tenant-owned table must carry a tenant predicate (`src/tenant-predicate-invariant.spec.ts`). Reviewed exceptions are recorded in `src/tenant-predicate.baseline.json`.
- **[VERIFIED]** Composite tenant foreign keys stop cross-tenant parent links.
- **[VERIFIED]** Worker jobs carry their tenant and are re-authorized (`src/queue/worker-authorization.service.ts`, `job-payload-validator.ts`).
- **[NOT IMPLEMENTED]** PostgreSQL row-level security. `DB_RLS_CONTEXT` only sets session variables, and no policies exist. A bug in a query is therefore not caught by the database.

## 5. Abuse and rate limiting [VERIFIED]

Rate limits are layered:
- **Global throttler.** 300 requests per 60 s per client (`app.module.ts`), stored in Redis, with a failsafe fallback when Redis is unavailable (`FailsafeThrottlerStorage`, `AUTH_ABUSE_FALLBACK_WIDTH`).
- **Per-route limits** on auth, public, marketplace and upload endpoints (`MarketplaceThrottlerGuard`, `UploadRateLimitGuard`).
- **Endpoint ceilings**, e.g. `AUTH_REGISTER_OWNER_ENDPOINT_CEILING=60` in production.
- **Per-tenant token buckets** in Redis Lua (`tenant-rate-limiter.service.ts`) for campaigns, API keys and the geocoder.
- **WebSocket turn limits** for staff and guests (`AI_WS_RATE_LIMIT_*`).
- **AWS WAF** rate rules in front of the ALB, in block mode in production. See [../infra/docs/SECURITY.md](../infra/docs/SECURITY.md).
- **Client IP** is trusted only from the edge that presents `EDGE_PROXY_TOKEN` (`src/config/trust-proxy.ts`), so a spoofed `X-Forwarded-For` cannot buy a fresh rate-limit bucket.

History and the reasons behind each limit: [RATE-LIMITING-DOS-AUDIT.md](RATE-LIMITING-DOS-AUDIT.md).

## 6. HTTP hardening [VERIFIED]

- **Headers.** `src/config/security-headers.ts` sets a strict API `Content-Security-Policy`, `X-Content-Type-Options: nosniff` and `Strict-Transport-Security`, and disables `x-powered-by`. It does not use helmet.
- **CORS** is an allow-list from `FRONTEND_ORIGIN` (`src/config/cors-origins.ts`), shared with Socket.IO.
- **Request bodies.** Brotli-encoded bodies are rejected. Validation whitelists DTO fields (`whitelist`, `forbidNonWhitelisted`). Server timeouts come from `src/config/http-timeouts.ts`.
- **API docs** are disabled in production (`ENABLE_API_DOCS=false`, `ENABLE_INTEGRATION_DOCS=false`).

## 7. Data protection

**Field encryption** [VERIFIED in code; TF-defined on]:
- National-id fields are stored as `enc:v2:` envelopes. These are `customers.national_id`, `patients.national_id`, `patient_dependents.national_id`, `staff_profiles.national_id`, and the NPHIES coverage member id.
- The KMS key wraps per-purpose AES-256 data keys, which are stored wrapped in `data_encryption_keys` (`src/common/crypto/field-encryption.service.ts`).
- Exact-match lookups use an HMAC blind index (`*_bidx`, key `FIELD_BLIND_INDEX_KEY`).
- Production sets `FIELD_ENCRYPTION_MODE=on`. Backfills are `src/field-encryption-run.ts`.

**Integration credentials** (provider tokens, WhatsApp PIN, NPHIES material) are encrypted with `CREDENTIALS_ENCRYPTION_KEY`, with `_PREVIOUS` used during rotation. They are re-encrypted by `src/credentials-reencrypt.ts`.

**Uploads** [VERIFIED]:
- Uploads go to private S3 and are read through short-lived presigned GET URLs (`modules/storage/storage.service.ts`).
- A malware scan gates use of a file (`MALWARE_SCAN_MODE=require-clean` in production; the Terraform side is `modules/s3-uploads/malware-scan.tf`).
- The `/uploads` routes fail closed without `S3_BUCKET`.

**Log privacy** [VERIFIED] (`src/common/logging/structured-logger.ts`):
- Free text is scrubbed by value shape.
- Structured fields pass an allow-list (`sanitizeLogFields`), so credential and PII keys are redacted.
- Request, tenant and user ids come only from the authenticated context.
- The client IP in access logs is truncated unless `LOG_ACCESS_CLIENT_IP` says otherwise.
- Job payloads are PII-redacted (`src/queue/job-pii-redaction.ts`).
- AI prompts are minimised before they reach the provider (`AI_MINIMIZER_ENABLED=true`).

**Data subjects:**
- Export and erasure: `/privacy/requests` (`modules/data-governance`).
- Retention sweeps: [DATABASE.md §7](DATABASE.md#7-data-lifecycle).
- The data classification, sub-processor list and retention policy are generated from code into `infra/docs/{DATA-CLASSIFICATION,SUBPROCESSORS,RETENTION-POLICY}.md` and checked by `compliance-docs.spec.ts`.

**Datastore credentials.** How the production database and Redis credentials are created and rotated: [SECURITY_DATASTORE_PRODUCTION.md](SECURITY_DATASTORE_PRODUCTION.md).

## 8. Supply chain and CI checks [VERIFIED as defined]

- `backend-ci` runs gitleaks (`.gitleaks.toml`). `security-scan` runs dependency and image scanning.
- `deploy-aws` scans the image before rollout (Trivy; exceptions in `.trivyignore.yaml`).
- `backend-ci` runs the invariant specs: tenant predicate, layering, webhook verification, money conversion, row-lock scope.
- Details are in [../infra/docs/DEPLOYMENT.md](../infra/docs/DEPLOYMENT.md). Whether these workflows currently pass is a CI fact, not a documentation fact.

## 9. Known security gaps (current)

| Gap | State |
|---|---|
| Row-level security | [NOT IMPLEMENTED]; isolation is enforced by the application only |
| MFA enforcement and step-up | Built, **off** in production tfvars |
| Runtime database role without DDL rights | Built, **off** (`db_runtime_role_enabled=false`); see [DATABASE.md §1](DATABASE.md#1-engine-and-access-verified) |
| Tap onboarding callback | Unsigned by Tap's design; treated as an advisory claim only |
| External penetration test | Scope drafted, not approved (`infra/docs/archive/PENTEST-SCOPE-2026-11.md`) |
| Bearer tokens outside production | Accepted on purpose for Swagger and tests; production refuses them |
