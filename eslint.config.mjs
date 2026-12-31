// ESLint finds bugs and keeps package boundaries; Prettier owns formatting, so no style rules here.
import { builtinModules } from 'node:module'
import js from '@eslint/js'
import comments from '@eslint-community/eslint-plugin-eslint-comments'
import vitest from '@vitest/eslint-plugin'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// Who may import which packages. `patterns` are gitignore-style (`!` re-allows a path), so they match a name at any
// depth; Electron and Node builtins are therefore listed as exact `paths`, and every entry blocks Electron. Only static import specifiers are checked: relative
// paths into another package, require() and import() are left to review.
const boundaries = [
  {
    files: ['packages/starry/**'],
    patterns: ['@picreation/*', '!@picreation/starry'],
    message: 'Starry stands alone: it imports no other workspace package and no Electron.',
  },
  {
    files: ['packages/plugin-api/**'],
    patterns: ['node:*', '@picreation/*', '!@picreation/plugin-api'],
    builtins: true,
    message: 'plugin-api is the public plugin contract: it imports no workspace package, Node or Electron.',
  },
  {
    files: ['packages/core/**'],
    patterns: ['node:*', '@picreation/*', '!@picreation/core', '!@picreation/plugin-api'],
    builtins: true,
    message: 'core is pure TypeScript: no Electron, no Node, and no workspace package except plugin-api.',
  },
  {
    files: ['packages/provider-kit/**'],
    patterns: ['@picreation/*', '!@picreation/provider-kit', '!@picreation/plugin-api'],
    message: 'The provider kit runs in the plugin host: no Electron, and no workspace package except plugin-api.',
  },
  {
    files: ['plugins/**'],
    ignores: ['plugins/**/*.test.ts'],
    patterns: ['@picreation/*', '!@picreation/plugin-api', '!@picreation/starry'],
    message: 'Plugins use only the public API: @picreation/plugin-api, and @picreation/starry for UI.',
  },
  {
    // An installed plugin has no node_modules, so its host code gets the provider kit and the process service from the
    // app, through its context; only its tests run them directly: the kit against a fake provider, and the kernel's
    // process service in the test's own process.
    files: ['plugins/**/*.test.ts'],
    patterns: ['@picreation/*', '!@picreation/plugin-api', '!@picreation/starry', '!@picreation/provider-kit', '!@picreation/kernel'],
    regex: '^@picreation/kernel(?!/testing$)',
    message:
      'Plugin tests may also use @picreation/provider-kit, to run a definition against a fake provider, and @picreation/kernel/testing.',
  },
  {
    // Site rules are interpreted by the kernel's site kit, so a site plugin's tests run its rules through the kit.
    files: ['plugins/site-*/**/*.test.ts'],
    patterns: ['@picreation/*', '!@picreation/plugin-api', '!@picreation/kernel'],
    regex: '^@picreation/kernel(?!/(sites/kit|shared/sites)$)',
    message: 'Site plugin tests may also use the kernel’s site kit (@picreation/kernel/sites/kit and shared/sites).',
  },
  {
    // The kernel hands the agent its vault and tools, so external agents keep working with the agent package removed.
    files: ['packages/agent/**'],
    ignores: ['packages/agent/**/*.test.ts', 'packages/agent/scripts/**'],
    patterns: [
      '@picreation/*',
      '!@picreation/agent',
      '!@picreation/plugin-api',
      '@earendil-works/pi-ai/providers/all',
      '@earendil-works/pi-ai/providers/github-copilot',
    ],
    regex: '^(\\.\\./)+kernel(/|$)',
    message:
      'The agent stands apart from the kernel that runs it: no Electron, no workspace package except plugin-api, and pi providers one subpath each, never providers/all or GitHub Copilot.',
  },
  {
    // Its tests and the script that writes the built-in login providers read pi's whole list; neither is in the kernel.
    files: ['packages/agent/**/*.test.ts', 'packages/agent/scripts/**'],
    patterns: ['@picreation/*', '!@picreation/agent', '!@picreation/plugin-api', '@earendil-works/pi-ai/providers/github-copilot'],
    regex: '^(\\.\\./)+kernel(/|$)',
    message: 'The agent’s tests and scripts may read pi’s providers/all, and otherwise keep the agent’s boundary.',
  },
  {
    files: ['packages/kernel/**'],
    patterns: [
      '@picreation/*',
      '!@picreation/kernel',
      '!@picreation/core',
      '!@picreation/plugin-api',
      '!@picreation/provider-kit',
      '!@picreation/agent',
    ],
    message:
      'The kernel is plain Node that any shell runs: no Electron, and no workspace package except core, plugin-api, provider-kit and agent.',
  },
  {
    files: ['packages/kernel/src/shared/**'],
    ignores: ['packages/kernel/src/shared/calls/**'],
    // provider-kit's verbs import only types, so the page can load them; the rest of the kit the page's build refuses.
    patterns: ['node:*', '@picreation/*', '!@picreation/core', '!@picreation/plugin-api', '!@picreation/provider-kit'],
    builtins: true,
    regex: '^(\\.\\./|@picreation/provider-kit(?!/verbs$))',
    message:
      "The kernel's shared modules run in the page too: no Node, nothing of the kernel outside shared/, and of provider-kit only its verbs.",
  },
  {
    // One folder down, so `../` is still shared/.
    files: ['packages/kernel/src/shared/calls/**'],
    patterns: ['node:*', '@picreation/*', '!@picreation/core', '!@picreation/plugin-api'],
    builtins: true,
    regex: '^\\.\\./\\.\\./',
    message: "The kernel's shared modules run in the page too: no Node, and nothing of the kernel outside shared/.",
  },
  {
    files: ['apps/desktop/src/renderer/**'],
    ignores: ['apps/desktop/src/renderer/**/*.test.{ts,tsx}'],
    patterns: ['node:*'],
    builtins: true,
    // The kernel's shared modules are the only part of it the page may load; the rest it reaches over HTTP.
    regex: '^((\\.\\./)+(main|preload)(/|$)|@picreation/kernel(?!/shared/))',
    message: 'The renderer is a web page: no Node, the kernel only over HTTP and the shell only through window.picreationShell.',
  },
  {
    // Its tests run in Node, and make what the kernel writes with the kernel's own code.
    files: ['apps/desktop/src/renderer/**/*.test.{ts,tsx}'],
    patterns: ['node:*'],
    builtins: true,
    regex: '^((\\.\\./)+(main|preload)(/|$)|@picreation/kernel(?!/(shared/|testing$)))',
    message: "The renderer's tests may also use @picreation/kernel/testing, for what the kernel writes.",
  },
  {
    // Its build config runs in Node; the rest runs in the browser.
    files: ['apps/extension/**'],
    ignores: ['apps/extension/vite.config.ts'],
    patterns: ['node:*', '@picreation/*', '!@picreation/kernel'],
    builtins: true,
    regex: '^@picreation/kernel(?!/shared/)',
    message: 'The browser extension runs in the browser: no Node, and of the kernel only its shared modules; the rest over HTTP.',
  },
]

