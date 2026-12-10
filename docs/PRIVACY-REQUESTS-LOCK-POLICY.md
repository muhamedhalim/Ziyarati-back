# Privacy requests while a clinic is locked (SUB-06 policy)

Decision recorded by `PrivacyLockPolicyGuard`
(`src/modules/data-governance/privacy-lock-policy.guard.ts`), proven by
`test/privacy-lock-policy.e2e-spec.ts`.

## The rule

A clinic that is **locked for billing** (trial ended, subscription lapsed, never subscribed)
keeps **no operational access**: patient lists, charts, appointments, the dashboard, files,
activity log — everything answers `403 NO_ACTIVE_SUBSCRIPTION`.

There is exactly one deliberate exception: the data-subject routes under
`/privacy/requests` (log, list, read, export, erase, restrict, close a request), because a
patient's right to see, correct, restrict or erase their data is a legal duty that does not
lapse with a subscription. The exception is as narrow as it can be made:

| Dimension | Policy |
|---|---|
| Who | **Only the clinic OWNER** while locked. While the clinic has access, owner **and** manager as before. A manager is refused (`NO_ACTIVE_SUBSCRIPTION`) until access is restored. Receptionists, doctors and every other role stay out in all states. |
| Which routes | Only `privacy/requests*`. Nothing else opens: every other route stays locked for the same owner (tested). |
| Which lock | Billing locks only. A clinic that is not in good standing (pending, rejected, suspended, deactivated) is refused exactly as on every other route (`403 FORBIDDEN`, not “choose a plan”). |
| What they return | The request register, and — when a request is fulfilled — **that one patient's own data**, tenant-checked and audited. Never clinic-wide operational data, and never another clinic's. |
| Permissions | Unchanged: `crm.customers.read` / `crm.customers.manage` on top of the role. |

## How it is enforced

`PrivacyLockPolicyGuard` runs after `RolesGuard`, `PermissionsGuard` and `ActiveTenantGuard`.
It asks `AccessControlService.resolve(tenantId, null)` — the same tenant-wide question the
request guards ask — and enforces the answer: access ⇒ allow; tenant block ⇒ refuse; billing
lock ⇒ allow only the owner. It restates no billing rule.

## Why not close it entirely / leave it fully open

- Closing it would make the clinic unable to honour a statutory request exactly when it is
  most likely to be pressed for one (it has stopped paying).
- Leaving it open to managers would turn a billing lock into a data-export route for any
  manager account. The owner is the accountable person for both the subscription and the
  patient data, so the owner is the one who keeps the legal route.

## Operating notes

- To let a manager act during a lock, restore access (subscribe, extend the trial, or grant
  free access from the console), or have the owner perform the request.
- The decision is cached ~5 s per clinic (`ACCESS_DECISION_CACHE_TTL_MS`).
- The exemption is listed with its reason in
  `controller-entitlement-coverage.spec.ts` (`OPEN_WHEN_LOCKED`) so it cannot widen unnoticed.
