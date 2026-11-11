import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  applyDurableAliasPlan,
  buildDurableAliasPlan,
} from '../matching/durableAliasMigration.js';
import {
  dropDurableAliasSchema,
  ensureDurableAliasSchema,
} from '../db/durableAliasSchema.js';

/**
 * Durable stable-id registry migration.
 *
 * Default is a dry-run: read the supplied database read-only and emit a JSON /
 * JSONL report. Nothing is written.
 *
 * `--apply` writes only the new `stable_canonical_*` tables. Existing
 * canonical_event / canonical_event_ref / event_aliases / quotes /
 * opportunities / pins are untouched.
 *
 * `--rollback` drops only those new tables (and removes migration v8) so the
 * feature can be removed cleanly.
 *
 * Usage:
 *   npx tsx src/shadow/durableAliasMigration.ts --db <copy.db> --out <prefix>
 *   npx tsx src/shadow/durableAliasMigration.ts --db <copy.db> --apply
 *   npx tsx src/shadow/durableAliasMigration.ts --db <copy.db> --rollback
 */

function argValue(name: string): string | null {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return null;
  return process.argv[index + 1] ?? null;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function parseArgs(): {
  db: string;
  out: string;
  bucketMs: number;
  apply: boolean;
  rollback: boolean;
} {
  const dbArg = argValue('db') ?? process.env.CANONICAL_ID_DURABLE_DB ?? '';
  if (!dbArg) {
    console.error(
      'Usage: npx tsx src/shadow/durableAliasMigration.ts --db <sqlite-file> ' +
        '[--out <prefix>] [--bucket-minutes N] [--apply | --rollback]',
    );
    process.exit(1);
  }
  const out = argValue('out') ?? join(tmpdir(), 'opencode', 'durable-alias', 'migration');
  const bucketMinutes = Number(argValue('bucket-minutes') ?? '0');
  const bucketMs = Number.isFinite(bucketMinutes) && bucketMinutes > 0
    ? bucketMinutes * 60_000
    : 60 * 60_000;
  const apply = hasFlag('apply');
  const rollback = hasFlag('rollback');
  if (apply && rollback) {
    console.error('--apply and --rollback are mutually exclusive');
    process.exit(1);
  }
  return { db: resolve(dbArg), out: resolve(out), bucketMs, apply, rollback };
}

function jsonlPath(out: string): string {
  return `${out}.jsonl`;
}

function writeReport(out: string, payload: unknown): void {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.json`, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function writePlanJsonl(out: string, plan: ReturnType<typeof buildDurableAliasPlan>): void {
  mkdirSync(dirname(out), { recursive: true });
  const lines: string[] = [];
  for (const event of plan.events) {
    lines.push(JSON.stringify({ kind: 'event', ...event }));
  }
  for (const key of plan.keys) {
    lines.push(JSON.stringify({ kind: 'key', ...key }));
  }
  for (const ref of plan.refsProposed) {
    lines.push(JSON.stringify({ kind: 'ref', ...ref }));
  }
  for (const alias of plan.legacy) {
    lines.push(JSON.stringify({ kind: 'legacy', ...alias }));
  }
  for (const conflict of plan.conflicts) {
    lines.push(JSON.stringify(conflict));
  }
  for (const group of plan.duplicateSamples) {
    lines.push(JSON.stringify({ kind: 'duplicate', ...group }));
  }
  writeFileSync(jsonlPath(out), `${lines.join('\n')}\n`, 'utf8');
}

function printSummary(plan: ReturnType<typeof buildDurableAliasPlan>): void {
  console.log(JSON.stringify({
    generatedAt: plan.generatedAt,
    oldEvents: plan.oldEvents,
    eligibleOldEvents: plan.eligibleOldEvents,
    stableEvents: plan.stableEvents,
    duplicateGroups: plan.duplicateGroups,
    collapsedOldIds: plan.collapsedOldIds,
    refs: plan.refs,
    refsConflicted: plan.refsConflicted,
    untimedOldEvents: plan.untimedOldEvents,
    unresolvedOldEvents: plan.unresolvedOldEvents,
    conflicts: plan.conflicts.length,
  }, null, 2));
}

function main(): void {
  const args = parseArgs();
  if (args.rollback) {
    const db = new DatabaseSync(args.db);
    try {
      dropDurableAliasSchema(db);
      console.log(`rollback complete: dropped stable_canonical_* tables in ${args.db}`);
    } finally {
      db.close();
    }
    return;
  }

  if (args.apply) {
    const db = new DatabaseSync(args.db);
    try {
      ensureDurableAliasSchema(db);
      const plan = buildDurableAliasPlan(db, { bucketMs: args.bucketMs });
      const applied = applyDurableAliasPlan(db, plan);
      writePlanJsonl(args.out, plan);
      writeReport(args.out, { mode: 'apply', db: args.db, bucketMs: args.bucketMs, applied, plan });
      printSummary(plan);
      console.log('applied', applied);
      console.log('wrote', `${args.out}.json`, 'and', jsonlPath(args.out));
    } finally {
      db.close();
    }
    return;
  }

  const db = new DatabaseSync(args.db, { readOnly: true });
  try {
    const plan = buildDurableAliasPlan(db, { bucketMs: args.bucketMs });
    writePlanJsonl(args.out, plan);
    writeReport(args.out, { mode: 'dry-run', db: args.db, bucketMs: args.bucketMs, plan });
    printSummary(plan);
    console.log('dry-run only: no database rows were written');
    console.log('wrote', `${args.out}.json`, 'and', jsonlPath(args.out));
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
