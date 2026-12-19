import { defineConfig } from 'vitest/config';

// Needs scripts/test-integration.sh (throwaway Postgres + PostgREST). Not part of `npm test`.
export default defineConfig({
  test: {
    include: ['src/integration/**/*.itest.ts'],
    environment: 'node',
  },
});
