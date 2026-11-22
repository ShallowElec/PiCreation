## What and why

<!-- The problem this solves and what changes, in your own words. Link the issue: Closes #… -->

## How to reproduce and verify

<!-- Commands you ran and their results. Steps someone else can follow. Screenshots for UI changes, light and dark. Say what you could not verify. -->

## Where to start reading

<!-- The files and call path a reviewer should read first. Which areas it touches and how invasive it is. -->

## Scope

- [ ] One change only: no unrelated refactors, renames, reformatting, dependency updates or fixes ([Size and scope](https://github.com/ShallowElec/PiCreation/blob/main/CONTRIBUTING.md#size-and-scope))
- [ ] Over 800 source lines? Say here why it cannot be smaller, or which slice of which plan this is.
- [ ] No new dependency, abstraction, default value or public contract change, **or** the issue/ADR that agreed it is linked above.

## Checks

- [ ] `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test:unit`
- [ ] `pnpm build && pnpm test:e2e` (UI changes)
- [ ] Docs updated (which), or none apply (why). See `docs/reference/documentation-guidelines.md` §7

## Performance (only for `perf:` PRs)

<!-- Before/after numbers on named hardware, the command that reproduces them, and the profile that shows why. -->

## Author

- [ ] I have read every line of this diff and can explain any of it.

## Notes for the reviewer

<!-- Anything risky, unfinished or deliberately left out. -->
