import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const nodeSqliteShim = fileURLToPath(new URL('./test/nodeSqlite.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      /*
       * Vite 5's builtin list (from Node's module.builtinModules) filters ids
       * containing ":", so `node:sqlite` is not recognised as a builtin and
       * Vite tries to resolve it as a package called "sqlite". Point both
       * spellings at a tiny shim that require()s the real built-in.
       */
      { find: /^node:sqlite$/, replacement: nodeSqliteShim },
      { find: /^sqlite$/, replacement: nodeSqliteShim },
    ],
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    globals: false,
  },
});
