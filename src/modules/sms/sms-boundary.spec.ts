import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Architecture rule (contracts/sms-provider.md): only the SMS module may import a provider or the
 * provider token. Every other module depends on `SmsService`, so a provider switch is one setting.
 */
const SRC = join(__dirname, '..', '..');
const SMS_DIR = join(SRC, 'modules', 'sms') + sep;

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== 'node_modules') files(full, out);
    } else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('SMS boundary', () => {
  const outside = files(SRC).filter((f) => !f.startsWith(SMS_DIR));

  it('scans the source tree (not vacuous)', () => {
    expect(outside.length).toBeGreaterThan(300);
  });

  it('no file outside modules/sms imports a provider, the registry or the provider token', () => {
    const offenders = outside.filter((f) =>
      /from ['"][^'"]*modules\/sms\/(providers\/|sms-provider\.registry|sms\.tokens)|from ['"][^'"]*\/sms\/(providers\/|sms-provider\.registry|sms\.tokens)/.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });

  it('only SmsService injects the provider token inside the module', () => {
    const inside = files(SMS_DIR).filter(
      (f) =>
        !f.endsWith('.spec.ts') &&
        /@Inject\(SMS_PROVIDER\)/.test(readFileSync(f, 'utf8')),
    );
    expect(
      inside.map((f) => relative(SMS_DIR, f).split(sep).join('/')),
    ).toEqual(['sms.service.ts']);
  });
});
