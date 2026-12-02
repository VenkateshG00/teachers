import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

/**
 * Lint rules, weighted towards the mistakes that matter in this codebase:
 * floating promises (a save that silently never happens), unsafe `any` crossing
 * a trust boundary, and accidental console output carrying data.
 */
export default tseslint.config(
  {
    /*
     * `tests/e2e` is ignored for the same reason tsconfig.json excludes it:
     * @playwright/test is not installed yet, so those files belong to no
     * TypeScript project and the type-checked rules cannot parse them. Remove
     * both exclusions together once it is installed.
     */
    ignores: ['dist/**', '.wrangler/**', 'node_modules/**', 'coverage/**', 'tests/e2e/**', 'playwright.config.ts'],
  },

  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

  {
    languageOptions: {
      parserOptions: {
        /*
         * Both real build configs, not a merged one.
         *
         * The client and the Worker deliberately see DIFFERENT global types —
         * DOM versus @cloudflare/workers-types. An earlier attempt used a single
         * union tsconfig for linting, and the merged view made some Worker casts
         * look redundant; the auto-fix removed them and broke `tsc` against the
         * Worker's own config. Linting each file under the config it is actually
         * compiled with keeps lint and typecheck in agreement.
         */
        project: ['./tsconfig.json', './tsconfig.worker.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // A dropped promise here means a lesson that looks saved and is not.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      '@typescript-eslint/no-unsafe-call': 'warn',
      '@typescript-eslint/no-unsafe-return': 'warn',
      eqeqeq: ['error', 'always'],
      // Route handlers and provider adapters must return a Promise to satisfy
      // their interface, whether or not a particular one happens to await. The
      // signature is the contract; an un-awaited body is not a defect here.
      '@typescript-eslint/require-await': 'off',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },

  // Client
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: { ...globals.browser, ...globals.serviceworker } },
    rules: { ...reactHooks.configs.recommended.rules },
  },

  // Data-loading boundaries only. See the justification below.
  {
    files: ['src/screens/**/*.tsx', 'src/lib/app-state.tsx'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: { ...globals.browser, ...globals.serviceworker } },
    rules: {
      /*
       * `set-state-in-effect` flags the fetch-on-mount effect that every data
       * screen uses: `useEffect(() => { void load(); }, [load])`, where `load`
       * sets a loading flag before awaiting.
       *
       * The rule's concern is cascading renders. Here the effect is
       * synchronising with an external system (the API), which is the use React
       * documents effects FOR, and each screen renders a handful of nodes. The
       * alternative it points at — a data-fetching library or a framework
       * loader — is a dependency and an architecture this project does not need.
       *
       * Scoped to `src/screens/**` and the session provider ONLY, so the rule
       * still applies to `src/components/**` and the rest of `src/lib`, where an
       * accidental render cascade would be a real bug. Revisit if a data layer
       * is ever introduced.
       */
      'react-hooks/set-state-in-effect': 'off',
    },
  },

  // Worker: console is the logging transport, so it is expected here.
  {
    files: ['worker/**/*.ts'],
    languageOptions: { globals: { ...globals.worker } },
    rules: { 'no-console': 'off' },
  },

  // Build and operational scripts run in Node. They are plain JavaScript and are
  // not part of any tsconfig, so type-aware rules are switched off for them
  // rather than inventing a project just to satisfy the parser.
  {
    files: ['scripts/**/*.mjs', 'shared/**/*.mjs', '*.config.js', 'eslint.config.js'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: { project: null, projectService: false },
    },
    rules: {
      ...tseslint.configs.disableTypeChecked.rules,
      'no-console': 'off',
    },
  },

  // Vite and Vitest configs are TypeScript and ARE in the lint project.
  {
    files: ['*.config.ts'],
    languageOptions: { globals: { ...globals.node } },
    rules: { 'no-console': 'off' },
  },

  // Tests
  {
    files: ['tests/**/*.ts'],
    languageOptions: { globals: { ...globals.node } },
    rules: { 'no-console': 'off' },
  },
);
