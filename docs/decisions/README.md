---
status: current
last-verified: 2026-11-22 (b7ff63d)
code: docs/decisions/
---

# Architecture decision records

One file per decision, numbered in the order they were taken. Numbers are never reused and files are never moved; a decision that no longer holds gets `status: superseded by ADR-NNNN`. New ADRs are drafted as `proposed`; only the maintainer sets `accepted` or `rejected`. Rules: [documentation guidelines §8](../reference/documentation-guidelines.md#8-adrs).

| ADR | Title | Status | Summary |
| --- | --- | --- | --- |
| [0001](0001-documentation-structure-and-language.md) | Documentation structure and language | proposed | MossStudio's documentation model from day one: Diátaxis folders plus decisions and records, English developer docs, Chinese user text, a verified header on every doc, MADR ADRs, `AGENTS.md` as the agent entry point. |
| [0002](0002-electron-typescript-monorepo.md) | Electron, TypeScript and a pnpm monorepo with a pure core | proposed | A pure `core`, a public `plugin-api`, `agent` and `ui` packages, built-in plugins as packages; main owns the document, plugins and the agent run in utility processes, backends are children owned by main. |
| [0003](0003-models-backends-nodes.md) | Models, backends and nodes are separate layers | proposed | Model descriptors, backend adapters with a run-time probe, and node types, joined by a resolver; effective capability drives the inspector and the agent; no silent paid fallback. |
| [0004](0004-plugin-packages-and-manifest.md) | Plugin packages with a declarative manifest | proposed | VS Code style packages: a manifest of contributions and permissions, declarative node UI, one plugin host process, binaries spawned by main, Python through `uv`, semver API. |
| [0005](0005-one-command-layer.md) | One command layer for people, the agent and external clients | proposed | Every change is a command executed in main, with actor, effect class, policy and undo; menus, agent tools and MCP are generated from the registry; only `node.run` starts a job. |
| [0006](0006-built-in-agent.md) | A built-in main agent; external agents connect as clients | proposed | Our own pi-style agent loop with generated tools, on-demand skills and a visible knowledge base; external agents use an opt-in loopback MCP server with a stricter policy. |
| [0007](0007-project-document-and-assets.md) | Project document, node versions and content-addressed assets | proposed | A project folder with `project.json` and hashed assets, runs kept as versions with provenance, cache keys for stale-only reruns, migrations for every format change. |
