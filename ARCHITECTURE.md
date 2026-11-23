# Architecture

English | [简体中文](ARCHITECTURE.zh-CN.md)

What is built so far. The design decisions, including the parts not built yet, are in [issue #13](https://github.com/ShallowElec/PiCreation/issues/13).

## Workspace

A pnpm workspace with three kinds of package: `apps/*`, `packages/*` and `plugins/*`.

| Path | Package | Holds |
| --- | --- | --- |
| `apps/desktop` | `@picreation/desktop` | The Electron app. The main process opens one sandboxed window; the renderer (React) draws Starry's star field. No preload or IPC yet. |
| `packages/starry` | `@picreation/starry` | The UI kit: tokens, motion, the star field and the noise veil. Framework-free TypeScript. |

## Package boundaries

`eslint.config.mjs` fails a package import that crosses these lines; relative paths into another package are left to review. The rules already cover packages that do not exist yet, so they hold from their first file.

| Code in | May import |
| --- | --- |
| `packages/starry` | No other workspace package, no Electron |
| `packages/plugin-api` | No workspace package, no Node, no Electron |
| `packages/core` | `@picreation/plugin-api` only; no Node, no Electron |
| `plugins/*` | `@picreation/plugin-api`, and `@picreation/starry` for UI |
| `apps/desktop/src/renderer` | No Electron, no Node, no main-process or plugin-host code |

## Toolchain

Node and pnpm versions are pinned in `.nvmrc` and `package.json`. TypeScript stays on 6.0 because typescript-eslint does not support 7 yet. ESLint finds bugs and enforces the boundaries above, Prettier formats, Vitest runs tests next to their source, knip reports unused code and dependencies, jscpd reports duplicated code. electron-vite builds the app, and Playwright drives the built app in E2E tests; `apps/desktop/e2e/run.mjs` runs them under xvfb on Linux, so no window opens on the desktop there.
