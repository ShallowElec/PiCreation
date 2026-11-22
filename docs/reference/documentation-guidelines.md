---
status: current
last-verified: 2026-11-22 (b7ff63d)
code: docs/, AGENTS.md, CONTRIBUTING.md
---

# Documentation guidelines

How docs in this repository are written, placed and kept current, so that a person finds one doc per question and can trust its header. Most docs here are drafted by agents; every rule below is one a reviewer checks by reading the diff. The decision behind these rules is [ADR-0001](../decisions/0001-documentation-structure-and-language.md).

## 1. Doc types and where they live

Each doc has one type and one folder. If a draft needs two types, it is two docs.

| Type | Folder | Answers | It belongs here if... |
| --- | --- | --- | --- |
| How-to | `docs/how-to/` | "How do I do X?" | It is a numbered list of steps towards one goal. |
| Reference | `docs/reference/` | "What is X? What are the rules?" | It describes what exists, as built, and can be checked against the code line by line. Standards are reference. |
| Explanation | `docs/explanation/` | "Why is X like this?" | Deleting it would break no task and no lookup, only understanding. |
| Tutorial | `docs/tutorials/` (none yet) | "Teach me X from zero." | Write one only when a how-to has proven too hard for first-time readers. |
| Decision | `docs/decisions/` | "Why did we decide Z?" | It records one choice between alternatives, with a date (section 8). |
| Record | `docs/records/` | "What did we measure or find on date D?" | It is a snapshot: an audit, a benchmark, a survey. Never updated after it lands. |
| Archive | `docs/archive/` | Nothing current | It is superseded and kept for history. Read-only. |

`docs/README.md` is the index. The root `README.md` is the product front page for users, in Chinese. `AGENTS.md` and `CONTRIBUTING.md` are entry points that link into `docs/` and hold no fact a doc in `docs/` already holds. `CONTRIBUTING.md` is the home of the contribution rules; `AGENTS.md` repeats them in short form by design, and the two change together. `AGENTS.md` is the home of the commands.

## 2. Header block

Every doc outside `docs/archive/` starts with front matter, then an H1, then a summary of 2 to 3 lines that states the conclusion or what the doc covers.

```markdown
---
status: current
last-verified: 2026-11-22 (b7ff63d)
code: packages/core/src/commands/, packages/plugin-api/src/manifest.ts
---

# Title in sentence case

Two or three lines. What the doc covers and the one thing a reader should take away.
```

| Field | Values | Rule |
| --- | --- | --- |
| `status` | `proposed`, `current`, `partly stale`, `historical`; `record` for records; ADRs use section 8 | `proposed`: describes a design that is not built yet; it becomes `current` when the code lands and the doc is verified against it. `partly stale` needs a line under the summary saying which parts. `historical` docs move to `docs/archive/` in the same PR. |
| `last-verified` | ISO date and short commit hash | The date someone compared the doc to the code at that commit and fixed the differences. Reading the doc is not verifying it. |
| `code` | Paths, comma separated | The folders or files the doc describes. Reviewers diff these paths against the doc. Planned paths are allowed in a `proposed` doc. |
| `audience` | `users` (optional) | Marks a how-to written for people who use the app; it is in Chinese. |

Records replace `last-verified` with `date` and omit `code` unless useful.

## 3. Language

- Developer docs are English. User-facing text is Chinese: UI strings, the root `README.md`, release notes, how-tos for people who use the app (marked `audience: users` in the header).
- UI strings quoted in a doc are written exactly as the UI shows them, never translated. On first use in an English doc, add the code identifier in parentheses.
- Code, comments, commit messages and PR titles are English.

## 4. Style

