# AGENTS.md

Instructions for every coding agent working in this repository (Claude Code, Codex, Cursor, Copilot, Gemini and others). `CLAUDE.md` imports this file; do not add rules there. Humans read [CONTRIBUTING.md](CONTRIBUTING.md) for the long form; this file keeps only what an agent must know before its first edit. Keep the two in step when a rule changes.

## What this is

PiCreation is a local-first AI image workbench: an Electron desktop app with an infinite canvas of nodes, where image models run through pluggable backends (our own C++ engine, Python/diffusers, or remote APIs) and a built-in agent can do everything a person can do on the canvas. UI text is Chinese; code, comments, commits and developer docs are English.

## State of the repository

There is no application code yet. The architecture is a set of **proposed** ADRs in [docs/decisions/](docs/decisions/README.md), summarised in [docs/explanation/architecture.md](docs/explanation/architecture.md). The first code PR is the scaffold described in [ADR-0002](docs/decisions/0002-electron-typescript-monorepo.md).

- Do not invent a toolchain, folder layout or abstraction that the ADRs do not describe. The scaffold's toolchain is settled in ADR-0002 (Stack). If another decision you need is missing or listed as open, stop and ask; do not decide it inside a code PR.
- The commands below are the contract the scaffold PR must provide. Until it merges they do not exist. The scaffold PR updates this section to match what it built.

## Commands (provided by the scaffold PR)

```bash
pnpm install
pnpm dev             # the app in development mode
pnpm build           # production build; E2E runs against it
pnpm lint            # ESLint: bug-finding rules and package boundaries only
pnpm format:check    # Prettier; `pnpm format` fixes
pnpm typecheck       # tsc over every package
pnpm test:unit       # Vitest; one file: pnpm test:unit -- <path>
pnpm test:e2e        # Electron E2E; under xvfb-run on Linux. Fake backend plugin from slice 3
```

## Project map (planned, ADR-0002)

| Path | What lives there |
| --- | --- |
| `apps/desktop/` | Electron app: `src/main/`, `src/preload/`, `src/renderer/` |
| `packages/core/` | Pure TypeScript: document model, command registry, capability resolution, scheduler logic. No Electron, Node or DOM imports |
| `packages/plugin-api/` | The public, semver-versioned API that plugins import. Nothing else |
| `packages/agent/` | The built-in agent loop, tool generation from commands, skill loading |
| `packages/ui/` | Shared UI primitives |
| `plugins/` | Built-in plugins (MOSS, Noob2, OpenAI-compatible API, fake backend). From this repository they import only `@picreation/plugin-api` |
| `tools/` | Developer scripts, the fake engine |
| `docs/` | Developer docs. `docs/README.md` is the index; `docs/decisions/` the ADRs |

## Before you change anything

