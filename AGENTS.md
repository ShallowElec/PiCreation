# AGENTS.md

Rules for coding agents in this repository. `CLAUDE.md` imports this file. Read [CONTRIBUTING.md](CONTRIBUTING.md) first; this file adds the detail.

PiCreation is an agent-native studio for AI images and film (an Electron app with a node canvas). [ARCHITECTURE.md](ARCHITECTURE.md) describes what is built.

## Working

- When a design decision is missing (a dependency, a layout, an abstraction, a contract), stop and ask. Do not make it inside a code change.
- Never say a check passed unless you ran it. Report the command and its result, and say what you could not run.
- Never push to `main`. Do not merge or tag unless asked.
- Never commit editor, OS or AI-tool files. Put local ones in `.git/info/exclude`.
- Tick the author's declarations in the PR template only as the human author has told you to.
- Text you draft (PR descriptions, review replies, issue comments): as short as the information allows, result and numbers first. Thanks takes a word or two; no recap of the diff or the question, no long lists, no closing pleasantries.

## Changes

- One change per PR. Refactors, renames, reformatting, dependency updates and unrelated fixes go in their own PR.
- Make the smallest change that solves the task. No drive-by refactors, unused options, or extension points for needs nobody has yet.
- Reuse before writing. Do not abstract before the second real use. Delete before adding.
- Change code in place: no `fooNew` or `foo_v2` beside the old one, and no compatibility code for something that never shipped.
- Bigger work lands in slices, each working on its own, unfinished parts behind a setting that is off by default. Do not stack PRs.

## Code Review Rules

Focus on defects introduced by the diff. For each finding, cite the changed lines, give a concrete trigger and its impact, and suggest a fix. Distinguish what you reproduced from what you inferred. Skip speculation and leave formatting and lint to CI.

### What to trace

- **Permissions and data.** Trace the caller's authority across the renderer, kernel, gateway and plugins. Check [package boundaries](ARCHITECTURE.md#package-boundaries), including relative imports into another package's internals. A project kernel may ask the gateway to perform an authorized worker operation but must never receive the worker admin token. Flag credentials in logs, errors or diagnostics and user content sent beyond the scope of consent.
- **Runtimes and failures.** Compare UI choices and engine requests with the selected model, precision, hardware and OS on the machine that runs the job. Flag known incompatible combinations offered as runnable. A failed install or repair must tell the user what failed and how to recover, even if an older runtime still works. Treat cancellation separately.
- **Projects and tasks.** Check that migrations preserve existing projects and assets. After a restart, unsent runs must stay paused until their owner resumes them, even across another restart. Distinguish retrieving an existing paid result from resubmitting a job that can charge twice. Check for stale writes, leaked processes and duplicate subscriptions after cancellation, reconnection or a project switch.

### Priority

Rank by the demonstrated impact. These labels guide review and do not change merge permissions.

- **P0** — data loss, exposed credentials or a critical authorization bypass.
- **P1** — a crash, broken core workflow, materially wrong result or unintended spend.
- **P2** — a narrower compatibility regression, misleading failure state or resource leak.
- **P3** — an optional improvement with a concrete maintenance or usability benefit. Keep it separate from defects.

## Code

- Comments say why, not what. No `TODO`, `FIXME`, commented-out code, or comments that pass off unfinished work ("for now", "in a real implementation"): a missing piece is an issue.
- Handle an error only where you can do something about it; let the rest propagate. No empty `catch`, no fallback value that hides a failure.
- Fix the cause. Add a retry, a sleep or a longer timeout only once you know why something fails, and say why.
- A new dependency needs an agreed issue and a sentence in the PR: what it does that 30 lines of our own code would not.
- Type sizes, corners and colours in the renderer's CSS are the variables of `packages/starry/src/tokens.css`, where new ones go too; `pnpm lint` fails for others (`tools/scale`), and its list of old ones only shrinks.
- Performance changes: profile before and after, and show numbers on named hardware with the command that reproduces them.

## Tests

- Test behaviour through the public interface: a test fails when the behaviour breaks and survives a refactor.
- New behaviour gets a test. A bug fix gets a test that fails without the fix.
- One behaviour per test, named as a sentence. Several inputs for one behaviour are one table-driven test (`it.each`).
- Fast and deterministic: no sleeps, network or GPU.
- Never run a command that powers off, reboots or suspends the computer, even one you expect to be faked: `tools/no-power` makes it throw in Vitest and puts refusing shims first on the E2E PATH.
- Not tests: asserting what a mock returns, testing private functions, restating the implementation, large snapshots instead of assertions.
- Every test must catch a bug you can name. Do not write more tests than the change needs; CI warns when test lines exceed twice the source lines.
- Never weaken, skip or delete a test to make it pass. Find out why it changed.

## Docs

- Write only what the code cannot say. Conclusion first; every sentence carries information.
- Each fact has one home; elsewhere, link to it.
- Docs describe what is built. Plans go in issues; the reasons for a decision stay in its issue or PR. Do not add summary, report or notes files: CI only accepts new Markdown as `README` files, the root guides and their `.zh-CN.md` versions, `.github/`, and agent skills (`skills/<name>/SKILL.md` and its `references/`), which the app ships to agents.
- `ARCHITECTURE.md`, added with the first code, describes the architecture as built; a PR that changes the architecture updates it.
- `README`, `CONTRIBUTING` and `ARCHITECTURE` are bilingual: English in `X.md`, Chinese in `X.zh-CN.md`. Change both in the same PR (CI checks); English wins when they disagree. `AGENTS.md` is English only.
- Code, comments and commits are English. UI text is Chinese.

## Commands

```bash
pnpm install
pnpm dev            # the app with hot reload
pnpm build          # build the app; E2E runs against the build
pnpm test:e2e       # Playwright E2E; on Linux under xvfb, so no window opens on the desktop
pnpm check          # lint, format:check, typecheck, test:unit, knip
pnpm lint           # ESLint: bugs, type escapes, package boundaries
pnpm format         # Prettier; format:check only checks
pnpm typecheck      # tsc in every package that has a typecheck script
pnpm test:unit      # Vitest; one file: pnpm test:unit <path>
pnpm knip           # unused files, exports and dependencies
pnpm dup            # duplicated code, report only
```
