import { DatabaseSync } from 'node:sqlite';

const file = process.argv[2] ?? 'packages/backend/data/project756.db';
const db = new DatabaseSync(file, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000;');

const rows = db.prepare(
  "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('users','sessions')",
).all();
for (const row of rows) console.log(row.name, '\n', row.sql, '\n');

console.log('users', db.prepare('SELECT COUNT(*) AS n FROM users').get());
console.log('sessions', db.prepare('SELECT COUNT(*) AS n FROM sessions').get());
db.close();
