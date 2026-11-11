/**
 * Test-only shim for Node's `node:sqlite` built-in.
 *
 * Vite 5 filters ids containing ":" out of Node's builtinModules list, so it
 * tries to resolve `node:sqlite` as a package. The vitest alias points both
 * spellings here; the real module is loaded through createRequire.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sqlite = require('node:sqlite') as typeof import('node:sqlite');

export const DatabaseSync: typeof import('node:sqlite').DatabaseSync = sqlite.DatabaseSync;
export type DatabaseSync = import('node:sqlite').DatabaseSync;
export default sqlite;
