# Contributing to PiCreation

English | [简体中文](CONTRIBUTING.zh-CN.md)

Work however you like: by hand, with AI, or both. We ask for a few basics, and for honesty.

## The basics

- **Know what your change does.** You don't have to read every line, but you should know what the AI wrote and changed, and be able to answer questions about it.
- **Be honest.** Don't say you tested what you didn't. The declarations at the end of the PR template are voluntary; leaving them all empty is fine. Ticking one that isn't true, on a change that turns out to be slop, gets the PR closed and you blocked.
- **One change per PR, and keep it small.** CI warns above 800 source lines and fails above 1,500. For bigger work, open an issue first and land it in slices.
- **Agree on design first.** A new dependency, abstraction, default or file format is discussed in an issue before the code.
- **Write in your own words.** Say what happened; skip the AI politeness.

  Not this:

  > Thank you for the review! You raise a very valuable point. I have conducted an in-depth analysis of the preview stream... In conclusion, I believe the current implementation is a reasonable trade-off. I look forward to your further guidance!

  This:

  > Tried it. Previews cost 0.3 s per image and 180 MB of VRAM on a 4090. Profile below. Keeping them on.

## How a change gets in

1. Branch from `main`: `feat/`, `fix/`, `docs/`, `refactor/`, `chore/`, `ci/`, `test/`, `perf/`.
2. Open a PR. The title is an English [Conventional Commit](https://www.conventionalcommits.org/) (`fix(canvas): keep the selection after undo`); the description can be English or Chinese.
3. CI checks the title, the size and a few common slop patterns. People and AI tools review the PR.
4. It is squash-merged, so the title becomes the commit on `main`.

`.gitignore` only covers build output. Put files of your editor or AI tools in your own `.git/info/exclude`.

## What reviewers look for

[AGENTS.md](AGENTS.md) holds the detailed rules for code, tests and docs. Agents follow them; if you write code by hand, they are worth a skim.
