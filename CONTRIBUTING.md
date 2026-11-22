# Contributing to PiCreation

How changes reach `main`: what we expect before you start, how big a PR may be, how it is reviewed, and what "you are the author" means when tools write much of the code. Coding agents follow [AGENTS.md](AGENTS.md), which keeps the same rules in short form; keep the two in step when a rule changes.

## Three principles

Writing code with AI takes seconds; reading it carefully still takes a reviewer an hour. Every rule on this page follows from that, and from three principles borrowed from Datawhale's [编码伦理与开源精神](https://datawhalechina.github.io/zero-to-sglang/ch/part0/Part0-%E7%BC%96%E7%A0%81%E4%BC%A6%E7%90%86%E4%B8%8E%E5%BC%80%E6%BA%90%E7%B2%BE%E7%A5%9E.html):

1. **Own your code.** You have read every line you submit and know why it is written that way.
2. **Respect the reviewer's time.** Small PRs, clear descriptions, your own words.
3. **Respect the craft.** Measure before you optimise, discuss before you decide, test before you claim.

## Before you start

| Your change | First step |
| --- | --- |
| A typo, a small fix, a test | Open the PR. |
| A bug | An issue with steps to reproduce, unless the fix is obvious and small. |
| A feature, or anything that will not fit in one PR | An issue (template **Proposal**) that says what you want to build and how you will slice it. Wait for a maintainer to agree. |
| A new process, protocol, storage format, a breaking change to `plugin-api` or the project file format, or a new core abstraction | An ADR in `docs/decisions/` with `status: proposed`, reviewed before the code. |
| Any other change to `plugin-api` | An issue, agreed before the code. |
| A visible change to the canvas or another screen | A design (sketch, screenshot or prototype) the maintainer has seen. |
| A new dependency, a changed default value, a new layer or abstraction | Discussed in an issue first. These are design decisions, not implementation details. |

Before your first PR, find your way around: read the [architecture overview](docs/explanation/architecture.md) and the ADRs for the area you touch. The best first PR is small, complete, fixes a real issue and comes with its verification.

## Before you open a PR

Answer these four questions. If you cannot answer one, do not open the PR yet.

1. **Motivation.** What problem does this solve? Which issue?
2. **Result.** What changes, and how can someone else reproduce it (commands, steps, screenshots)?
3. **Reach.** Which areas and call paths does it touch? How invasive is it?
4. **Understanding.** Pick any function in the diff: can you say what breaks if it is deleted?

The PR template asks for the first three in writing.

## Size and scope

A reviewer has to read and understand every line before it merges. A PR that cannot be reviewed in one sitting will not be merged, however good it is.

**One PR, one change.** A PR is one fix, one feature slice, one refactor, one dependency update or one doc change. If its title needs "and" to join two unrelated things, it is two PRs. Keep these out of a feature PR and send them on their own:

- refactors, renames and moves (with no behaviour change, so the diff is easy to check);
- reformatting;
- dependency updates;
- fixes to unrelated bugs you noticed on the way.

**Size limits.** The `PR size` check counts *source lines*: additions plus deletions, leaving out tests, docs, `*.md`, lockfiles and binary files. A renamed file counts only its changed lines; a deleted file counts as one line.

| Source lines | What happens |
| --- | --- |
| up to 400 | Typical for a fix. |
| up to 800 | Typical for a feature slice. |
| over 800 | CI warns. Say in the description why it cannot be smaller. |
| over 1,500, or over 3,000 lines in all | CI fails. Split it. |

A maintainer can allow an exception agreed **before** the work started (a generated file, a vendored asset) with the `large-change` label. The label is not a way to merge a PR that should have been split.

**Big work lands in slices.**

1. Open an issue with the slicing plan and wait for agreement (and an ADR, if the table above asks for one).
2. Land it in slices, each working, tested and mergeable on its own: for example the schema and commands with tests, then the UI behind a setting that is off by default, then turning it on. A slice may leave a feature unfinished, never broken.
3. Do not stack PRs. Open the next slice after the previous one merges.

Splitting an existing branch: create one branch per slice from `main`, take that slice's files with `git checkout <big-branch> -- <paths>` (or `git add -p`), and open the slices one after another.

## Branches, commits and pull requests

