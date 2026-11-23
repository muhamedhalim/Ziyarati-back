# DNS and email hardening (019 audit: SIA-08, SIA-09, SIA-16)

DNS for `ziyaratech.com` lives in **Vercel DNS** (`ns1/ns2.vercel-dns.com`), outside Terraform. Every step
below is a dashboard change by the domain owner. Nothing here has been applied. Values in `<angle brackets>`
come from the live zone or from `terraform output` (never guess them). Do the steps in order; each has its
own check.

## 0. Inventory first (5 minutes)

Export the zone (Vercel dashboard → Domains → `ziyaratech.com` → DNS records), and list the hostnames that
must keep resolving. Expected today (2026-11-22 audit):

| Name | Type | Points to | Purpose |
|---|---|---|---|
| `@` | A / ALIAS | Vercel | apex site |
| `www` | CNAME | Vercel | dashboard + marketing |
| `book` | CNAME | Vercel | patient marketplace |
| `api` | CNAME | `terraform output` → `platform.dns_records` (the ALB) | API |
| `ziyaratech-staging` | NS | Route 53 delegation | staging zone (keep while staging exists) |
| `mail` | MX + TXT | SES feedback MX, `v=spf1 include:amazonses.com ~all` | SES custom MAIL FROM |
| `<token>._domainkey` (x3) | CNAME | `<token>.dkim.amazonses.com` | SES Easy DKIM |
| `_amazonses` / ACM `_<hash>` | TXT / CNAME | from Terraform outputs | SES verification, certificate validation |
| `@` | MX | `smtp.google.com` (priority 1) | Google Workspace mail |
| `_dmarc` | TXT | see step 2 | DMARC |
| `@` | CAA | see step 4 | certificate issuance |

Anything else (for example `pay`, `admin`, old Railway names) is a candidate for removal.

## 1. SIA-09: remove the wildcard

1. Add an explicit record for every name in the inventory that currently resolves only through `*` (check
   each with `Resolve-DnsName <name>.ziyaratech.com -Server ns1.vercel-dns.com`).
2. Delete the `*.ziyaratech.com` record.
3. In Vercel → Team settings → Domains, confirm `ziyaratech.com` belongs to **our** team, and remove every
   project domain that is not in the inventory.

Check: `Resolve-DnsName zz-check-$(Get-Random).ziyaratech.com` returns NXDOMAIN; `www`, `book`, `api`,
apex and mail still resolve; `https://www.ziyaratech.com` and `https://api.ziyaratech.com/api/v1/health`
answer 200.

Follow-up that removes the cookie exposure entirely (code is ready, owner decision): direct API routing
(residency plan P9): backend `direct_api_routing = true` (production tfvars) together with the frontend
`NEXT_PUBLIC_API_BASE_URL=https://api.ziyaratech.com`. The access and refresh cookies then become host-only on
`api.ziyaratech.com`; only the readable CSRF hint stays on the parent domain. Everyone signs in once.

## 2. SIA-08: SPF, DKIM, DMARC

| Record | Value |
|---|---|
| `@` TXT (SPF) | `v=spf1 include:_spf.google.com ~all` (SES is covered by the `mail.` MAIL FROM subdomain; do not add `include:amazonses.com` here) |
| `google._domainkey` TXT | generated in Google Admin → Apps → Gmail → Authenticate email → Generate new record (2048-bit), then **Start authentication** |
| `_dmarc` TXT, phase 1 (now) | `v=DMARC1; p=none; rua=mailto:dmarc@ziyaratech.com; fo=1; adkim=r; aspf=r` |
| `_dmarc` TXT, phase 2 (after 2–4 weeks of clean reports) | `v=DMARC1; p=quarantine; pct=100; sp=reject; rua=mailto:dmarc@ziyaratech.com; fo=1` |
| `_dmarc` TXT, phase 3 | `v=DMARC1; p=reject; sp=reject; rua=mailto:dmarc@ziyaratech.com; fo=1` |

`dmarc@ziyaratech.com` must be a real Google Workspace mailbox or group before phase 1 (`terraform.tfvars`
already names it in `dmarc_rua`). Read the aggregate reports weekly; only SES (`mail.ziyaratech.com`) and
Google should appear as passing sources before moving to phase 2.

Check: `Resolve-DnsName ziyaratech.com -Type TXT` shows the SPF line; `Resolve-DnsName _dmarc.ziyaratech.com
-Type TXT` shows `rua=`; a message sent from Workspace and one from the app (password reset) both show
`spf=pass dkim=pass dmarc=pass` in Gmail "Show original"; reports arrive within 48 hours.

## 3. SIA-16 (a): CAA

Keep the existing `issue` entries and add:

| Record | Value |
|---|---|
| `@` CAA | `0 issuewild "letsencrypt.org"` (Vercel's wildcard certificate; remove if step 1 leaves no wildcard need) |
| `@` CAA | `0 iodef "mailto:security@ziyaratech.com"` (a monitored mailbox) |

Check: `Resolve-DnsName ziyaratech.com -Type CAA` lists `issuewild` and `iodef`.

## 4. SIA-16 (b): DNSSEC

Whether Vercel DNS can sign the zone was not verifiable in the audit (U). Check the domain's DNS settings for a
DNSSEC option; if one exists, enable it and publish the DS record at the registrar. If it does not, this is a
**provider limitation, recorded as an accepted risk** until DNS moves to a provider that signs (for example
Route 53 with `aws_route53_key_signing_key` + `aws_route53_hosted_zone_dnssec`, which would also bring DNS
under Terraform). TLS everywhere and HSTS limit DNS-only redirection of web traffic in the meantime.

Check (if enabled): `Resolve-DnsName ziyaratech.com -DnssecOk` shows RRSIG records and a validating resolver
sets the AD flag.

## Rollback

Every step is a DNS record change: re-add the removed record (or restore the exported zone). DMARC moves
back one phase at a time. Allow the record TTL before judging a change.