const rendererSyntax = [
  // The browser's own tooltip is not the page's tip (popover.tsx `Tips`): it shows late, unstyled and never on keyboard
  // focus. Components such as `Chip` take a `title` prop and turn it into a `data-tip`.
  {
    selector: "JSXOpeningElement[name.name=/^[a-z]/] > JSXAttribute[name.name='title']",
    message: 'Use data-tip, or Unavailable for a control that cannot be used, instead of a native title tooltip.',
  },
  // React runs an updater as late as the next render, when the event is over and its currentTarget null.
  {
    selector: "CallExpression[callee.name=/^set[A-Z]/] > :function MemberExpression[property.name='currentTarget']",
    message: 'Read it from currentTarget before the setter: it is null by the time the updater runs.',
  },
]

// A page may be at work that ends with it, so whatever turns the page asks there first (`leave` in the renderer's pages.ts).
const turnsPage = ['Property', 'SpreadElement Property'].map((property) => ({
  selector: `CallExpression[callee.property.name='set'] > ObjectExpression > ${property}[key.name=/^(workspace|home|opened)$/]`,
  message: 'Open a page, episode or cut with goTo (pages.ts), which asks before work on the page shown is lost.',
}))

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/out/**', '**/coverage/**'] },
  js.configs.recommended,
  {
    files: ['**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['**/*.{ts,tsx,mts}'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@eslint-community/eslint-comments': comments },
    rules: {
      // Bugs tsc does not report.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Autofix for what verbatimModuleSyntax reports.
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // Type escapes: fix the type instead.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
      '@eslint-community/eslint-comments/require-description': 'error',
      'no-undef': 'off',
    },
  },
  {
    files: ['apps/desktop/src/renderer/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'no-restricted-syntax': ['error', ...rendererSyntax],
    },
  },
  {
    files: ['apps/desktop/src/renderer/**/*.{ts,tsx}'],
    // The gate itself, what a session opens on, and the film's writer, whose callers have asked.
    ignores: ['**/*.test.{ts,tsx}', '**/renderer/pages.ts', '**/renderer/store.ts', '**/renderer/film/project.ts'],
    rules: { 'no-restricted-syntax': ['error', ...rendererSyntax, ...turnsPage] },
  },
  {
    files: ['**/*.test.{ts,tsx}'],
    plugins: { vitest },
    rules: {
      'vitest/expect-expect': 'error',
      'vitest/no-identical-title': 'error',
      'vitest/no-conditional-expect': 'error',
      'vitest/no-focused-tests': 'error',
    },
  },
  ...boundaries.map(({ files, ignores, patterns, builtins, regex, message }) => ({
    files,
    ...(ignores ? { ignores } : {}),
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['electron', ...(builtins ? builtinModules : [])].map((name) => ({ name, message })),
          patterns: [{ group: ['electron/*', ...patterns], message }, ...(regex ? [{ regex, message }] : [])],
        },
      ],
    },
  })),
)
