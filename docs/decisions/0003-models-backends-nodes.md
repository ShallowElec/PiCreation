---
status: proposed
date: 2026-11-22
---

# ADR-0003: Models, backends and nodes are separate layers

## Context and problem statement

The same image model can run in several places: MOSS-Image on our C++ engine (mossimage.cpp), on PyTorch/diffusers when the engine lacks a feature or a GPU, or behind a remote API. Remote-only models (Qwen image editing, GPT Image) run nowhere else. A model's controls differ by model (bbox layout for MOSS and Noob2, none for SDXL) and sometimes by backend (an API may expose fewer controls than the engine). MossStudio hard-coded one engine and learned that GPU and model rules belong to the engine's own answer (`hello`), not the app. The question: how do the canvas, the agent and the scheduler see models and where they run?

## Decision drivers

- A person picks a model, not a process. Where it runs is a preference with a sensible default.
- The UI and the agent must show exactly the controls that will work, with a reason when one does not.
- Adding a model or backend must not touch core code: it is a plugin.
- No silent switch from a free local run to a paid remote one.
- Every result records where and how it was made.

## Considered options

1. One "provider" abstraction per model+backend pair (as most canvas apps do).
2. Three layers: **model** descriptors, **backend** adapters, and **node types**, joined at run time by a resolver.

## Decision outcome

Chosen option: 2. Option 1 multiplies entries (MOSS-on-engine, MOSS-on-diffusers, MOSS-on-API) and duplicates each model's control definitions.

1. **Model descriptor** (from a plugin manifest): id, family, the operations it supports (`generate`, `edit`, `inpaint`, `upscale`, …), its controls (`layoutBoxes`, `regionPrompts`, `referenceImages` with a maximum, `mask`, `lora`), and parameter constraints (resolutions, steps, guidance).
2. **Backend adapter** (from a plugin): id, kind (`native`, `python`, `remote`), the models it can run, and a `probe()` that reports at run time which operations and controls it actually supports, its health and its devices. Remote backends also give a cost estimate per job.
3. **Effective capability** = what the model declares ∩ what the chosen backend's probe reports. The node inspector and the agent's tool schema are generated from it. A control outside it is hidden or disabled with the reason.
4. **Resolution.** A generation node stores the model and, optionally, a pinned backend. Otherwise the resolver takes the person's preference order for that model and picks the first healthy backend that supports the requested operation and controls, with one limit: automatic fallback never crosses from a free backend to a paid one. A paid backend runs only when it is the node's pin or the first entry in the preference list. When every free candidate fails, the run fails with the reason and offers the paid backend as an explicit choice.
5. **Job contract** (in `plugin-api`): `submit(JobSpec)` streams `accepted`, `progress`, `preview`, `result` and `failed` events; `cancel(jobId)` ends it. `JobSpec` is backend-neutral: model, operation, parameters, seed, inputs as artifact references.
6. **Scheduling** (in `core`): one queue per local device (serial unless the backend declares more), a concurrency and rate limit per remote backend, interactive runs before batch runs, a timeout on every job.
7. **Provenance.** Each result records plugin and version, model, backend and engine version, parameters, seed and input artifact hashes ([ADR-0007](0007-project-document-and-assets.md)).
8. **Engine facts stay in the engine.** The C++ engine's protocol and capability list live in the mossimage.cpp repository; its adapter maps the engine's answer to effective capabilities and links there.

### Consequences

- Good: a new model on an existing backend is a manifest entry; a new backend for existing models is an adapter.
- Good: the agent cannot ask for a control that will not work, because its tool schema comes from effective capability.
- Bad: `probe()` must be cheap and cached; the resolver needs clear UI when the preferred backend is unhealthy.
- Bad: the same model on two backends can give different images for the same seed; provenance records the backend so this stays explainable.

### Open questions

- Which models need a Python/diffusers fallback at first, and how its environment ships ([ADR-0004](0004-plugin-packages-and-manifest.md)).
- Remote GPU hosts over SSH or LAN (MossStudio had them): a backend kind of its own, or a transport under `native`.

## More information

- [Glossary](../reference/glossary.md) for the terms model, backend, node type, effective capability.
- MossStudio `docs/reference/coding-standards.md` §3: "Ask the engine what it supports."
