---
status: proposed
date: 2026-11-22
---

# ADR-0004: Plugin packages with a declarative manifest

## Context and problem statement

New models arrive every few months (Noob2 now, MOSS Anima and Edit next year), each with its own controls, binaries and sometimes a Python stack. The team wants to add them in parallel without touching the core, and asked for a system shaped like VS Code's extensions: a registry, logic, bundled binaries, isolation, updates and hot restart. The question: what is a plugin, what can it contribute, and how far is it isolated?

## Decision drivers

- The app must know what a plugin offers without running it: models, backends, node types, commands, skills, settings.
- Node UIs must be reachable by the agent with the same parameters a person sets ([ADR-0005](0005-one-command-layer.md)).
- A plugin's native binaries and Python environment are installed, owned and removed by the app, never by hand.
- Built-in plugins and later third-party plugins use the same API.
- Developers iterate on a plugin without restarting the app.

## Considered options

1. Plugins as code inside the app, registered by imports.
2. Packages with a declarative manifest, code in a plugin host process, UI from declarations only at first.
3. As 2, with plugin-provided React components in the renderer from the start.

## Decision outcome

Chosen option: 2. Option 1 is not a plugin system. Option 3 puts third-party code into the renderer and makes every custom widget a place where the agent cannot follow.

1. **Package.** A folder or archive with `picreation-plugin.json`, a JavaScript entry built against `@picreation/plugin-api`, optional `skills/*.md`, optional per-platform binaries under `bin/<platform>-<arch>/` with checksums in the manifest, and an optional `python/` project with a `uv.lock`.
2. **Manifest.** A JSON file: `id` (`publisher.name`), `version`, `engines.picreation` (a semver range of the API), `main`, `activationEvents`, `contributes` (`models`, `backends`, `nodeTypes`, `commands`, `skills`, `settings`), and `permissions` (network hosts, binaries it may spawn, Python, file access beyond the project). Main validates it against a zod schema exported by `plugin-api`, without running plugin code.
3. **Schemas in plugins are data.** Parameter schemas, model controls and command arguments that a plugin declares are JSON Schema (a documented subset), because they are read from the manifest, cross from the plugin host to main, the renderer and the agent host, and become agent tool schemas unchanged. `plugin-api` offers helpers to write them with zod and convert them at build time.
4. **Node UI is declarative.** A node type declares typed ports and a parameter schema with widget hints. `core` and `packages/ui` provide the widgets: prompt editor, number and choice fields, image and mask inputs, bbox layout editor, region list, LoRA picker. Every widget edits a parameter through a command, so the agent can do the same. Custom plugin UI (a sandboxed webview, VS Code style) is a later decision.
5. **Lifecycle.** Discover (built-in `plugins/` and the user plugin folder), validate the manifest, activate lazily on its events, deactivate on unload. A plugin that fails validation is listed with the reason and not loaded.
6. **Isolation.** All plugin code runs in one plugin host process. A crash restarts the host and fails the affected jobs; the window and the document are untouched. This is fault isolation, not a security sandbox: installing a third-party plugin means trusting its code, and the UI says so.
7. **Processes and environments.** A plugin asks main to spawn only the binaries its manifest declares; main's supervisor owns and ends them. A Python backend gets its own environment, created by `uv` from the plugin's lock file under the data root. System Python is never used.
8. **Development and updates.** `pnpm dev` watches plugin sources and restarts the plugin host on change. Updates install side by side by version, switch on restart, and keep the previous version for rollback.
9. **API discipline.** `plugin-api` follows semver. Any change to it needs an agreed issue; a breaking change also needs an ADR and a major version. Built-in plugins import nothing else, and lint enforces it.

### Consequences

- Good: models land in parallel as separate plugin packages once the API and the first plugin exist.
- Good: the manifest gives the agent, the inspector and the settings screen one description to work from.
- Bad: declarative UI limits what a node can show until custom UI is decided; widgets that several models need are built in `packages/ui`.
- Bad: one plugin host means one misbehaving plugin can stall others; per-plugin hosts are possible later without changing the API.

### Open questions

- Distribution of third-party plugins: a registry, Git URLs, or files only.
- Custom node UI through webviews: when, and which message API.
- Shipping `uv` itself, and offline installs of Python environments.

## More information

- VS Code extension manifest and activation events: <https://code.visualstudio.com/api/references/extension-manifest>.
- ComfyUI custom nodes and its node registry are the counter-example: Python code in the server process, no declared capabilities.