By reference, not restated: the [Google developer documentation style guide](https://developers.google.com/style); 阮一峰《[中文技术文档的写作规范](https://github.com/ruanyf/document-style-guide)》 and 《[中文文案排版指北](https://github.com/sparanoid/chinese-copywriting-guidelines)》.

Project deltas, which win over the guides:

| Rule | Check |
| --- | --- |
| Headings are sentence case; no numbering except the `N.` sections of rule docs. | Scan headings. |
| Paths are relative to the repository root and in backticks, unless the doc declares another base. | Every path resolves. |
| Dates are ISO 8601. Versions have no `v` except git tags. | grep. |
| Terms are spelled as in [glossary.md](glossary.md). | Compare. |
| No em dashes; use a period, a colon or parentheses. No "simply", "just", "easily", "it's worth noting", "note that". | grep. |
| Tables for three or more parallel items. Prose for reasoning. | Review. |
| As-built facts in the present tense. Planned work sits under a heading "Planned" or "Not built", or in a `proposed` doc. | Every future-tense sentence sits under such a heading. |

## 5. Length budgets

| Doc | Budget | When over |
| --- | --- | --- |
| Summary at the top | 2 to 3 lines | Cut. |
| How-to | 150 lines, one goal | Split by goal. |
| Reference | 300 lines | Split by topic; the parent links the children. |
| Explanation | 200 lines | Move detail to reference and link. |
| ADR | 120 lines | Detail goes to a reference doc or a record. |
| `docs/README.md` | 80 lines | It is a map, not a catalogue. |

## 6. Linking and single source of truth

- Each fact has one home. Other docs link to it with a sentence of context, never a copy.
- Code is the first home: a zod schema is the contract; the doc names the symbol and links the file. Engine facts (protocol, capabilities, supported GPUs) live in the [mossimage.cpp repository](https://github.com/mossimage-cpp/mossimage.cpp); link, do not copy. Commands live in `AGENTS.md`.
- Prefer a heading or a symbol name over a line number; line links go stale.

## 7. Keeping docs current

A PR updates docs in the same PR when it changes any of these:

| Change | Docs to update |
| --- | --- |
| A process, package boundary or data root path | `docs/explanation/architecture.md`, then the reference doc that replaces it once built |
| The project file format, node versions, assets | The reference doc for the document model (from ADR-0007) |
| The plugin manifest or `plugin-api` | The plugin reference (from ADR-0004) |
| Commands, their schemas or policies | The command reference (from ADR-0005) |
| Agent tools, skills or memory | The agent reference (from ADR-0006) |
| Commands, CI, branch rules | `CONTRIBUTING.md` and `AGENTS.md` |
| A doc added, renamed, moved or archived | `docs/README.md` |

The reference docs named "from ADR-…" are written by the PR that builds that part; until then the ADR is the doc. The PR template has a checkbox for this table.

## 8. ADRs

- Location: `docs/decisions/NNNN-short-title.md`. Numbers are sequential and never reused.
- Format: [MADR 4.0](https://adr.github.io/madr/), reduced to the sections used in ADR-0001: context and problem statement, decision drivers, considered options, decision outcome with consequences, more information. An optional "Open questions" section under the outcome lists what the ADR leaves undecided.
- Front matter `status` and `date` are required. `status` is one of `proposed`, `accepted`, `rejected`, `deprecated`, `superseded by ADR-NNNN`. Optional links: `supersedes`, `superseded-by`, `amends`, `amended-by`.
- An accepted ADR is never edited except its status and links. A wrong fact or a changed mind is a new ADR that supersedes or amends it; both links land in the same PR.
- An agent drafts ADRs as `proposed` only. Only the maintainer sets `accepted` or `rejected`.
- One decision per ADR. Open sub-questions are listed in the ADR and become issues; they do not block accepting the rest.

## 9. Records and archiving

- A record is `docs/records/YYYY-MM-DD-<topic>.md` with `status: record` and `date:`. It states its method so it can be repeated. It is never edited after merge except to fix a link.
- Archiving: `git mv` into `docs/archive/` keeping the name, set `status: historical`, remove it from `docs/README.md`. Do not edit the body.

## 10. Images

- `docs/assets/<doc-name>/<subject>-light.png` and `-dark.png`, embedded with a `<picture>` element. At most 1600 px wide, under 500 KB, no personal data or real keys in the frame.
- Diagrams are Mermaid blocks in the Markdown, not images.

## 11. Rules for agents writing docs

- Read `AGENTS.md`, this file and the glossary before writing.
- Every path, identifier, command and UI string in the draft was opened or run in this checkout. If you did not check it, do not write it.
- `last-verified` is the date and commit you checked against. Do not copy it from another doc.
- Say in the PR what you verified and how.
- Mark as-built and planned separately. If the code and a doc disagree, the code wins; fix the doc in the PR and say so.
- Extend an existing doc instead of creating one with the same purpose. Do not create status, roadmap, summary or report files.
- Write the summary last and put it first. If you cannot state the doc's point in three lines, the doc has more than one purpose.
