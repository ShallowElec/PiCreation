---
status: proposed
date: 2026-11-22
---

# ADR-0001: Documentation structure and language

## Context and problem statement

PiCreation starts with no code and a team that writes most code and docs with coding agents. In MossStudio, docs drafted by agents drifted from the code within weeks: as-built and planned text mixed, facts copied three to five times with each copy different, headers claiming "implemented" over code that had moved on (MossStudio ADR-0013 and its 2026-11-08 docs audit). MossStudio fixed this late, with a reorganisation over several PRs. The question: which documentation rules does PiCreation adopt from day one, so the tree never needs that rescue?

## Decision drivers

- One place per question: a reader with a task, a lookup or a "why" knows which folder to open.
- Every rule is checkable in a PR diff by a reviewer, and followable by an agent with no other context.
- Two audiences: contributors (developer docs) and users of the app (UI text, user guides).
- Decisions are never rewritten, only superseded.

## Considered options

1. Free-form `docs/` and decide later.
2. Adopt MossStudio's documentation model (its ADR-0013 and documentation guidelines) with the paths adjusted for this repository.
3. Write a new house style.

## Decision outcome

Chosen option: 2. Option 1 is what MossStudio started with and had to undo. Option 3 would restate what established guides already say and cost time before any code exists.

1. **Tree.** `docs/how-to/`, `docs/reference/`, `docs/explanation/` (Diátaxis), `docs/tutorials/` only when a how-to proves too hard, `docs/decisions/` for ADRs, `docs/records/` for dated snapshots, `docs/archive/` for superseded docs. One type per doc.
2. **Language.** Developer docs (`AGENTS.md`, `CONTRIBUTING.md`, reference, explanation, decisions, records) are English. User-facing text is Chinese: UI strings, the root `README.md`, release notes, user how-tos. Code, comments, commits and PR titles are English. PR descriptions, issues and review comments may be English or Chinese, so contributors write them in their own words (`CONTRIBUTING.md`).
3. **Style.** The Google developer documentation style guide; 阮一峰《中文技术文档的写作规范》 and 《中文文案排版指北》; all by reference, plus a short list of project deltas.
4. **Header.** Every doc outside `docs/archive/` starts with front matter: `status`, `last-verified` (date and commit it was compared against), `code` (paths it describes). PiCreation adds the status `proposed` for a doc that describes a design not yet built.
5. **ADRs.** MADR 4.0, reduced. Agents draft ADRs as `proposed` only; the maintainer sets `accepted` or `rejected`. An accepted ADR is never edited except its status and links.
6. **Agent entry point.** `AGENTS.md` is the one instructions file for every coding agent; `CLAUDE.md` only imports it.

The full rules are in [documentation-guidelines.md](../reference/documentation-guidelines.md). They may change without a new ADR except for the six points above.

### Consequences

- Good: the docs start in the shape MossStudio reached after a reorganisation, with no rescue needed.
- Good: reviewers check mechanical rules (folder, header, language, ADR status) from the diff.
- Bad: Chinese-speaking contributors write developer docs in English.
- Bad: `last-verified` goes stale unless someone re-verifies. A stale date is at least visible.

## More information

- MossStudio ADR-0013 and `docs/reference/documentation-guidelines.md` in [ShallowElec/MossStudio](https://github.com/ShallowElec/MossStudio), the source of these rules.
- Diátaxis: <https://diataxis.fr/>. MADR: <https://adr.github.io/madr/>.
