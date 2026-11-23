/** R2-14: shared scanner for the SQL interpolation guard (see sql-interpolation-guard.spec.ts). */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

const ROOT = path.resolve(__dirname, '../../src');

const SQL_TEXT =
  /\b(SELECT|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|WHERE|JOIN)\b/i;
const SQL_METHODS = new Set([
  'query',
  'where',
  'andWhere',
  'orWhere',
  'having',
  'andHaving',
  'orHaving',
  'select',
  'addSelect',
  'orderBy',
  'addOrderBy',
  'groupBy',
  'addGroupBy',
  'innerJoin',
  'leftJoin',
  'innerJoinAndSelect',
  'leftJoinAndSelect',
]);
/** UPPER_SNAKE constants and members of constants / enums: never request data. */
export const CONSTANT =
  /^(?:[A-Z][A-Za-z0-9]*\.)?[A-Z][A-Z0-9_]*(?:\.[A-Z][A-Z0-9_]*)*$/;

export type Counts = Record<string, Record<string, number>>;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'migrations' && entry.name !== 'node_modules') {
        sourceFiles(p, out);
      }
    } else if (
      p.endsWith('.ts') &&
      !p.endsWith('.spec.ts') &&
      !p.endsWith('.d.ts')
    ) {
      out.push(p);
    }
  }
  return out;
}

function isSqlTemplate(node: ts.TemplateExpression): boolean {
  const text =
    node.head.text + node.templateSpans.map((s) => s.literal.text).join(' ');
  if (SQL_TEXT.test(text)) return true;
  const parent = node.parent;
  if (
    parent &&
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    SQL_METHODS.has(parent.expression.name.text)
  ) {
    return true;
  }
  return false;
}

export function scanSqlInterpolations(root = ROOT): Counts {
  const result: Counts = {};
  for (const file of sourceFiles(root)) {
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes('${')) continue;
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const rel = path.relative(root, file).split(path.sep).join('/');
    const visit = (node: ts.Node): void => {
      if (ts.isTemplateExpression(node) && isSqlTemplate(node)) {
        for (const span of node.templateSpans) {
          const expr = span.expression.getText(sf).replace(/\s+/g, ' ');
          if (CONSTANT.test(expr)) continue;
          const perFile = (result[rel] ??= {});
          perFile[expr] = (perFile[expr] ?? 0) + 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return result;
}
