---
status: current
last-verified: 2026-11-22 (b7ff63d)
code: .github/scripts/, .github/workflows/
---

# Coding standards

Rules a reviewer checks by reading the diff, because no tool checks them. There is no application code yet: these rules apply to `apps/`, `packages/` and `plugins/` from the scaffold PR on, and each later PR that adds a tool check moves the rule into [What tools check](#what-tools-check). They carry over what MossStudio learned (its `docs/reference/coding-standards.md`), adapted to the architecture in the [proposed ADRs](../decisions/README.md).

## 1. Package and process boundaries

| Package | Rule | Reason |
| --- | --- | --- |
| `packages/core` | No `electron`, `node:*`, DOM or network imports. Inputs and outputs are plain data. | Testable in milliseconds; usable from main, tests and tools. |
| `packages/plugin-api` | Imports `zod` only. Every export is public API under semver. | Plugins depend on it; a change is a release. |
| `plugins/*` | Import no workspace package except `@picreation/plugin-api`. npm dependencies are bundled into the plugin and follow section 11. | Built-in plugins prove the API is enough. |
| `apps/desktop/src/renderer/` | Reaches main only through the preload bridge. Never imports `electron`, `main/` or a plugin. | The renderer is a sandboxed web page. |
| `apps/desktop/src/preload/` | Exposes the bridge and nothing else. | One reviewed surface. |

- A new IPC channel is declared once with its zod schema and registered in one place. The payload is validated on arrival: it comes from a web page.
- Long or CPU-heavy work (decoding, thumbnails, hashing) runs in a worker or utility process, never on main's event loop.

## 2. Commands and state

- The project document changes only inside command handlers ([ADR-0005](../decisions/0005-one-command-layer.md)). A store mutation outside a handler is a review finding.
- A new user action is a new command or an existing one, never a direct call from a component to a service.
- A command declares its effect class honestly. A command that spends money or deletes something is `run` or `destructive`, even if it is small.
- Drags, slider moves and typing send one command when they end, not one per frame or keystroke.
- Generation starts only through `node.run`. No code path hands a `JobSpec` to a backend from elsewhere.

## 3. Contracts and schemas

- Every contract inside the repository that crosses a process or a file (IPC, settings, the project file) is a zod schema. Types are inferred with `z.infer`; never write the type a second time.
- What a plugin declares (parameters, model controls, command arguments) is JSON Schema, because it is data read from a manifest and sent between processes ([ADR-0004](../decisions/0004-plugin-packages-and-manifest.md)).
- Changing the project file format bumps `schemaVersion` and adds a migration with a test that loads an old file ([ADR-0007](../decisions/0007-project-document-and-assets.md)). Old files stay readable forever.
- Settings fields have a default and a migration when renamed or removed.

## 4. Capabilities

- Ask, do not assume. What a backend supports comes from its `probe()`; what a model supports comes from its manifest. No `if (model === 'moss')`, no GPU name checks outside a backend adapter ([ADR-0003](../decisions/0003-models-backends-nodes.md)).
- A control the effective capability excludes is hidden or disabled with a reason, in the UI and in the agent's tool schema alike.
- Engine facts link to the mossimage.cpp repository; where a fact must be mirrored in code, the comment names the engine fact it mirrors.

## 5. Processes, jobs and the network

- Every spawned process has one owner that ends it on job end, cancel, error and app quit. A new long-lived process joins the supervisor's shutdown list in the same PR.
- Kill the process tree, not only the pid: Python and engine servers have children.
- Every request to a process or the network has a timeout and clears its timer on reply. A `new Promise` around a child process without a timer is a review finding.
- Cancellation reaches the backend; a cancelled job leaves no process or temp file behind.
- API keys and tokens are stored encrypted (Electron `safeStorage`) and never reach the renderer, logs or error messages. When the system offers no encrypted store (Linux `basic_text`), saving a key is refused with a clear message, never written in plain text.

## 6. Errors the user sees

- Errors the UI reacts to carry a code (`E_BACKEND_UNAVAILABLE`), not a code inside the message text.
- The message is plain Chinese, says what happened and what to do next, and names what the person knows (显卡, 模型, 后端). Raw detail (exit codes, stderr, paths) goes to the log or a `detail` field.
- A swallowed error has a one-line comment saying why it is safe. An empty `catch {}` is a review finding.
- A background failure the person does not see is still logged with a `[module]` prefix.

## 7. Files

- A file read back later is written atomically: a temp file next to it, then rename.
- Every path under the data root comes from one paths module. Do not join the root yourself.
- Assets are stored by content hash and never modified in place.
- Folders the person owns (a models folder they pointed at) are never created or written to without an action of theirs.

## 8. Comments

- Comment why, not what. Never narrate the next line.
- Exported functions and types that are not obvious from their name get a one to three line doc comment.
- No `TODO`, `FIXME` or commented-out code. A missing piece is an issue or a line in the PR's notes for the reviewer. CI rejects the markers.
- Comments are English. UI strings quoted in comments stay as written.

## 9. Naming and layout

- Files are `camelCase.ts`; React component files `PascalCase.tsx`; hooks `useThing.ts`.
- Named exports only; no `export default`, except in tool config files that require one (`vite`, `vitest`, `playwright`, `eslint` configs).
- Object shapes written by hand are `interface`; types inferred from a schema stay `type` aliases. No `enum`: string unions cross IPC and JSON as themselves.
- Command ids are `area.verb` in lower camel case: `node.setParams`.
- Names in code that the UI reflects say what the thing is for the person, not how it is implemented.

## 10. Tests

- A test title is a sentence about behaviour: `it('reruns only the nodes downstream of an edited prompt')`.
- New behaviour gets a unit test. A bug fix comes with a test that fails without the fix, in the same PR.
- Never weaken or delete an assertion to make it pass. If it changed, find out why and say so in the PR.
- Unit tests never reach the network, a GPU or a real engine. Backends in tests are the fake backend plugin; anything else is stubbed.
- Tests write only inside a temp folder, never into a developer's data root.
- E2E never opens a window on someone's desktop (`xvfb-run` on Linux, otherwise CI or a separate session) and starts from a named scenario, not a hand-built state.
- No `.only`, `.skip` or placeholder tests. CI rejects focused tests and skipped tests with a title; reviewers catch placeholders. Playwright's conditional `test.skip(condition, reason)` is allowed with a reason that names the platform or condition.

## 11. Dependencies

- A new dependency needs an agreed issue and a sentence in the PR: what it does that 30 lines of our own code would not, and that it is maintained.
- Runtime dependencies of main are `dependencies`; everything the bundler inlines is a `devDependency`.
- Python dependencies of a plugin live in its `pyproject.toml` with a committed `uv.lock`. Native binaries are referenced with checksums, never committed without them.
- Toolchain versions (Node, pnpm) change in a PR of their own.

## What tools check

Do not restate these in review; point at the tool.

| Tool | Checks |
| --- | --- |
| `Diff hygiene` CI job | Focused tests, skipped tests with a title, `TODO`, `FIXME`, `debugger` in added code; tool attribution in commits and the PR description |
| `PR size` CI job | Size limits from `CONTRIBUTING.md` |
| `Conventional Commit title` CI job | The PR title |

Added by the scaffold PR: `tsc` (`strict`), ESLint (unhandled promises, exhaustive `switch`, type-only imports, the package boundaries in section 1), Prettier (all formatting).
