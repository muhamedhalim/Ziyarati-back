import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Layering: `common/` and `core/` sit below the feature modules. They hold the
 * shared kernel (money, time, phone, validators, tenant context, the principal
 * type), and every module may import them. If they imported a module back, the
 * kernel would pull a feature's whole dependency graph with it and import
 * cycles would follow.
 *
 * Spec files are exempt: some are deliberate cross-module contract tests.
 * The same rule is in eslint.config.mjs; this test is what CI enforces.
 */
const SRC = __dirname;
const LAYERS = ['common', 'core'];
const MODULE_IMPORT = /(?:from|import)\s*\(?\s*'((?:\.\.\/)+modules\/[^']+)'/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

export function moduleImports(text: string): string[] {
  return [...text.matchAll(MODULE_IMPORT)].map((m) => m[1]);
}

describe('layering: common/ and core/ do not import feature modules', () => {
  it('no file in common/ or core/ imports from modules/', () => {
    const violations = LAYERS.flatMap((layer) =>
      walk(join(SRC, layer)),
    ).flatMap((file) =>
      moduleImports(readFileSync(file, 'utf8')).map(
        (spec) => `${relative(SRC, file).split(sep).join('/')} -> ${spec}`,
      ),
    );
    expect(violations).toEqual([]);
  });

  it('control: the scanner sees static, type-only and dynamic imports', () => {
    expect(
      moduleImports(
        [
          "import { a } from '../../modules/x/a';",
          "import type { B } from '../../modules/y/b';",
          "const c = await import('../../modules/z/c');",
          "import { d } from '../utils/d';",
        ].join('\n'),
      ),
    ).toEqual(['../../modules/x/a', '../../modules/y/b', '../../modules/z/c']);
  });
});
