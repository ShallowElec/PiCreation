# Contributing to PiCreation

The one place for how changes reach `main`. Coding agents read [AGENTS.md](AGENTS.md) as well, which adds a few rules for them and repeats nothing from here.

## Principles

Writing code with AI takes seconds; reading it carefully still takes a reviewer an hour. Every rule below follows from that:

1. **Own your code.** You have read every line you submit and know why it is written that way.
2. **Respect the reviewer's time.** Small PRs, clear descriptions, your own words.
3. **Respect the craft.** Measure before you optimise, discuss before you decide, test before you claim.

## Before you start

| Your change | First step |
| --- | --- |
| A typo, a small fix, a test | Open the PR. |
| A bug | An issue with steps to reproduce, unless the fix is small and obvious. |
| A feature, or anything that will not fit in one PR | An issue (template **Proposal**) with what you want to build and how you will slice it. Wait for a maintainer to agree. |
| A design decision: a new process, protocol, storage format, public API, core abstraction, dependency or changed default | Discussed and agreed in an issue first. |
| A visible change to a screen | A design (sketch, screenshot or prototype) the maintainer has seen. |

## Before you open a PR

Answer these four questions. If you cannot answer one, do not open the PR yet.

1. **Motivation.** What problem does this solve? Which issue?
2. **Result.** What changes, and how can someone else reproduce it?
3. **Reach.** Which areas and call paths does it touch? How invasive is it?
4. **Understanding.** Pick any function in the diff: can you say what breaks if it is deleted?

The PR template asks for the first three in writing.

## Size and scope

A reviewer has to read and understand every line before it merges. A PR that cannot be reviewed in one sitting will not be merged, however good it is.

**One PR, one change**: one fix, one feature slice, one refactor, one dependency update or one doc change. If the title needs "and" to join two unrelated things, it is two PRs. Refactors, renames, reformatting, dependency updates and unrelated fixes always go in their own PR.

**Size limits.** The `PR size` check counts *source lines*: additions plus deletions, leaving out tests, fixtures, docs, Markdown, lockfiles and binary files.

| Source lines | What happens |
| --- | --- |
| up to 400 | Typical for a fix. |
| up to 800 | Typical for a feature slice. |
| over 800 | CI warns. Say in the description why it cannot be smaller. |
| over 1,500, or over 3,000 lines in all | CI fails. Split it. |

A maintainer can allow an exception agreed **before** the work started (a generated file, a vendored asset) with the `large-change` label.

**Big work lands in slices**, each working, tested and mergeable on its own, with unfinished parts behind a setting that is off by default. Do not stack PRs: open the next slice after the previous one merges. To split a branch that grew too big, make one branch per slice from `main` and take that slice's files with `git checkout <big-branch> -- <paths>` or `git add -p`.

## Branches, commits and pull requests

- Branch from `main`, named after the change type: `feat/`, `fix/`, `perf/`, `refactor/`, `docs/`, `chore/`, `ci/`, `test/`.
- PR titles and commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) in English: `fix(canvas): keep the selection after undo`. Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `style`, `test`, `build`, `ci`, `chore`, `revert`.
- Every change reaches `main` through a PR and is **squash-merged**, from the first commit on. The PR title becomes the commit on `main`. Nobody pushes to `main`.
- Answer review comments in the PR; do not open a new PR for the same change.
- `.gitignore` lists only what the build and tests produce. Files of your editor, OS or AI tools (`.vscode/`, `.idea/`, `.DS_Store`, `.claude/`, …) go in your own `.git/info/exclude` or global `core.excludesFile`, never in the repository.

## AI-assisted contributions

You may use any tool to write code, tests or docs, and you do not have to say which. You are the author, which means:

- You have read, run and understood every line, and you can explain any of it in review. A PR whose author cannot answer questions about it may be closed without a detailed review.
- You have verified it as the PR template asks. "The tool said it works" is not verification.
- You have the right to contribute it. (The repository has no licence yet.)
- Commits and PRs carry no tool attribution: no `Co-Authored-By`, `Assisted-by` or "Generated with" lines for tools. CI rejects them; turn attribution off in your tool's settings.

## Write in your own words

Issues, PR descriptions, review replies and chat messages are written by you, not pasted from a model. Two hundred words of polite AI wrapping around fifteen words of content waste the reader's time, and a reviewer who sees them assumes the code was not read either.

Not this:

> Thank you for the review! You raise a very valuable point. Regarding whether to enable the preview stream, I have conducted an in-depth analysis. 1. Performance: ... 2. Memory: ... In conclusion, I believe the current implementation is a reasonable trade-off. I look forward to your further guidance...

