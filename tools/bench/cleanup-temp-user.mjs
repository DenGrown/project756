import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const OUT = process.argv[2] ?? 'C:/Users/Den/AppData/Local/Temp/opencode/p756-perfaudit-session.json';
if (!existsSync(OUT)) {
  console.log('nothing to clean');
  process.exit(0);
}
const data = JSON.parse(readFileSync(OUT, 'utf8'));
const db = new DatabaseSync(data.db ?? 'packages/backend/data/project756.db');
db.exec('PRAGMA busy_timeout = 8000;');
const revoked = db.prepare(
  "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
).run(new Date().toISOString(), data.userId);
const sessions = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(data.userId);
let users;
try {
  users = db.prepare('DELETE FROM users WHERE id = ?').run(data.userId);
} catch (error) {
  users = { changes: 0, error: String(error) };
}
db.close();
unlinkSync(OUT);
console.log(JSON.stringify({
  userId: data.userId,
  revoked: revoked.changes,
  sessionsDeleted: sessions.changes,
  usersDeleted: users.changes,
  userDeleteError: users.error ?? null,
}));
