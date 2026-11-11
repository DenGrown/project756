import { getDb, runMigrations } from './index.js';

/** Standalone migration entry point: `npm run migrate`. */
const applied = runMigrations();
const db = getDb();

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((r) => (r as { name: string }).name);

console.log(`Migrations applied: ${applied}`);
console.log(`Tables (${tables.length}): ${tables.join(', ')}`);