/**
 * Local recovery CLI:
 *   npm run auth:admin -- list
 *   npm run auth:admin -- reset admin [new-password]
 *
 * Runs against the same SQLite database as the backend/panel and does not need
 * either HTTP process to be alive.
 */
import { randomBytes } from 'node:crypto';
import { runMigrations } from './db/index.js';
import {
  createUser,
  findUser,
  listUsers,
  resetUserPassword,
  setUserStatus,
} from './auth.js';

async function main(): Promise<void> {
  runMigrations();
  const [command, username, passwordArg] = process.argv.slice(2);

  if (command === 'list' || command === undefined) {
    for (const user of listUsers()) {
      console.log(`${user.username}\t${user.role}\t${user.status}\t${user.id}`);
    }
    return;
  }

  if (command !== 'reset' || !username) {
    console.error('Usage: npm run auth:admin -- list | reset <username> [password]');
    process.exitCode = 1;
    return;
  }

  const password = passwordArg || randomBytes(15).toString('base64url');
  const existing = findUser(username);
  if (existing) {
    await resetUserPassword(existing.id, password, 'auth-cli');
    if (existing.status === 'banned') await setUserStatus(existing.id, 'active', 'auth-cli');
    console.log(`Password reset for ${existing.username}.`);
  } else {
    const user = await createUser({ username, password, role: 'admin', displayName: 'Administrator' });
    console.log(`Admin ${user.username} created.`);
  }
  if (!passwordArg) console.log(`Generated password: ${password}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
