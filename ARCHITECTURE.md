# Architecture

English | [简体中文](ARCHITECTURE.zh-CN.md)

What is built so far. The design decisions, including the parts not built yet, are in [issue #13](https://github.com/ShallowElec/PiCreation/issues/13).

## Workspace

A pnpm workspace with three kinds of package: `apps/*`, `packages/*` and `plugins/*`.

| Path | Package | Holds |
| --- | --- | --- |
| `apps/desktop` | `@picreation/desktop` | The Electron app. Main opens one sandboxed window, holds the open project and its command bus, runs pictures, and starts the plugin host. The preload bridge (`src/preload/`) is the page's only way to main. The renderer (React) is the canvas. |
| `packages/core` | `@picreation/core` | The project document, the command bus every change goes through, and undo. Pure TypeScript; main runs it. |
| `packages/plugin-api` | `@picreation/plugin-api` | The plugin contract: the manifest format and its validation, the plugin-api version, and the context a plugin's `activate` receives. |
| `packages/starry` | `@picreation/starry` | The UI kit: tokens, motion, the star field and the noise veil. Framework-free TypeScript. |

## Document and commands

The project document holds `nodes` and `edges`, each a map keyed by id (`packages/core/src/document.ts`). It changes only through `CommandBus.execute`, which takes a command id, its arguments, the actor (`user`, `agent:<session>`, `external:<client>` or `system`), an optional agent turn and an optional base revision. The bus validates the arguments against the command's zod schema, refuses a write whose base revision is not the current one, runs the command on a copy of its arguments in a transaction, and broadcasts the records that changed with their values before and after. The document, its tables and its records are frozen, and so are the change lists in broadcasts and history. A command that throws `CommandError` changes nothing. Broadcasts reach subscribers in revision order, also when a subscriber runs a command, and an error a subscriber throws goes to the bus's `onListenerError`, not to the command's caller, since the change is already made. The built-in commands are `node.create`, `node.move`, `node.setParams`, `node.delete` (which removes the node's edges too), `edge.connect` and `edge.disconnect`.

Undo is one timeline for every actor, and `undo` and `redo` take a base revision like `execute`. Consecutive commands from one agent turn are one step; a person's edit, undo or redo in between ends the turn. Commands from `system` are never undo steps. Undo and redo put a value back only while it still holds what the step gave it, comparing objects such as `params` key by key, so a later write by someone else survives; a step with nothing left to take back is dropped, an edge whose node is gone stays gone, and taking back a node's creation also removes edges others connected to it since.

## Projects, pictures and runs

A project is a folder: `project.json` holds its name and document, `assets/` every picture under the SHA-256 of its bytes (`apps/desktop/src/main/project.ts`). Main opens the project used last, else `Documents/PiCreation/未命名项目`; `PICREATION_HOME` moves projects and preferences elsewhere. The page sends commands to main's bus through the preload bridge and keeps a copy of the document from main's broadcasts (`src/renderer/store.ts`); main saves the project after every change.

Every node is a picture (`type: "image"`, `src/shared/image.ts`). Its params hold a name; the recipe (description, what must not appear, model, tier, LoRAs, sampler, scheduler, steps, CFG, VAE, CLIP skip, seed, size, count), or `null` for an imported picture; every run's results with the recipe and input pictures each was made from; the current result; and its width on the canvas. An edge feeds its source's current picture into its target as a reference, the picture to redraw or the layout to follow (`to.port` is `reference`, `init` or `control`). Main checks a picture's params before every change to them, and `image.setRecipe` changes only the recipe fields it is given. Being out of date is worked out, not stored: the current result was made from a different recipe or different input pictures than the node has now.

The run queue (`src/main/runs.ts`) runs one picture at a time in the order asked, with the recipe and inputs the picture had when queued. A finished run's pictures are added by a `system` command, so undo takes back the edits around a run but never the run on its own. The only backend is a mock (`src/main/backend.ts`) that paints a scene from words in the description and from the parameters; `PICREATION_MOCK_STEP_MS` sets how long a step pretends to take.

The canvas (`src/renderer/canvas/`) is DOM moved by one CSS transform, the camera. A selected picture, and a new one before it is made, has a recipe bar under it with the settings most runs need. Opening a picture tilts the same camera into 3D and stacks cards the picture's size under it, one for each group of rarely touched settings (sampling, LoRA, model, inputs), each saying only what it holds. The camera faces one card at a time, and the panel beside the stack edits that card's settings.

## Plugins

Once the window has loaded, the main process reads `<folder>/<plugin>/manifest.json` from the workspace's `plugins/` folder and from every folder in `PICREATION_PLUGIN_DIRS` (separated like `PATH`). A manifest has `schemaVersion`, an `id` of the form `publisher.name`, a `version`, a `name`, the plugin-api caret range it needs under `engines`, and optionally a `host` entry inside the plugin folder (`packages/plugin-api/src/manifest.ts`). Linked plugin folders count; a host entry that a link takes outside its plugin folder does not. A manifest that is unreadable, invalid, needs another plugin-api version, or reuses an id, or whose host entry is missing, is skipped with its reason in the log.

The plugins' host entries run in one plugin host process (an Electron utility process, `apps/desktop/src/plugin-host/`). It imports each entry and calls its `activate(context)` in turn; an entry that throws, or whose loading and `activate` do not settle within 10 s, is reported and the next one still runs. A synchronous endless loop still stalls the host. Host entries are TypeScript run through Node's type stripping, so only erasable syntax is allowed (`erasableSyntaxOnly` in `tsconfig.base.json`). When the host process exits unexpectedly, main restarts it up to 3 times, then leaves it stopped; a plugin that was activating during two of those crashes stays off from then on, so the others still activate. The blame goes by timing, so a plugin that crashes the host after its own activation can get another plugin a strike. Each strike uses one of the 3 restarts, so two plugins that both crash while activating use them all up and the host stays stopped. The window keeps working either way.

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