- Branch from `main`, named after the change type: `feat/`, `fix/`, `perf/`, `refactor/`, `docs/`, `chore/`, `ci/`, `test/`.
- PR titles and commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) in English: `fix(canvas): keep the selection after undo`. Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `style`, `test`, `build`, `ci`, `chore`, `revert`. CI checks the title, because it becomes the commit on `main`.
- Every change reaches `main` through a PR, **squash-merged** once approved and green (through the merge queue, when the repository has one; see [Repository settings](#repository-settings)). Nobody pushes to `main`.
- Commits inside the PR tell the story in order. Answer review comments in the PR; do not open a new PR for the same change.
- After a reformat-only PR merges, a follow-up PR adds its squash commit to `.git-blame-ignore-revs`.

## AI-assisted contributions

You may use any tool to write code, tests or docs, and you do not have to say which. The bar is the same for everyone. You are the author, which means:

- You have read, run and understood every line, and you can explain any of it in review. A PR whose author cannot answer questions about it may be closed without a detailed review.
- You have verified it the way the PR template asks. "The tool said it works" is not verification.
- You have the right to contribute it. (The repository has no licence yet; choosing one is an open question in the [architecture overview](docs/explanation/architecture.md#open-questions).)
- Commits and PRs carry no tool attribution: no `Co-Authored-By`, `Assisted-by` or "Generated with" lines for tools. CI rejects them. `.claude/settings.json` turns Claude Code's attribution off for this repository; set up other tools the same way.

Tools make it easy to produce a lot of code at once; the size rules apply all the same.

## Write in your own words

Issues, PR descriptions, review replies and chat messages are written by you, not pasted from a model. Two hundred words of polite AI wrapping around fifteen words of content waste the reader's time, and a reviewer who sees them assumes the code was not read either.

Not this:

> Thank you for the review! You raise a very valuable point. Regarding whether to enable the preview stream, I have conducted an in-depth analysis. 1. Performance: ... 2. Memory: ... In conclusion, I believe the current implementation is a reasonable trade-off. I look forward to your further guidance...

This:

> Tried it. With previews on, a 1024² MOSS run goes from 4.1 s to 4.4 s on a 4090; VRAM +180 MB. Profile attached. Keeping it on by default.

PR titles and commits are English. PR descriptions, issues and review comments may be English or Chinese; pick the language you write best in, so the words are yours.

## Performance changes

Profile first. The order is: profile, find the bottleneck, change, profile again, compare. Optimising a step that takes 3 % of the time makes the whole at most 3 % faster.

A `perf:` PR includes:

1. Numbers before and after, on named hardware.
2. The command that reproduces them.
3. Profile evidence that shows *why* it is faster, not only that it is.

## Reviewing

Review is where the quality of an AI-heavy project is decided. An approval means **you read every line and would be comfortable maintaining it**.

- Every PR needs one approval from someone who is not the author. Changes to `packages/core`, `packages/plugin-api`, the project file format, CI or an ADR need a maintainer's approval. Maintainers are the owners listed in `.github/CODEOWNERS`.
- Check, in order: does it solve the stated problem; is it one change of an acceptable size; does it keep the [architecture invariants](AGENTS.md#architecture-invariants); is it tested the way the template says; are the docs updated.
- Send it back without a line-by-line review when it is too large, bundles unrelated changes, or adds a dependency or abstraction nobody agreed to. Say which rule, and stop there.
- Ask the author to explain any line you do not understand. "The model wrote it" is not an answer.
- Do not discuss formatting; Prettier owns it. Point at the [coding standards](docs/reference/coding-standards.md) instead of restating them.
- AI review tools are welcome as a first pass. Their output does not count as an approval, and their findings are verified by the reviewer before they are posted.
- Use "Request changes" for anything that blocks merging, and say what would unblock it.

## Checks

The commands live in [AGENTS.md](AGENTS.md#commands-provided-by-the-scaffold-pr) and arrive with the scaffold PR. Before opening a PR, run lint, format check, typecheck and unit tests, plus E2E when you change UI.

CI on every pull request (`.github/workflows/pr-checks.yml`):

| Check | What it enforces |
| --- | --- |
| `Conventional Commit title` | The PR title format |
| `PR size` | The size limits above (`.github/scripts/pr-size.sh`) |
| `Diff hygiene` | No focused tests, skipped tests with a title, `TODO`/`FIXME` or `debugger` in added code, and no tool attribution in commits or the PR description (`.github/scripts/pr-hygiene.sh`) |

The build, test and E2E jobs are added by the scaffold PR.

## Repository settings

The checks above only bind when GitHub enforces them. A maintainer keeps these settings:

| Setting | Value |
| --- | --- |
| Merge methods | Squash only; merge commits and rebase merges off |
| Squash commit title and message | The PR title (`squash_merge_commit_title: PR_TITLE`), so the checked title is what lands on `main`; an empty message (`BLANK`), because the title links the PR (`(#12)`), which holds the description and review |
| Branch protection or a ruleset on `main` | Required checks: the three above, plus the build jobs once they exist; one approving review; code owner review; no direct pushes |
| Merge queue | On, when the plan allows it |
| `.github/CODEOWNERS` | The maintainers, as owners of `packages/core/`, `packages/plugin-api/`, `docs/decisions/`, `.github/` |
| Delete branches after merge | On |

On GitHub's free plan a private repository cannot have branch protection, rulesets or a merge queue; creating one, even in evaluate mode, is refused. Until the repository is public or on a paid plan, the checks are advisory and reviewers enforce them by not approving.

The ruleset for `main` is kept ready in `.github/rulesets/main.json`: no direct pushes, deletions or force pushes, linear history, squash-only PRs with one approval (stale approvals dismissed, the last push approved by someone else, threads resolved), and the three checks above required. A maintainer applies it once the plan allows:

```bash
gh api -X POST repos/ShallowElec/PiCreation/rulesets --input .github/rulesets/main.json
```

Then add the build jobs to its required checks when the scaffold adds them, and `require_code_owner_review` once `.github/CODEOWNERS` exists.

## Code and docs standards

- Code: [docs/reference/coding-standards.md](docs/reference/coding-standards.md), the rules a reviewer checks that lint cannot.
- Docs: [docs/reference/documentation-guidelines.md](docs/reference/documentation-guidelines.md). Developer docs are English; UI text and user-facing docs are Chinese.
- Decisions: [docs/decisions/](docs/decisions/README.md).
