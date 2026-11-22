---
status: proposed
last-verified: 2026-11-22 (b7ff63d)
code: apps/desktop/, packages/, plugins/
---

# Architecture overview

How PiCreation is meant to fit together: an Electron app whose core owns one project document changed only through commands, with models, backends and node types supplied by plugins, and a built-in agent that works through the same commands as a person. Nothing here is built yet; each part is decided in a proposed ADR, linked below. Open questions are listed at the end and become issues.

## What the product is

A local-first image workbench in the spirit of Magnific Spaces, FLORA or Figma Weave ([survey](../records/2026-11-22-competitor-survey.md)), built for open models we run ourselves:

- An infinite canvas of nodes: generate, edit, reference images, masks, text, layout. Results drag between nodes as references and masks, and every run is kept as a version.
- Models arrive as plugins: MOSS (Image, then Anima and Edit) and Noob2 first. Older models such as SD/SDXL are not a goal; a plugin may add them.
- Each model runs where it can: our C++ engine (mossimage.cpp) first, Python/diffusers when needed, remote APIs (Qwen image editing, GPT Image) for post-processing.
- A built-in agent does anything a person can do on the canvas, visibly, with undo.
- A VS Code style shell: the canvas in the centre, the selected node's inspector on the left, a dock on the right that holds any panel (agent, assets, queue, history).

## The pieces

```mermaid
flowchart LR
  subgraph Renderer
    UI[Dock shell, canvas, inspectors]
  end
  subgraph Main
    CB[Command bus + document]
    SCH[Scheduler]
    SUP[Process supervisor]
  end
  subgraph PluginHost[Plugin host]
    PL[Plugins: models, backends, node types]
  end
  subgraph AgentHost[Agent host]
    AG[Built-in agent]
  end
  MCP[External MCP clients] -. opt-in .-> CB
  UI -- commands --> CB
  CB -- patches --> UI
  AG -- commands --> CB
  CB -- node.run --> SCH
  SCH -- JobSpec --> PL
  PL -- spawn request --> SUP
  SUP --> ENG[C++ engine / Python workers]
  PL -. remote API .-> NET[(Remote APIs)]
```

| Piece | Decided in |
| --- | --- |
| Stack, packages, processes and their boundaries | [ADR-0002](../decisions/0002-electron-typescript-monorepo.md) |
| Model descriptors, backend adapters, effective capability, the job contract, scheduling | [ADR-0003](../decisions/0003-models-backends-nodes.md) |
| Plugin packages, the manifest, declarative node UI, isolation, Python environments | [ADR-0004](../decisions/0004-plugin-packages-and-manifest.md) |
| Commands, actors, policies, undo, generated tool surfaces | [ADR-0005](../decisions/0005-one-command-layer.md) |
| The built-in agent, skills, knowledge base, external agents over MCP | [ADR-0006](../decisions/0006-built-in-agent.md) |
| Project files, node versions, provenance, cache keys, migrations | [ADR-0007](../decisions/0007-project-document-and-assets.md) |
| Documentation rules | [ADR-0001](../decisions/0001-documentation-structure-and-language.md) |

## Why it is shaped this way

**One write path.** The product promise is that the agent can do everything a person can and that the person sees it happen. If the UI and the agent had separate ways to change a project, parity and visibility would depend on everyone remembering to update both. With one command registry they are properties of the design: a tool is generated from a command, and every command's result is broadcast to the canvas.

**Generation only through nodes.** An image that did not come from a node has no place on the canvas, no provenance and no undo. Making `node.run` the only way to start a job removes the "agent drew in the background" failure entirely.

**Model, backend and node are separate.** The same MOSS model can run on our engine, on diffusers or behind an API, with different controls on each. Splitting the layers lets a person choose a model and lets a plugin author add a backend without duplicating model definitions. The inspector and the agent read the *effective* capability, so neither offers a control that will not work.

**A pure core.** Most rules live in `packages/core` as plain TypeScript. That is where agent-written code gets the fastest, most reliable feedback: unit tests without Electron, a GPU or the network.

**Declarative node UI.** If a plugin could draw arbitrary UI, every custom control would be a place the agent cannot reach. Declared parameters edited through shared widgets keep parity automatic. Custom UI can come later, sandboxed.

## A run, end to end

1. The person, or the agent, sends `node.run` for a generation node. Stale upstream nodes run first.
2. The resolver picks a backend from the node's pin or the person's preference order, checking effective capability and health. Automatic fallback never moves from a free backend to a paid one; the policy may ask before a paid run.
3. Main computes the run key, which includes the chosen backend. If the current run matches it, nothing runs.
4. The scheduler queues a `JobSpec` on that backend's queue (one per local device, a limit per remote backend).
5. The plugin host's backend adapter submits it: to the C++ engine server or a Python worker that main spawned, or to a remote API.
6. Progress and previews stream back to the canvas. When the job ends, the scheduler records it with `run.record` (actor `system`): the files are hashed into `assets/`, a new run is added to the node with its provenance, and downstream nodes become stale.

## Open questions

Each becomes an issue with an owner. None blocks the scaffold ([ADR-0002](../decisions/0002-electron-typescript-monorepo.md) settles its toolchain); the first group blocks the slices named.

| Question | Where it matters |
| --- | --- |
| UI component library and design system | `packages/ui`, every screen (slice 4) |
| Canvas engine: a node-graph library or a custom (DOM or WebGL) canvas | Performance with many large images; Figma-like interactions (slice 4) |
| Dock layout library | The shell (slice 4) |
| How the renderer loads asset images (a custom protocol, as MossStudio's `clover://`) | Slice 4 |
| How previews travel from a backend to the canvas (binary frames through main, or a shared file) | Slice 5 |
| Engine transport: main spawns the engine; does the plugin host talk to it directly over a port main hands over, or through main | Slice 6 |
| One open project at a time in main, or several | Slice 2 |
| Installer, updates and release channels: reuse MossStudio's launcher and signed feed or not | Distribution |
| Python fallback scope and shipping `uv` | ADR-0004 |
| Remote GPU hosts (SSH, LAN) | ADR-0003 |
| Custom plugin UI through webviews | ADR-0004 |
| Agent evaluation harness and memory rules | ADR-0006 |
| The repository's licence | Contributions cannot be accepted cleanly without one |

## Planned first slices

A proposed build order, each step a PR of normal size:

1. Scaffold: the monorepo, lint with boundary rules, Prettier, typecheck, Vitest, an empty Electron window with one E2E smoke test, CI build and test jobs.
2. `core`: document schema, command registry, undo, with tests.
3. `plugin-api` and the plugin host, with the fake backend plugin.
4. Canvas showing nodes and edges, driven by commands.
5. Scheduler and `node.run` against the fake backend; E2E.
6. The MOSS plugin on the C++ engine.

After step 5, node types and backends can be built in parallel.