This:

> Tried it. With previews on, a run takes 0.3 s longer on my 4090 and uses 180 MB more VRAM. Profile attached. Keeping it on.

PR titles and commits are English. PR descriptions, issues and review comments may be English or Chinese: whichever you write best in, so the words are yours.

## Keep it small

- Make the smallest change that solves the task. No drive-by refactors, unused options, or extension points for needs nobody has yet.
- Reuse before writing. Do not abstract before the second real use. Delete before adding.
- A new dependency needs a sentence in the PR: what it does that 30 lines of our own code would not, and that it is maintained.
- Comments say why, not what. No `TODO`, `FIXME` or commented-out code: a missing piece is an issue.
- Docs hold only what the code cannot say. Conclusion first; every sentence carries information.
- Reviewers ask of every PR: can this be smaller?

## Errors and fixes

- Handle an error only where you can do something about it; let the rest propagate. No empty `catch`, and no fallback value that hides a failure.
- Change code in place. No `fooNew` or `foo_v2` beside the old one, and no compatibility code for something that never shipped.
- Fix the cause. Add a retry, a sleep or a longer timeout only once you know why it fails, and say why in the PR.

## Tests

A good test checks behaviour through the public interface: it fails when the behaviour breaks and survives a refactor.

- New behaviour gets a test. A bug fix gets a test that fails without the fix.
- One behaviour per test, named in its title as a sentence. Several inputs for one behaviour are one table-driven test (`it.each`), not copies.
- Fast and deterministic: no sleeps, network or GPU.
- Not tests: asserting what a mock returns, testing private functions, restating the implementation, large snapshots instead of assertions.
- Every test answers "which bug does this catch?" A reviewer deletes one that cannot.
- Never weaken, skip or delete a test to make it pass. Find out why it changed and say so in the PR.
- No focused, skipped or placeholder tests, and no debug output.
- Coverage is a map, not a target: CI reports coverage of the changed lines for the reviewer, with no threshold.
- `PR size` warns when a PR changes more than twice as many test lines as source lines. Say why in the description.

Formatting, lint, test and coverage commands arrive with the first code, in [AGENTS.md](AGENTS.md) and here.

## Performance changes

Profile first: profile, find the bottleneck, change, profile again, compare. Optimising a step that takes 3 % of the time makes the whole at most 3 % faster. A `perf:` PR includes numbers before and after on named hardware, the command that reproduces them, and the profile that shows *why* it is faster.

## Reviewing

An approval means **you read every line and would be comfortable maintaining it**.

- Every PR needs one approval from someone who is not the author.
- Check, in order: does it solve the stated problem; is it one change of an acceptable size; is it tested as the template says; are the docs updated.
- Send it back without a line-by-line review when it is too large, bundles unrelated changes, or makes a design decision nobody agreed to. Say which rule, and stop there.
- Ask the author to explain any line you do not understand. "The model wrote it" is not an answer.
- AI review tools are welcome as a first pass. Their output is not an approval, and the reviewer verifies a finding before posting it.

## Docs

- Developer docs, code, comments and commits are English. UI text and user-facing docs are Chinese.
- Each fact has one home; other places link to it instead of copying it.
- A doc describes what is built. Plans live in issues; the reasons for a decision live in the issue or PR that made it.
- `ARCHITECTURE.md`, added with the first code, describes the architecture as built. A PR that changes the architecture updates it.

## Checks

CI on every pull request (`.github/workflows/pr-checks.yml`):

| Check | What it enforces |
| --- | --- |
| `Conventional Commit title` | The PR title format |
| `PR size` | The size limits above (`.github/scripts/pr-size.sh`) |
| `Diff hygiene` | No focused tests, skipped tests with a title, `TODO`/`FIXME` or `debugger` in added code; no tool attribution in commits or the PR description (`.github/scripts/pr-hygiene.sh`) |

## Repository settings

Merging allows squash only, with the PR title as the commit title and an empty message; branches are deleted after merge.

On GitHub's free plan a private repository cannot have branch protection or rulesets, so the checks are advisory and reviewers enforce them by not approving. The ruleset for `main` is ready in `.github/rulesets/main.json` (no direct or force pushes, squash-only PRs with one approval, the three checks required). A maintainer applies it once the repository is public or on a paid plan:

```bash
gh api -X POST repos/ShallowElec/PiCreation/rulesets --input .github/rulesets/main.json
```
