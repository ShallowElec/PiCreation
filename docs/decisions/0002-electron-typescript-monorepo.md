---
status: proposed
date: 2026-11-22
---

# ADR-0002: Electron, TypeScript and a pnpm monorepo with a pure core

## Context and problem statement

PiCreation replaces MossStudio's one-model workbench with a canvas where models, backends and nodes come from plugins and an agent drives the same canvas as a person. The team agreed on Electron and decided not to reuse MossStudio's code. Most code will be written with coding agents, so the layout itself has to keep agent-written code inside clear boundaries and testable without a GPU. The question: which stack, which packages, and which processes?

## Decision drivers

- Electron was agreed: a mature desktop shell, one language across UI and services, and the team's experience from MossStudio. Tauri was rejected in the same discussion.
- The rules that matter most (document state, commands, capability resolution, scheduling) must be testable as plain functions, without Electron, a GPU or the network.
- Plugins must not reach into app internals; they get one versioned API.
- A crash or hang in a plugin, a backend or the agent must not take down the window or lose the document.
- Package boundaries are enforced by lint, not by convention.

## Considered options

1. One Electron package with folders, as in MossStudio.
2. A pnpm monorepo: the Electron app, a pure `core`, a public `plugin-api`, an `agent` package, a `ui` package, and built-in plugins as separate packages.
3. A separate local server (HTTP) with the UI as a web app inside Electron.

## Decision outcome

Chosen option: 2. Option 1 lets every file import every other file; MossStudio needed lint rules to undo that afterwards. Option 3 adds a network surface and a second lifecycle for no gain on one machine.

**Stack.** Enough for the scaffold PR to start without another decision:

| Concern | Choice |
| --- | --- |
| Language | TypeScript `strict` everywhere; React in the renderer |
| Contracts | zod for contracts inside this repository (IPC, settings, the project file); types inferred with `z.infer`. Plugin-facing schemas that must cross processes or be read without running code are JSON Schema ([ADR-0004](0004-plugin-packages-and-manifest.md)) |
| Workspace | pnpm workspaces; `packageManager` pins pnpm (corepack); the current Node LTS pinned in `.nvmrc` and `engines` |
| Build and dev | electron-vite for main, preload and renderer; utility process entries built as extra main entries. Workspace packages are consumed as TypeScript source, not prebuilt |
| Typecheck | `tsc -b` over TypeScript project references, one per package and per Electron target |
| Lint and format | ESLint with type-aware bug rules and `no-restricted-imports` for the boundaries below; Prettier owns formatting |
| Tests | Vitest for unit tests; Playwright driving Electron for E2E, run under `xvfb-run` on Linux and in CI |
| IPC | Renderer to main: `invoke`/`on` through the preload bridge, one channel registry with a schema per channel. Main to utility processes: a typed request/response and event RPC over `MessagePort` |
| Data root | Electron `userData`; `.dev-data/` at the repository root in development; overridable with `PICREATION_DATA` |
| Packaging and updates | Not part of the scaffold; an open question below |

**Packages.**

| Package | Holds | May import |
| --- | --- | --- |
| `packages/core` | Document model, command registry and handlers, capability resolution, scheduler logic, provenance and cache keys | `zod` and pure libraries; no `electron`, `node:*` or DOM |
| `packages/plugin-api` | Types and helpers plugins use: manifest schema, backend and node contracts, job events | `zod` only |
| `packages/agent` | Agent loop, tool generation from the command registry, skill loading, LLM provider adapters | `core`, `plugin-api` types |
| `packages/ui` | UI primitives and the design tokens | React and the chosen UI library |
| `apps/desktop` | Electron `main`, `preload`, `renderer`, and the utility process entries | everything above |
| `plugins/*` | Built-in plugins: MOSS, Noob2, an OpenAI-compatible API backend, a fake backend for tests | `@picreation/plugin-api` and no other workspace package; third-party npm packages bundled into the plugin's entry, under the dependency rules |

**Processes.**

| Process | Role |
| --- | --- |
| Main | Lifecycle and windows; IPC; the document authority and command bus; job scheduler; supervisor that spawns and owns every child process; settings and encrypted credentials. |
| Renderer | The shell: dock layout, canvas, inspectors, panels. Holds a replica of the document, sends commands, applies patches. Reaches main only through the preload bridge. |
| Plugin host (`utilityProcess`) | Runs plugin code: activation, backend adapters (including remote API calls), node logic. Talks to main over a typed RPC defined by `plugin-api`. |
| Agent host (`utilityProcess`) | The built-in agent loop and LLM calls. Calls commands in main like any other actor. |
| Backend processes | The C++ engine servers and Python workers. Declared by plugins, spawned and owned by main's supervisor. |

### Consequences

- Good: `core` is where most logic lives and is fully unit-testable; agents get fast feedback without a GPU.
- Good: a plugin or agent crash restarts its host; main keeps the document and fails the affected jobs cleanly.
- Good: built-in plugins use the public API, so the API is exercised before anyone outside the team uses it.
- Bad: more packages and RPC boundaries than a single app; the scaffold must make the dev loop (`pnpm dev`) restart hosts quickly.
- Bad: main is the bottleneck for document changes; heavy work (image decoding, thumbnails, hashing) must go to workers, never main's event loop.

### Open questions (each becomes an issue)

- The UI component library and design system.
- The canvas engine: a node-graph library (such as React Flow) or a custom canvas (DOM, or WebGL for many large images).
- The dock layout library.
- Installer, packaging and updates: reuse MossStudio's launcher and signed update feed, or another packager.

None of these blocks the scaffold; they block the slices that build the shell and the canvas.

## More information

- [Architecture overview](../explanation/architecture.md) for how the pieces fit.
- MossStudio `docs/reference/coding-standards.md`, sections 1 and 3, for the process boundary and child process rules this design keeps.
