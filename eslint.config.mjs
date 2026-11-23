// ESLint finds bugs and keeps package boundaries; Prettier owns formatting, so no style rules here.
import { builtinModules } from 'node:module'
import js from '@eslint/js'
import comments from '@eslint-community/eslint-plugin-eslint-comments'
import vitest from '@vitest/eslint-plugin'
import globals from 'globals'
import tseslint from 'typescript-eslint'

// Who may import which packages. `patterns` are gitignore-style (`!` re-allows a path), so they match a name at any
// depth; Node builtins are therefore listed as exact `paths`. Only static import specifiers are checked: relative
// paths into another package, require() and import() are left to review.
const boundaries = [
  {
    files: ['packages/starry/**'],
    patterns: ['electron', '@picreation/*', '!@picreation/starry'],
    message: 'Starry stands alone: it imports no other workspace package and no Electron.',
  },
  {
    files: ['packages/plugin-api/**'],
    patterns: ['electron', 'node:*', '@picreation/*', '!@picreation/plugin-api'],
    builtins: true,
    message: 'plugin-api is the public plugin contract: it imports no workspace package, Node or Electron.',
  },
  {
    files: ['packages/core/**'],
    patterns: ['electron', 'node:*', '@picreation/*', '!@picreation/core', '!@picreation/plugin-api'],
    builtins: true,
    message: 'core is pure TypeScript: no Electron, no Node, and no workspace package except plugin-api.',
  },
  {
    files: ['plugins/**'],
    patterns: ['electron', '@picreation/*', '!@picreation/plugin-api', '!@picreation/starry'],
    message: 'Plugins use only the public API: @picreation/plugin-api, and @picreation/starry for UI.',
  },
  {
    files: ['apps/desktop/src/renderer/**'],
    patterns: ['electron'],
    regex: '^(\\.\\./)+(main|plugin-host)(/|$)',
    message: 'The renderer reaches other processes only through the preload bridge.',
  },
]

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
    files: ['**/*.test.{ts,tsx}'],
    plugins: { vitest },
    rules: {
      'vitest/expect-expect': 'error',
      'vitest/no-identical-title': 'error',
      'vitest/no-conditional-expect': 'error',
      'vitest/no-focused-tests': 'error',
    },
  },
  ...boundaries.map(({ files, patterns, builtins, regex, message }) => ({
    files,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: builtins ? builtinModules.map((name) => ({ name, message })) : [],
          patterns: [{ group: patterns, message }, ...(regex ? [{ regex, message }] : [])],
        },
      ],
    },
  })),
)
