---
status: proposed
date: 2026-11-22
---

# ADR-0007: Project document, node versions and content-addressed assets

## Context and problem statement

The canvas holds nodes whose results feed other nodes as references and masks, and every run of a node should stay available instead of overwriting the last one. Commercial canvases (FLORA, Magnific Spaces, Figma Weave, Lovart) all keep versions and branches, and Krea reruns only what an edit made stale. The question: how is a project stored, how are versions and their provenance kept, and how do we know what needs to run again?

## Decision drivers

- Never lose a result: an edit creates a version, the original stays.
- Every result can say how it was made, well enough to reproduce it on the same backend.
- Rerun only what changed downstream.
- Files people can back up, move and inspect; old projects open forever.
- Writes survive a crash.

## Considered options

1. One SQLite database per project.
2. A JSON document per project plus content-addressed asset files with per-asset metadata.
3. A single global database for all projects and assets.

## Decision outcome

Chosen option: 2 for the project; a global library index (SQLite or similar) may come later and only as a cache rebuilt from the files.

1. **Layout.** A project is a folder: `project.json` (the document), `assets/<first two hex>/<sha256>.<ext>` for every image, mask or file, and `assets/<…>/<sha256>.json` with its metadata. Writes are atomic (temp file, then rename).
2. **Document.** Nodes (id, type, plugin version, parameters, position, size), edges between typed ports, groups, and a `schemaVersion`. Viewport and panel layout are not part of the document.
3. **Versions.** A node that produces output keeps a list of runs. Each run has a status, its output artifact hashes and its provenance. The node's `current` run is what its outputs carry downstream. Editing a result (inpaint, crop) creates a new run or a new node linked to the source; nothing is overwritten. Deleting runs is an explicit command.
4. **Provenance** (stored with each run and in each artifact's metadata): plugin and version, node type, model, backend and engine version, parameters, seed, input artifact hashes, actor, time.
5. **Cache and staleness.** A run's key is a hash of node type and plugin version, model, backend, parameters, seed and input hashes. A node is stale when its key differs from its current run's key. Running a node runs its stale upstream nodes first; a matching key reuses the result.
6. **Migrations.** Every change to the document format bumps `schemaVersion` and adds a migration in `core` with a test that opens a file of the old version. Old files stay readable forever.

### Consequences

- Good: results are never overwritten; provenance makes "how did I make this" answerable and seeds reproducible on the same backend.
- Good: content addressing removes duplicate files and makes cache keys cheap.
- Good: the project folder is plain files: easy to back up, diff and repair.
- Bad: a large project rewrites `project.json` on every saved change; saves are debounced, and the format may split into several files if profiling shows a need.
- Bad: assets no run references any more need a garbage-collection command.

### Open questions

- Library-wide search across projects (the index mentioned above).
- Export formats: PSD with layers, a portable project archive.

## More information

- [Competitor survey](../records/2026-11-22-competitor-survey.md) for how other canvases handle versions, branches and cached reruns.
- MossStudio `docs/reference/coding-standards.md` §4 for atomic writes and settings migrations.
