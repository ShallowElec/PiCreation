---
status: current
last-verified: 2026-11-22 (b7ff63d)
code: docs/
---

# PiCreation docs

Developer documentation for PiCreation, a local-first AI image workbench (Electron, TypeScript, plugins for models and backends, a built-in agent). There is no code yet: the architecture is a set of proposed ADRs. Developer docs are English; user guides and UI text are Chinese. Agents read [AGENTS.md](../AGENTS.md), which points at the same docs.

## I want to...

| Goal | Read |
| --- | --- |
| Contribute: before you start, PR size, review, AI-assisted work | [CONTRIBUTING.md](../CONTRIBUTING.md) |
| Know the rules a reviewer applies to code | [reference/coding-standards.md](reference/coding-standards.md) |
| Write or change a doc | [reference/documentation-guidelines.md](reference/documentation-guidelines.md), [reference/glossary.md](reference/glossary.md) |

## I want to understand...

| Topic | Read |
| --- | --- |
| How the app is meant to fit together, and what is still open | [explanation/architecture.md](explanation/architecture.md) |
| What other node canvases do well | [records/2026-11-22-competitor-survey.md](records/2026-11-22-competitor-survey.md) |

## I want to look up...

| Thing | Read |
| --- | --- |
| A term | [reference/glossary.md](reference/glossary.md) |
| The engine protocol and what the C++ engine supports | The [mossimage.cpp repository](https://github.com/mossimage-cpp/mossimage.cpp); this repo links it and does not copy it |

## I want to see why we decided...

Decisions are ADRs in [decisions/](decisions/README.md), one per choice, never edited after acceptance.

| Decision | ADR |
| --- | --- |
| How these docs are organised | [0001](decisions/0001-documentation-structure-and-language.md) |
| Stack, packages and processes | [0002](decisions/0002-electron-typescript-monorepo.md) |
| Models, backends and nodes | [0003](decisions/0003-models-backends-nodes.md) |
| Plugins | [0004](decisions/0004-plugin-packages-and-manifest.md) |
| One command layer | [0005](decisions/0005-one-command-layer.md) |
| The built-in agent | [0006](decisions/0006-built-in-agent.md) |
| Project files and versions | [0007](decisions/0007-project-document-and-assets.md) |

## Records

[records/](records/) holds dated snapshots (audits, benchmarks, surveys). They are never updated; the newest one on a topic is the one to read.
