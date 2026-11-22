---
status: proposed
date: 2026-11-22
---

# ADR-0005: One command layer for people, the agent and external clients

## Context and problem statement

The team's main product rule is that the agent can do whatever a person can do, and does it on the canvas where the person sees it. In earlier experiments an external agent generated images through the backend directly and skipped the canvas. MossStudio ended with two tool descriptions for the same board edits (the 助手's tools and the external-agent capability registry, MossStudio ADR-0016). The question: how do the UI, the built-in agent and external clients change a project, so that parity, visibility and undo hold by construction?

## Decision drivers

- Agent parity: every person action has an agent equivalent, generated rather than maintained twice.
- Visibility: every change, whoever made it, appears on the canvas as it happens.
- One undo history, with an agent's turn undoable as one step.
- Safety: actions that spend money, delete or run long need a policy per actor.
- An audit trail of who did what.

## Considered options

1. UI changes the store directly; the agent gets a separate tool set.
2. Every change is a **command** in one registry, executed in main; UI, agent and MCP are clients of the registry.

## Decision outcome

Chosen option: 2.

1. **Command.** An id `area.verb` (`node.create`, `edge.connect`, `node.setParams`, `node.run`, `asset.import`), an argument schema, a handler, an effect class (`read`, `edit`, `run`, `destructive`) and an undo strategy. Core commands are written in `core` with zod schemas. Plugin commands declare a JSON Schema in their manifest ([ADR-0004](0004-plugin-packages-and-manifest.md)); their handler runs in the plugin host and changes the document only by calling core commands, never directly.
2. **One path.** The document changes only inside core command handlers in main. The renderer sends commands and applies the patches main broadcasts. There is no other write path, and lint keeps store mutation out of the renderer and the agent.
3. **Actors.** Each call carries its actor: `user`, `agent:<session>`, `external:<client>`, or `system` for the app's own bookkeeping. When a job finishes, the scheduler records its result through the internal command `run.record` as `system`. Internal commands are not offered to the agent or MCP. The command log records actor, arguments and result.
4. **Policy.** A table per actor and effect class decides: run, ask the person, or refuse. Defaults: the person is never asked twice for their own action; the agent asks before `destructive` actions and before `run` on a backend that costs money beyond the person's budget; external clients are off by default and ask for `run` and `destructive`.
5. **Undo.** Undo is linear in time, and the history names each step's actor. Every `edit` command is undoable. Consecutive commands from one agent turn form one undo group; a person's edit in the middle of a turn splits it, so undo never removes the person's own step together with the agent's. `run` is not undone: its result is kept as a run, and removing a run is a `destructive` command of its own. `destructive` commands are undoable while the data still exists (deleting a node keeps its assets until garbage collection). `system` steps are not undo steps.
6. **Generated surfaces.** Menus, the command palette, keyboard shortcuts, the agent's tool definitions and the MCP tool list are generated from the registry. Node parameters are edited by `node.setParams` against the node's effective capability ([ADR-0003](0003-models-backends-nodes.md)), so their schemas are always current.
7. **Generation only through nodes.** `node.run` is the only command that starts a job. Backends are not exposed to any actor. An agent that wants an image creates or reuses a node and runs it, so the result lands on the canvas with its provenance.

### Consequences

- Good: parity, visibility, undo and audit follow from the single path instead of review discipline.
- Good: one schema per action serves the UI, the agent, MCP and validation.
- Bad: every UI interaction needs a command, including small ones (moving nodes); the command bus must be cheap, and drags send one command at the end, not per frame.
- Bad: view state (viewport, selection, panel layout) is kept out of the document on purpose. The renderer reports selection and viewport to main as session state, so `read` commands and the agent's tool filter ([ADR-0006](0006-built-in-agent.md)) can see them; the agent cannot change them.

## More information

- MossStudio ADR-0016 (external agents over MCP through a capability registry) and its consequence "two tool descriptions exist for the board's core edits".
- [ADR-0006](0006-built-in-agent.md) for how the agent uses the registry.
