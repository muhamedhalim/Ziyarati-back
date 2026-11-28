# ADR: Static outbound egress from a KSA-located address for NPHIES traffic

- **Status**: Accepted (design decision only, see below)
- **Decision**: Controlled static outbound egress for NPHIES traffic, through the pluggable
  `NPHIES_EGRESS_PROXY_URL` seam (HTTP CONNECT, TLS end to end, still mTLS). No option A, B or C is
  chosen here.
- **Decision date**: 2026-11-28 (owner decision OD-10, recorded by task T014)
- **Decider**: Owner. Provisioning belongs to the cloud/network owner (DEP-C-01)
- **Feature**: `specs/020-nphies-readiness-gap-assessment` (task T013; research R-16)
- **Scope of this document**: documentation only. The approval covers the architectural design.
  The IP, the provider, deployment, allow-list registration and any infrastructure change stay
  **gated** by OQ-LEG-01, OQ-NET-03 and a separate infrastructure approval. **No infrastructure, AWS, DNS, firewall,
  secret or production change is made or implied by this ADR.**

## Context

- NPHIES onboarding sources require the vendor's outbound traffic to come from a **static public IP
  "located in KSA"**, which NPHIES whitelists (Vendor Certification Program; Readiness and Activation
  Guide step 3.1). What "located in KSA" means (hosting location, or only the registered address) is
  **not confirmed**: external question **OQ-NET-03**.
- Today, production egress for third-party calls leaves through the NAT gateway Elastic IPs in
  `eu-central-1` (`infra/terraform/modules/network/main.tf`, `aws_eip.nat`). Those addresses are not
  in KSA.
- Whether NPHIES PHI may be processed or hosted outside KSA is a **legal** question (**OQ-LEG-01**,
  retention **OQ-LEG-02**). No implementer conclusion is recorded. During OBA only synthetic data is
  allowed, so OBA is unaffected by the residency question.
- The NPHIES module is built with a pluggable transport seam: an optional HTTP CONNECT proxy
  (`NPHIES_EGRESS_PROXY_URL`) with TLS kept end to end (mTLS is never terminated at the proxy). Any
  option below can be adopted later by configuration, without changing application code.
- The constitution forbids a new infrastructure provider or any infrastructure change without
  explicit owner approval (Principles LXXXVI and C).

## Decision drivers

1. A static address that NPHIES can whitelist, in the location NPHIES requires (OQ-NET-03).
2. No plaintext exposure of NPHIES traffic at any intermediary.
3. The answer to the PHI residency question (OQ-LEG-01) must not be pre-empted.
4. No change to production infrastructure without recorded owner approval.
5. A per-clinic burden should be avoided where possible.
6. The design must stay swappable by configuration.

## Options

None is chosen in this document.

| Option | Residency implication | Notes |
|---|---|---|
| A. A KSA-located forward proxy with a static IP | NPHIES traffic is relayed in KSA, but the application and its data stay where they are. Whether this satisfies the requirement depends on OQ-NET-03 and OQ-LEG-01 | New infrastructure component and possibly a new provider: needs owner approval |
| B. Move the NPHIES egress workloads to a KSA region or provider | Strongest residency position; the worker that sends NPHIES traffic runs in KSA | Largest change. Linked to OQ-LEG-01. May introduce a new provider |
| C. A KSA-hosted gateway on the healthcare provider's side | Each clinic hosts its own egress | Per-clinic operational burden; not suitable for a multi-tenant default |

Considered and **not proposed**: AWS `me-central-1`. It is recorded only because it is a nearby
region. It is not in KSA, so it does not meet the stated requirement as written.

## Decision (2026-11-28)

The owner approved, as a documentation decision only, the design of controlled static outbound
egress for NPHIES traffic through the pluggable proxy seam described above. The choice among options
A, B and C is **not** made, and this ADR names no provider and no IP address. **No AWS or production
change follows from this ADR.**

## Consequences (whichever option is later chosen)

- Provisioning is done by the **network owner**, outside the NPHIES tasks. The NPHIES tasks only
  prepare the application seam.
- Registering the address with NPHIES (the whitelisting request) happens only after the address exists
  and after OQ-NET-03 and OQ-LEG-01 are answered.
- Facility-level whitelisting (per clinic) depends on the answer to OQ-NET-03.

## Open items that gate any provisioning

| Item | Owner | State |
|---|---|---|
| OQ-NET-03: what "located in KSA" means | NPHIES onboarding | Not sent or answered |
| OQ-LEG-01: PHI processing and hosting outside KSA | Legal counsel | Not obtained |
| OQ-LEG-02: retention periods | Legal counsel / CHI | Not obtained |
| Provider, IP and provisioning | Network owner | Requires a separate infrastructure approval |