- Any change: [CONTRIBUTING.md](CONTRIBUTING.md).
- Code: [docs/reference/coding-standards.md](docs/reference/coding-standards.md).
- Architecture: [docs/explanation/architecture.md](docs/explanation/architecture.md) and the ADR for the area you touch.
- Docs: [docs/reference/documentation-guidelines.md](docs/reference/documentation-guidelines.md). Terms: [docs/reference/glossary.md](docs/reference/glossary.md).
- Engine protocol and capabilities: the [mossimage.cpp repository](https://github.com/mossimage-cpp/mossimage.cpp). Link engine facts; do not copy them here.

## Rules

### Architecture invariants

These are the rules agents break most often. A PR that breaks one is sent back.

- Every change to a project document goes through a command in the command registry ([ADR-0005](docs/decisions/0005-one-command-layer.md)). The UI, the built-in agent, plugins and MCP clients never mutate state directly.
- Generation happens only by running a node (`node.run`). Backends are never exposed as agent tools or called from the renderer.
- Ask a backend what it supports at run time; never hard-code model, GPU or version rules outside a plugin manifest ([ADR-0003](docs/decisions/0003-models-backends-nodes.md)).
- `packages/core` imports no `electron`, `node:*` or DOM API. Plugins import no workspace package except `@picreation/plugin-api`.
- Every spawned process has an owner that ends it; every request to a process or the network has a timeout.
- A schema is the single source of a contract: zod inside the repository, with types inferred by `z.infer`; JSON Schema for what plugins declare ([ADR-0004](docs/decisions/0004-plugin-packages-and-manifest.md)). Never write a type a second time.

### Scope and size

- One PR, one change. Refactors, renames, reformatting, dependency updates and unrelated fixes are separate PRs.
- Aim for ≤ 400 source lines for a fix and ≤ 800 for a feature slice. CI warns above 800 and fails above 1,500 source lines or 3,000 in all. Never add or ask for the `large-change` label.
- Work that will not fit: stop and propose a slicing plan (an issue; an ADR for architecture). Land slices one at a time, each working on its own, unfinished parts behind a setting that is off by default.
- Do not stack PRs. Wait for the base to merge, then branch from `main`.
- Do not add a dependency, a new abstraction or layer, or change a default value or a public contract (`plugin-api`, command schemas, the project file format) unless an issue agreed it first; a breaking change to `plugin-api` or the project file format also needs an ADR. Link it in the PR.

### Honesty

- Never say a check passed unless you ran it in this checkout. Report the command and the result. If you could not run something, say so.
- Never weaken, skip or delete a test or assertion to make it pass. Find out why it changed.
- No `.only`, `.skip`, `TODO`, `FIXME`, commented-out code, placeholder tests or debug output in the diff. CI rejects the first four; reviewers catch the rest.
- No AI attribution anywhere: no `Co-Authored-By` for a tool, no `Assisted-by`, no "Generated with" lines. The human contributor is the author. `.claude/settings.json` turns Claude Code's attribution off; configure other tools the same way.
- PR descriptions are short and factual: what, why, how it was verified, where to start reading. No filler, no restating the diff.

### Code and tests

- TypeScript `strict`. Prettier owns formatting; ESLint finds bugs and enforces boundaries. Do not add style rules or disable a rule inline without a comment saying why.
- Comments say why, not what.
- New behaviour gets a unit test. A bug fix comes with a test that fails without the fix. UI behaviour also gets an E2E assertion.
- Unit tests and E2E never need a GPU, a real engine or the network: use the fake backend plugin.
- E2E never opens a window on someone's desktop: on Linux it runs under `xvfb-run`; elsewhere run it in CI or a separate session.

### Git and PRs

- Branch names: `feat/`, `fix/`, `refactor/`, `docs/`, `chore/`, `ci/`, `test/`, `perf/`.
- Conventional Commits in English (`fix(canvas): keep the selection after undo`). PRs are squash-merged; CI rejects a title that is not a Conventional Commit.
- Never push to `main`. Do not merge or tag unless asked.
- Fill in the PR template completely.

### Docs

- Developer docs are English; UI text is Chinese.
- Every doc outside `docs/archive/` starts with the front matter from the documentation guidelines. Set `last-verified` only after comparing the whole doc to the code.
- Draft ADRs as `status: proposed` only. Never edit an accepted ADR; supersede it.
- Do not create status, roadmap, summary or report files. Findings go in the PR description.

## Finishing checklist

1. `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test:unit` pass (once the scaffold exists).
2. UI changed: `pnpm build && pnpm test:e2e` pass, light and dark checked.
3. Docs touched by the change are updated in the same PR (the table in the documentation guidelines §7).
4. The diff has no `.only`, `.skip`, TODO stubs, debug output or attribution lines.
5. The PR description says what you verified and how, and what you did not verify.

## Do not

- Push to `main`; merge or tag without being asked.
- Mark an ADR accepted, or edit one that is.
- Edit `docs/archive/` or a record in `docs/records/` after it merged.
- Commit model weights, `.env` files, API keys, user data or anything `.gitignore` lists.
- Run E2E with a visible window.
