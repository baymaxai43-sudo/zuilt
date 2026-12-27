import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Next compiles JSX itself (tsconfig jsx: preserve); tests render components directly.
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: {
      '@': path.join(here, 'src'),
      // `server-only` throws outside the react-server condition; tests run server code directly.
      'server-only': path.join(here, 'src/test/server-only-stub.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
