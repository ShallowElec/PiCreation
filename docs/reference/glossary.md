---
status: proposed
last-verified: 2026-11-22 (b7ff63d)
code: packages/core/, packages/plugin-api/
---

# Glossary

The terms code, docs and reviews use, each with one meaning. Chinese UI names are added when the UI that shows them is built; until then the code identifier is the name.

| Term | Code identifier | Meaning |
| --- | --- | --- |
| Project | `Project` | A folder with one document and its assets ([ADR-0007](../decisions/0007-project-document-and-assets.md)). |
| Document | `ProjectDocument` | The nodes, edges and groups of a project, in `project.json`. Changed only by commands. |
| Canvas | | The infinite surface in the UI that shows a document. Viewport and selection are not part of the document. |
| Node | `Node` | One element on the canvas: an input, a generation, an edit, a text, a layout. Has typed ports and parameters. |
| Node type | `NodeType` | What a kind of node is: its ports, parameter schema and behaviour. Contributed by a plugin or the core. |
| Port | `Port` | A typed input or output of a node (`image`, `mask`, `text`, `layout`, …). Edges connect compatible ports. |
| Edge | `Edge` | A connection from an output port to an input port. |
| Run | `Run` | One execution of a node: status, output artifacts, provenance. A node keeps all its runs as versions. |
| Current run | `currentRunId` | The run whose outputs a node passes downstream. |
| Artifact | `Artifact` | A file in the project's assets, named by its SHA-256 hash, with a metadata file. |
| Provenance | `Provenance` | How a run was made: plugin, node type, model, backend, engine version, parameters, seed, input hashes, actor, time. |
| Run key | `runKey` | The hash that decides whether a node is stale. |
| Model | `ModelDescriptor` | An image model as declared in a plugin manifest: operations, controls, parameter constraints. |
| Backend | `BackendAdapter` | A way to run models: `native` (our C++ engine), `python` (diffusers and similar), `remote` (an API). |
| Probe | `probe()` | A backend's run-time answer about what it supports, its health and its devices. |
| Effective capability | `EffectiveCapability` | What a model can do on the chosen backend: the model's declaration intersected with the backend's probe. |
| Resolver | | The core logic that picks a backend for a run. |
| Job | `JobSpec` | A backend-neutral request to run one operation, created by `node.run` and handed to a backend through the scheduler. |
| Scheduler | | The queues that order jobs per device or remote backend. |
| Plugin | | A package with a manifest that contributes models, backends, node types, commands, skills and settings ([ADR-0004](../decisions/0004-plugin-packages-and-manifest.md)). |
| Manifest | `picreation-plugin.json` | A plugin's declaration of what it contributes and which permissions it needs. |
| Plugin host | | The utility process that runs plugin code. |
| Command | `Command` | The only way to change a document: id, argument schema, handler, effect class, undo ([ADR-0005](../decisions/0005-one-command-layer.md)). |
| Effect class | `effect` | `read`, `edit`, `run` or `destructive`; the policy decides per actor what each may do without asking. |
| Actor | `Actor` | Who issued a command: `user`, `agent:<session>`, `external:<client>`, or `system` for the app's own bookkeeping (recording a finished job). |
| Agent | | The built-in main agent ([ADR-0006](../decisions/0006-built-in-agent.md)). An external agent is an MCP client, not "the agent". |
| Skill | | A Markdown file that teaches the agent a task, loaded on demand. |
| Knowledge base | | Memory, prompt libraries (法典) and reference sets stored as files the person and the agent can read and edit. |
| Dock | | The panel container of the shell; any panel (agent, assets, queue, history) can live in it. |
| Inspector | | The panel that shows the selected node's parameters, generated from its schema and effective capability. |
