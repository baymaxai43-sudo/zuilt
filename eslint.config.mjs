// @ts-check
import js from '@eslint/js';
import nextPlugin from '@next/eslint-plugin-next';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/.next/**',
      '**/dist/**',
      '**/coverage/**',
      '**/next-env.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-console': 'error', // use @zuilt/logger (redacts secrets)
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { '@next/next': nextPlugin, 'react-hooks': reactHooks },
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    settings: { next: { rootDir: 'apps/web/' } },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      // The web app has no database and no provider keys: every data call goes to the
      // backend API on Rumpty. Service packages may only be imported for their types or
      // through their pure subpaths (…/model, …/specialists, …/permissions, …/schemas).
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            ...['@zuilt/db', '@zuilt/ai', '@zuilt/api', 'postgres'].map((name) => ({
              name,
              message: 'apps/web has no database or provider access; call the backend API.',
            })),
            ...[
              '@zuilt/agent',
              '@zuilt/applications',
              '@zuilt/campaigns',
              '@zuilt/identity',
              '@zuilt/integrations',
              '@zuilt/opportunities',
              '@zuilt/workspaces',
            ].map((name) => ({
              name,
              allowTypeImports: true,
              message:
                'Import types only, or a pure subpath; data comes from the backend API (lib/server/backend.ts, lib/client/api.ts).',
            })),
          ],
          patterns: [
            {
              group: ['@zuilt/db/*', '@zuilt/ai/*', '@zuilt/api/*', '@zuilt/*/testing'],
              message: 'apps/web has no database or provider access; call the backend API.',
            },
          ],
        },
      ],
    },
  },
  {
    // Packages and the backend service must not import the web app.
    files: ['packages/**/*.ts', 'apps/worker/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['@zuilt/web', '@/*', '**/apps/web/**'] }],
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    rules: { 'no-console': 'off' },
  },
);
