# Contributing to PiCreation

English | [简体中文](CONTRIBUTING.zh-CN.md)

Work however you like: by hand, with AI, or both. We ask for a few basics, and for honesty.

## The basics

- **Know what your change does.** You don't have to read every line, but you should know what the AI wrote and changed, and be able to answer questions about it.
- **Be honest.** Don't say you tested what you didn't. The declarations at the end of the PR template are voluntary; leaving them all empty is fine. Ticking one that isn't true, on a change that turns out to be slop, gets the PR closed and you blocked.
- **One change per PR, and keep it small.** The [size check](.github/scripts/pr-size.sh) warns above 800 changed source lines and fails above 1,500 source lines or 3,000 total lines. For bigger work, open an issue first and land it in slices. A maintainer can apply `large-change` for an agreed size exception.
- **Agree on design first.** A new dependency, abstraction, default or file format is discussed in an issue before the code.
- **Write in your own words, and briefly.** Think about how to say it in the fewest words. Thanks takes a word or two; no padding, no long AI-style lists.

  Not this:

  > Thank you for your valuable feedback! Regarding canvas performance with many nodes, I have conducted a comprehensive analysis. 1. Rendering: ... 2. Memory: ... In conclusion, the current implementation performs well in most scenarios. I look forward to your further guidance!

  This:

  > Thanks. Tried it: 200 images at 1024² pan at 60 fps; at 300 it drops to 35 fps, because thumbnails are decoded again every frame. Opened an issue for a thumbnail cache.

## Set up

You need Node (the version in `.nvmrc`; the kernel needs at least that), pnpm, and Python 3 on PATH as `python3` (`python` on Windows, where the Microsoft Store alias that only offers to install it is not enough): the unit tests run the diffusers plugin's Python tests with it, which need only its standard library. Run `pnpm install`, then `pnpm dev` for the app. Run `pnpm check` before opening a PR, and `pnpm build && pnpm test:e2e` when you change the app; the video tests need FFmpeg 6 or later, with ffprobe, on PATH. Before a phase branch merges into `main`, the maintainers work through the [checkpoint form](.github/ISSUE_TEMPLATE/checkpoint.yml): what CI cannot cover, such as installers, real GPUs, other systems, a phone and review screenshots.

### Evaluating creation

After `pnpm build`, `pnpm eval:creation:replay` runs the built desktop with scripted agent actions, a fresh project per scenario, no image generator and a real FFmpeg export. It tests the workbench, not model ability.

`pnpm eval:creation` sends the briefs and test project context to a real model and **can cost money**. Without a key, use Settings → Agent in the evaluation window to sign in. The run starts on successful login. For example, `PICREATION_EVAL_PROVIDER=openai-codex pnpm eval:creation` opens Codex account login. `PICREATION_EVAL_AUTH` selects `oauth` or `api_key` where offered; `PICREATION_EVAL_MODEL` pins the model instead of using the provider's latest match.

For unattended, single-field API key login, supply `PICREATION_EVAL_KEY` in the environment (DeepSeek unless `PICREATION_EVAL_PROVIDER` is set). Unset it for OAuth and multi-step forms. Each scenario has a fresh project. The runner never uses a personal app profile or grants approvals. Cancelling login stops the rest of the live run.

Only the chosen provider's OAuth login and device ID carry over between scenarios, in a separate encrypted vault. API keys are entered again each time (automatically with `PICREATION_EVAL_KEY`). Plugin credentials, SSH keys, worker tokens and other logins stay with their scenario.

To keep that login across runs, set `PICREATION_EVAL_KEEP_LOGIN=1` once with `PICREATION_EVAL_PROVIDER` and `PICREATION_EVAL_AUTH=oauth`. Future runs naming that provider and OAuth reuse its evaluation vault in `$XDG_STATE_HOME/picreation/creation/<provider>` (default `~/.local/state/picreation/creation/<provider>`). Set `PICREATION_EVAL_KEEP_LOGIN=0` to use a temporary login instead. An interruption, unconfirmed rental or unreadable Colab records leave `active` in place and block reuse. Check for running processes and confirm release at the provider before recovering the profile.

For a rented worker, disconnect it when the job ends, verify the release at the provider, then confirm the stopped session on the machine card before closing the scenario. Disconnecting alone is not evidence that the charges have stopped. The next scenario does not inherit temporary machine settings.

Use `--grep "off-screen"` for one scenario or `--repeat-each=3` for independent attempts. Compare like models and caps. `apps/desktop/playwright-report/creation/<run>/summary.json` links to each attempt's timings, tool outcomes, window states, checks and adjacent screenshots or movie. A blocked preflight is not a delivered movie. Review the images without the tool log: can you tell what changed, where, and what is waiting? Judge story continuity and legibility separately from the automatic checks.

If interrupted, wait for the runner to exit. For each `resume` entry in that summary, run the same command and model settings once with `--grep '<grep>'` using the entry's pattern. Omit `--repeat-each` and use a new run ID. This selects only `not-started` attempts. Inspect `unfinished` attempts separately: `submission: uncertain` can mean the request was sent, and `submitted` confirms it. Do not resubmit either automatically.

## How a change gets in

1. Branch from `main`: `feat/`, `fix/`, `docs/`, `refactor/`, `chore/`, `build/`, `ci/`, `test/`, `perf/`.
2. Open a PR. The title is an English [Conventional Commit](https://www.conventionalcommits.org/) (`fix(canvas): keep the selection after undo`); the description can be English or Chinese.
3. CI checks the title, size, code and tests. Codex assists reviewers with automatic reviews set to `All PRs` and `On PR open`.
4. We normally squash-merge the PR, so the title becomes the commit on `main`.

A plugin comes in the same way. Plugins run with the app's rights and the app asks nothing when one is installed, so this review, the signed catalog and its block list are what keep users safe; [plugins/README.md](plugins/README.md) says what a plugin needs.

## Versions and releases

- The app's version is the one in `apps/desktop/package.json`. A project file carries its own format number; a change to what it holds adds the next number and a migration step from the previous one.
- A release is a `vX.Y.Z` tag on `main`: CI builds the installers and publishes them with notes from the merged PRs. Every night CI publishes a prerelease from `main` when there are new commits. The app follows the channel the user picks, stable or nightly.

`.gitignore` only covers build output. Put files of your editor or AI tools in your own `.git/info/exclude`.

## What reviewers look for

Start with what could go wrong for the user. Can a request access another account's data without permission? Can the selected engine run the offered settings? Will a project reopen with its work intact?

In the [PR template](.github/pull_request_template.md), give the riskiest case you checked, the result and anything still untested. For a queue fix, quit while a job is waiting to start. Restart twice. Does the job stay paused, then run exactly once when you resume it?

The [Code Review Rules](AGENTS.md#code-review-rules) define P0–P3 and what evidence to include in a finding. After a push, comment `@codex review` on the PR to request another pass.
