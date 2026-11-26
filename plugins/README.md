# Plugins

English | [简体中文](README.zh-CN.md)

Each folder here is one plugin, built in with the app. A new plugin is a pull request that adds a folder; one plugin per pull request. What a manifest can declare is in [ARCHITECTURE.md](../ARCHITECTURE.md#plugins).

## A plugin's folder

- `manifest.json`: `id` (`publisher.name`), `version`, `name`, `license`, `engines`, and `host`, `ui`, `contributes` and `capabilities` as the plugin needs them. `ui` is the plugin's page module, which the kernel serves as [ARCHITECTURE.md](../ARCHITECTURE.md#processes) says. `license` is an SPDX expression such as `Apache-2.0`. A plugin under another licence than the repository's (Apache-2.0, [LICENSE](../LICENSE)) also carries that licence's text in a `LICENSE` file.
- `host/index.ts` when the plugin has host code: it exports `activate(context)`, and of the workspace's packages it imports only `@picreation/plugin-api` (and `@picreation/starry` for UI).
- `package.json` and `tsconfig.json` when it has code, so it has types and tests like any package of the workspace.
- `README.md` when what it does is not plain from its manifest.
- A line in [.github/CODEOWNERS](../.github/CODEOWNERS) naming the plugin's owner, who reviews its changes.

Merging to `main` publishes each plugin's archive and the signed catalog the app installs from (`.github/workflows/plugins-publish.yml`). A published version never changes, so bump `version` with every change to what the archive holds (all but tests, `node_modules`, `package.json` and `tsconfig.json`), or publishing fails. [blocked.json](blocked.json) lists the versions the app stops, each `{ "id", "versions", "reason" }`: `versions` is `*`, one version or a caret range, and `reason` is in Chinese, for the user.

## Capabilities

Declare under `capabilities` everything the plugin needs beyond running its own code, each with a `reason` in Chinese, which the user reads before allowing it. Declare the narrowest that works: the hosts the plugin's code and the programs it runs connect to, not `*`, unless the user sets the address. The kernel refuses calls that need a capability the plugin did not declare.

## Tests

Code gets unit tests beside it (`*.test.ts`), which run without network, GPU or sleeps; a plugin that talks to a service tests against a fake one. Every plugin with host code also runs in the contract test (`packages/kernel/src/pluginContract.test.ts`): activated, it may register only the backends, edit steps, exporters and commands its manifest declares, and the kernel must not refuse any call it makes.

## Checks

A pull request runs the plugin checks (`.github/workflows/plugins.yml`) on each plugin folder it changes: the manifest, the licence and the owner, the static scan below, then types, lint, unit tests and the contract test. Run them locally with `node .github/scripts/plugins/check.mjs <folder>...`.

The scan (`.github/scripts/plugins/scan.mjs`) refuses the following. Tests are `test/` folders and `*.test.*` files, which are what a plugin's archive leaves out.

| Rule                | What it finds                                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval`              | `eval`, `new Function`                                                                                                                                                        |
| `dynamic-import`    | `require` or `import()` of a module whose name is not a string literal                                                                                                        |
| `process-or-socket` | importing `node:child_process` or `node:net` outside tests                                                                                                                    |
| `unpinned-install`  | outside tests, installing packages: `pip install` without `--require-hashes`, `uv add`, `npm`/`pnpm`/`yarn` installs, `git+` URLs, direct `.whl` URLs; a `uv.lock` is allowed |
| `blob`              | a base64 or hex blob over 4 KB                                                                                                                                                |
| `undeclared-host`   | in a plugin with host code, a URL outside tests whose host `capabilities.net` does not allow                                                                                  |
| `link`              | a symbolic link or other special file                                                                                                                                         |
| `binary`            | a file with a NUL byte, unless an image, font or model weights (not `.ckpt`/`.pt`/`.pth`: pickles) with its format's header that Node cannot run                              |

A plugin installs nothing at run time that no lock pins by hash: Python packages come from a `uv.lock` (`uv sync --frozen`), and programs and runtimes from the app (`context.components`).

A finding that is right after all is waived in the plugin's `scan-waivers.json`, a list of `{ "rule", "file", "reason" }` (the file relative to the plugin folder). The maintainer reviews every waiver. A waiver that no longer matches anything fails the scan, so it is removed once its reason is gone.
