import js from '@eslint/js'
import tseslint from 'typescript-eslint'

// Node.js builtin modules (bare specifiers; the `node:*` pattern covers the
// prefixed form). The renderer runs with nodeIntegration: false and
// sandbox: true, so importing any of these is a security-baseline violation.
const nodeBuiltins = [
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out/**',
      'docs/**',
      'apps/desktop/e2e/test-results/**',
      'apps/desktop/e2e/playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    // P2-9: type-aware rules (no-floating-promises / no-misused-promises /
    // await-thenable / require-await, via recommendedTypeChecked). Every
    // linted TS file must belong to one of these projects — the explicit
    // list is needed because this repo names its desktop configs
    // tsconfig.node/web/e2e.json (projectService only discovers files named
    // tsconfig.json).
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      parserOptions: {
        project: [
          './apps/server/tsconfig.json',
          './apps/web/tsconfig.json',
          './apps/client/tsconfig.json',
          './packages/runtime/tsconfig.json',
          './apps/desktop/tsconfig.node.json',
          './apps/desktop/tsconfig.web.json',
          './apps/desktop/tsconfig.e2e.json',
          './packages/contracts/tsconfig.json',
          './packages/shared/tsconfig.json',
          './tsconfig.json',
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // This codebase does dependency injection with closure-based factory
      // objects (create*Manager returning plain object literals) and reads
      // zustand state via `(state) => state.action` selectors — nothing ever
      // relies on `this`, and the rule produced 300+ reports that were all
      // false positives of that idiom. Class-based code is essentially
      // nonexistent here, so the protection does not pay for its noise.
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    // Test doubles are intentionally-async mocks (`vi.fn(async () => …)`)
    // and fixtures parsed as `any`/`unknown`; the no-unsafe-* family and
    // require-await produce noise without signal there. Promise-lifecycle
    // rules (no-floating-promises & co.) stay enabled for tests — an
    // un-awaited action in a test is a real flake source.
    files: ['**/*.test.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
  },
  {
    files: ['apps/client/src/launcher.js'],
    languageOptions: { globals: { document: 'readonly', window: 'readonly' } },
  },
  {
    files: ['apps/client/src/preload.cjs'],
    languageOptions: { globals: { require: 'readonly' } },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['tools/**/*.js'],
    languageOptions: {
      globals: {
        __dirname: 'readonly',
        Buffer: 'readonly',
        console: 'readonly',
        process: 'readonly',
        require: 'readonly',
        setInterval: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    // TASK-012: CommandRunner is the only module allowed to spawn one-shot
    // module allowed to spawn one-shot commands; every other module injects
    // commands. TASK-014: ProcessManager is the only module allowed to spawn
    // PTYs. Tests may exercise the native modules directly.
    //
    // Placed BEFORE the renderer block: flat config lets only the last
    // matching block win per rule name, and the renderer block below already
    // bans ALL node builtins (child_process included), so it stays
    // authoritative for renderer files.
    files: ['{apps/desktop,apps/client,apps/server,apps/web,packages/runtime}/src/**/*.{ts,tsx}'],
    ignores: ['**/src/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'child_process',
              message:
                'Do not spawn processes here; inject CommandRunner (packages/runtime/src/main/process/command-runner.ts, TASK-012).',
            },
            {
              name: 'node-pty',
              message:
                'Do not spawn PTYs here; inject ProcessManager (packages/runtime/src/main/process/process-manager.ts, TASK-014).',
            },
          ],
          patterns: [
            {
              group: ['node:child_process'],
              message:
                'Do not spawn processes here; inject CommandRunner (packages/runtime/src/main/process/command-runner.ts, TASK-012).',
            },
          ],
        },
      ],
    },
  },
  {
    // TASK-081: everything below Electron Main is UI-agnostic. The sole
    // exception is RendererEventBridge (TASK-021); main/index.ts owns only
    // application lifecycle. Repeat the process backend
    // restrictions here because flat-config rules replace rather than merge.
    files: [
      'apps/desktop/src/main/**/*.ts',
      'apps/server/src/**/*.ts',
      'packages/runtime/src/**/*.ts',
    ],
    ignores: [
      'apps/desktop/src/main/index.ts',
      'apps/desktop/src/main/events/renderer-event-bridge.ts',
      'apps/desktop/src/main/security/safe-storage-cipher.ts',
      '**/src/**/*.test.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'electron',
              message:
                'Runtime services and Managers must not import Electron; use RendererEventBridge.',
            },
            {
              name: 'child_process',
              message: 'Inject CommandRunner for one-shot processes.',
            },
            {
              name: 'node-pty',
              message: 'Inject ProcessManager for interactive PTYs.',
            },
          ],
          patterns: [
            {
              group: ['node:child_process'],
              message: 'Inject CommandRunner for one-shot processes.',
            },
          ],
        },
      ],
    },
  },
  {
    // Per-authority overrides: each may import its own backend, while the
    // other backend remains prohibited.
    // managed-pipe is ProcessManager's transport for duplex CLI protocols.
    files: [
      'packages/runtime/src/main/process/command-runner.ts',
      'packages/runtime/src/main/process/managed-pipe.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'electron',
              message: 'CommandRunner must remain Electron-free.',
            },
            {
              name: 'node-pty',
              message:
                'Do not spawn PTYs here; inject ProcessManager (packages/runtime/src/main/process/process-manager.ts, TASK-014).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/runtime/src/main/process/process-manager.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'electron',
              message: 'ProcessManager must remain Electron-free.',
            },
            {
              name: 'child_process',
              message:
                'Interactive processes use node-pty here; one-shot commands belong to CommandRunner.',
            },
          ],
          patterns: [
            {
              group: ['node:child_process'],
              message:
                'Interactive processes use node-pty here; one-shot commands belong to CommandRunner.',
            },
          ],
        },
      ],
    },
  },
  {
    // TASK-088: the safeStorage cipher adapter is the only Runtime-adjacent
    // module allowed to touch Electron; everything else in security/ receives
    // the cipher by injection. Process backends stay prohibited here.
    files: ['apps/desktop/src/main/security/safe-storage-cipher.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'child_process',
              message: 'Inject CommandRunner for one-shot processes.',
            },
            {
              name: 'node-pty',
              message: 'Inject ProcessManager for interactive PTYs.',
            },
          ],
          patterns: [
            {
              group: ['node:child_process'],
              message: 'Inject CommandRunner for one-shot processes.',
            },
          ],
        },
      ],
    },
  },
  {
    // TASK-002: the renderer must never touch Node APIs or Electron internals;
    // it talks to the main process through window.teskra (contextBridge) only.
    files: ['apps/desktop/src/renderer/**/*.{ts,tsx}', 'apps/web/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'electron',
              message: 'Renderer must not import electron; use the window.teskra bridge instead.',
            },
            {
              name: 'node-pty',
              message: 'Renderer must not import node-pty; use the window.teskra bridge instead.',
            },
            ...nodeBuiltins.map((name) => ({
              name,
              message: `Renderer must not import Node builtin "${name}"; go through window.teskra IPC.`,
            })),
          ],
          patterns: [
            {
              group: ['node:*'],
              message:
                'Renderer must not import Node builtins (node:*); go through window.teskra IPC.',
            },
            {
              group: ['@teskra/runtime', '@teskra/runtime/*', '@teskra/server', '@teskra/server/*'],
              message: 'Use the host API instead of importing execution code into the renderer.',
            },
            {
              // TASK-003: Renderer → Preload → Main layering; the renderer
              // must never reach into main/preload process code directly.
              group: ['**/main/**', '**/preload/**'],
              message:
                'Renderer must not import apps/desktop/src/main|preload code; use window.teskra IPC.',
            },
          ],
        },
      ],
    },
  },
  {
    // TASK-003: @teskra/contracts is bundled into the sandboxed preload
    // (which may only require `electron`), so it must not import Node
    // builtins or electron itself.
    files: ['packages/contracts/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'electron',
              message: 'contracts must not import electron; it is bundled into the preload.',
            },
            ...nodeBuiltins.map((name) => ({
              name,
              message: `contracts must not import Node builtin "${name}"; it is bundled into the sandboxed preload.`,
            })),
          ],
          patterns: [
            {
              group: ['node:*'],
              message: 'contracts must not import Node builtins (node:*).',
            },
          ],
        },
      ],
    },
  },
  {
    // P2-10: @teskra/shared is bundled into the sandboxed preload alongside
    // contracts (security/baseline.test.ts allow-list), so it inherits the
    // same constraint: no Node builtins, no electron. Runtime check lives in
    // packages/shared/src/no-node-builtins.test.ts.
    files: ['packages/shared/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'electron',
              message: 'shared must not import electron; it is bundled into the preload.',
            },
            ...nodeBuiltins.map((name) => ({
              name,
              message: `shared must not import Node builtin "${name}"; it is bundled into the sandboxed preload.`,
            })),
          ],
          patterns: [
            {
              group: ['node:*'],
              message: 'shared must not import Node builtins (node:*).',
            },
          ],
        },
      ],
    },
  },
  {
    // TASK-078 + TASK-010 boundary rules. One block because flat config lets
    // only the last matching block's options win for a given rule name.
    //
    // TASK-078: all data-root paths come from src/main/paths.ts (ADR-0003);
    // nobody else may hand-build a ".teskra" path.
    // TASK-010: platform branching lives in the WorkspaceRuntime abstraction
    // (main/workspace/runtime.ts); Agent / Git / Terminal / Manager code must
    // not scatter process.platform checks.
    //
    // Exempt: paths.ts (the path authority), runtime.ts (the platform
    // authority), main/process/ (process infrastructure — CommandRunner's
    // kill semantics branch on the host platform, TASK-012),
    // main/index.ts (the Electron app-lifecycle darwin check),
    // and tests (which parameterize host-dependent scenarios).
    files: ['{apps/desktop,apps/client,apps/server,apps/web,packages/runtime}/src/**/*.{ts,tsx}'],
    ignores: [
      'apps/client/src/main.ts',
      'packages/runtime/src/main/paths.ts',
      'packages/runtime/src/main/workspace/runtime.ts',
      'packages/runtime/src/main/process/**',
      'apps/desktop/src/main/index.ts',
      '**/src/**/*.test.{ts,tsx}',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/\\.teskra/]',
          message:
            'Do not hand-build ".teskra" paths; use packages/runtime/src/main/paths.ts (ADR-0003).',
        },
        {
          selector: 'TemplateElement[value.raw=/\\.teskra/]',
          message:
            'Do not hand-build ".teskra" paths; use packages/runtime/src/main/paths.ts (ADR-0003).',
        },
        {
          selector: "MemberExpression[object.name='process'][property.name='platform']",
          message:
            'Do not branch on process.platform; use the WorkspaceRuntime abstraction (packages/runtime/src/main/workspace/runtime.ts, TASK-010).',
        },
      ],
    },
  },
  {
    // Test files run under Vitest (Node) and are exempt — the runtime check
    // for shipped modules lives in src/no-node-builtins.test.ts.
    files: ['packages/contracts/src/**/*.test.ts', 'packages/shared/src/**/*.test.ts'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
)
