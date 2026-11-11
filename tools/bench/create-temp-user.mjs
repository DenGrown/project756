import { randomBytes, randomUUID, scrypt } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const DB = process.argv[2] ?? 'packages/backend/data/project756.db';
const OUT = process.argv[3] ?? 'C:/Users/Den/AppData/Local/Temp/opencode/p756-perfaudit-session.json';
const N = 16_384;
const R = 8;
const P = 1;

function derive(password, salt) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

const now = new Date().toISOString();
const suffix = randomBytes(4).toString('hex');
const username = `perfaudit_${suffix}`;
const password = randomBytes(15).toString('base64url');
const salt = randomBytes(16);
const key = await derive(password, salt);
const passwordHash = ['scrypt', N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
const userId = randomUUID();

const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout = 8000;');
db.prepare(
  `INSERT INTO users
     (id, username, display_name, password_hash, role, status, created_at, updated_at, last_login_at, selected_sources_json, onboarded_at)
   VALUES (?, ?, ?, ?, 'user', 'active', ?, ?, NULL, '[]', ?)`,
).run(userId, username, 'Performance audit (temporary)', passwordHash, now, now, now);

writeFileSync(OUT, JSON.stringify({ username, password, userId, db: DB, createdAt: now }, null, 2), {
  encoding: 'utf8',
  mode: 0o600,
});
db.close();

console.log(JSON.stringify({ username, userId, credentialsFile: OUT }));
