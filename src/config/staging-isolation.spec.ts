import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * T-301 / audit F-42: the staging stack must stay safe to stand up. These are static guards over the
 * Terraform inputs, so a later edit cannot quietly weaken the isolation the audit asked for.
 */
const TF = join(__dirname, '..', '..', 'infra', 'terraform');
const read = (...p: string[]) => readFileSync(join(TF, ...p), 'utf8');

function tfvar(text: string, key: string): string | undefined {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(text);
  return m?.[1];
}

describe('staging environment isolation', () => {
  const staging = read('environments', 'staging', 'terraform.tfvars');
  const production = read('environments', 'production', 'terraform.tfvars');
  const platform = read('modules', 'platform', 'main.tf');

  it('sits under the owner-approved host and never scopes cookies to the production domain', () => {
    const s = tfvar(staging, 'domain');
    const p = tfvar(production, 'domain');
    // Owner decision 2026-11-10: a subdomain of the production domain, and exactly this one.
    expect(s).toBe('ziyaratech-staging.ziyaratech.com');
    expect(s!.endsWith(`.${p}`)).toBe(true);
    // Cookies must be scoped to the staging host (or host-only), never to the parent, or staging
    // could set cookies production reads.
    const main = read('environments', 'staging', 'main.tf');
    expect(main).toMatch(
      /cookie_domain\s*=\s*var\.direct_api_routing \? "" : var\.domain/,
    );
    expect(main).toMatch(
      /csrf_cookie_domain\s*=\s*var\.direct_api_routing \? var\.domain : ""/,
    );
    expect(staging).not.toMatch(/COOKIE_DOMAIN\s*=/);
    expect(staging).not.toMatch(/CSRF_COOKIE_DOMAIN\s*=/);
    // Every staging URL stays on the staging host.
    for (const origin of staging.match(/https:\/\/[^"\s]+/g) ?? [])
      expect(origin).toMatch(
        /^https:\/\/([\w-]+\.)?ziyaratech-staging\.ziyaratech\.com(\/|$)/,
      );
  });

  it('runs sandbox payments and leaves patient payments off', () => {
    expect(staging).toMatch(/TAP_ENV\s*=\s*"sandbox"/);
    expect(staging).toMatch(/TAP_BOOKING_PAYMENTS_ENABLED\s*=\s*"false"/);
    expect(staging).toMatch(/TAP_RECURRING_ENABLED\s*=\s*"false"/);
    expect(staging).not.toMatch(/TAP_ENV\s*=\s*"live"/);
  });

  it('runs production semantics (no seed admin, no docs, no open metrics)', () => {
    expect(platform).toMatch(/NODE_ENV\s*=\s*"production"/);
    expect(platform).toMatch(/SEED_ON_STARTUP\s*=\s*"false"/);
    expect(staging).toMatch(/ENABLE_API_DOCS\s*=\s*"false"/);
    expect(staging).toMatch(/ENABLE_INTEGRATION_DOCS\s*=\s*"false"/);
  });

  it('does not share production state, secrets or database settings', () => {
    expect(staging).not.toMatch(/zt\/production/);
    // Staging may alert the shared operations mailbox, but every staging sender and URL sits on the staging host.
    for (const key of ['app_url', 'EMAIL_FROM', 'TAP_WEBHOOK_URL'])
      expect(tfvar(staging, key)).toMatch(
        /(@|\/\/)([\w-]+\.)*ziyaratech-staging\.ziyaratech\.com/,
      );
    expect(read('environments', 'staging', 'main.tf')).toMatch(
      /github_environment\s*=\s*"staging"/,
    );
  });

  it('shares the account safely: no account-wide singletons, its own ECR repository, pinned account', () => {
    const main = read('environments', 'staging', 'main.tf');
    expect(main).toMatch(/enable_account_baseline\s*=\s*false/);
    expect(main).toMatch(
      /ecr_repository_name\s*=\s*"ziyaratech-staging\/backend"/,
    );
    expect(staging).toMatch(/account_id\s*=\s*"270370109141"/);
    // The production default must stay what it was, so production plans show no change.
    expect(read('modules', 'platform', 'variables.tf')).toMatch(
      /variable "ecr_repository_name"[\s\S]*?default\s*=\s*"ziyaratech\/backend"/,
    );
  });

  it('the power switch is hard-wired to staging and never names a production resource', () => {
    const script = readFileSync(
      join(TF, '..', 'scripts', 'staging-power.sh'),
      'utf8',
    );
    expect(script).toMatch(/EXPECTED_ACCOUNT="270370109141"/);
    expect(script).toMatch(/CLUSTER="zt-staging"/);
    expect(script).toMatch(/zt-staging-tfstate-/);
    expect(script).not.toMatch(/zt-production|ziyaratech\.com|\/production\//);
    // A stop may not be able to delete anything durable.
    const allowed = /ALLOWED_DESTROY='([^']*)'/.exec(script)?.[1] ?? '';
    for (const durable of [
      'aws_db_instance',
      'aws_s3_bucket',
      'aws_kms_key',
      'aws_secretsmanager_secret"',
      'aws_ecr_repository',
      'aws_vpc',
      'aws_acm_certificate',
    ])
      expect(allowed).not.toContain(durable);
  });
});
