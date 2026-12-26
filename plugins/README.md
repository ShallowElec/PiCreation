# Plugins

English | [简体中文](README.zh-CN.md)

Each folder here is one plugin. The app bundles them except for [EasyTier](easytier/), which users install and update separately from the catalog. A new plugin is a pull request that adds a folder; one plugin per pull request. What a manifest can declare is in [ARCHITECTURE.md](../ARCHITECTURE.md#plugins).

## A plugin's folder

- `manifest.json`: `id` (`publisher.name`), `version`, `name`, `description` (one or two sentences in Chinese on what it does), `license`, `engines`, and `host`, `ui` and `contributes` as the plugin needs them. `ui` is the plugin's page module, which the kernel serves as [ARCHITECTURE.md](../ARCHITECTURE.md#processes) says. `license` is an SPDX expression such as `Apache-2.0`. A plugin under another licence than the repository's (Apache-2.0, [LICENSE](../LICENSE)) also carries that licence's text in a `LICENSE` file.
- `host/index.ts` when the plugin has host code: it exports `activate(context)`, and of the workspace's packages it imports only `@picreation/plugin-api` (and `@picreation/starry` for UI).
- When a run fails, one Chinese sentence as the error's message that names what is wrong (the node, the model's file, the LoRA), and the engine's own words, untouched, as `said` (plugin-api's `RunError`), never the prompt or other parts of the request. What the plugin does not recognise it says in general and leaves to `said`, rather than guess at the cause.
- `package.json` and `tsconfig.json` when it has code, so it has types and tests like any package of the workspace.
- `README.md` when what it does is not plain from its manifest.
- A line in [.github/CODEOWNERS](../.github/CODEOWNERS) naming the plugin's owner, who reviews its changes.

Merging to `main` publishes each plugin's archive and the signed catalog the app installs from (`.github/workflows/plugins-publish.yml`). A published version never changes, so bump `version` with every change to what the archive holds (all but tests, `node_modules`, `package.json` and `tsconfig.json`), or publishing fails. [blocked.json](blocked.json) lists the versions the app stops, each `{ "id", "versions", "reason" }`: `versions` is `*`, one version or a caret range, and `reason` is in Chinese, for the user.

### Local engine measurements

Set `BackendCatalog.local` only for an engine running on this computer, and `profile` when a configuration such as offload changes its performance. In `contributes.backends[].variants`, identify the exact model revision, precision, format and weight hash (or service model id), and the library `offer` for downloading it. Only equivalent releases share a revision; never group by family or file name.

For each `benchmarks` entry, cite the test over HTTPS and report only the conditions it gives. `standard` means a controlled PiCreation test, `upstream` a published result. Use `total` only for a whole request, with time in seconds and measured peaks in bytes. Label loads, warm or cold runs, steps and denoising passes separately. Leave undisclosed values out, including the date. Describe quality tradeoffs and unusual test conditions in Chinese.

## Trust

A plugin runs with the app's rights: it declares no permissions, and the app asks nothing when it is installed or updated. Users are kept safe by review and the block list instead: every change to a plugin here is a pull request its owner and the maintainer review, the catalog the app installs from is signed, and [blocked.json](blocked.json) stops a version that turns out harmful. The app ignores the `capabilities` field that older manifests have.

### Model licences

`manifest.license` covers the plugin, not its models. Declare the same `licence` on the `LibraryItem` (or `ModelOffer`) and the `ModelChoice`, including for user imports. Set `name`, `commercial`, `url` (HTTPS) and a single line of Chinese `terms` naming the source, permitted uses and any additional conditions. Include the limits of required auxiliary models and distinguish a restriction on the software from one on the output.

The host asks a human before downloading a model with terms or a commercial restriction, or setting up its environment (`ModelOffer.setup.python` names a declared environment). It checks again before generation when the current account has not accepted those terms in this plugin session. Do not add a second confirmation to the plugin, assume that import grants a licence, or start downloads at activation. Confirmation does not replace upstream authorisation.

## Tests

Code gets unit tests beside it (`*.test.ts`), which run without network, GPU or sleeps; a plugin that talks to a service tests against a fake one. Every plugin with host code also runs in the contract test (`packages/kernel/src/pluginContract.test.ts`): activated, it may register only the backends, edit steps, exporters and commands its manifest declares, and the kernel must not refuse any call it makes.

## Checks

A pull request runs the plugin checks (`.github/workflows/plugins.yml`) on each plugin folder it changes: the manifest, the licence and the owner, the static scan below, then types, lint, unit tests and the contract test. Run them locally with `node .github/scripts/plugins/check.mjs <folder>...`.

The scan (`.github/scripts/plugins/scan.mjs`) refuses the following. Tests are `test/` folders and `*.test.*` files, which are what a plugin's archive leaves out.

| Rule               | What it finds                                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval`             | `eval`, `new Function`                                                                                                                                                        |
| `dynamic-import`   | `require` or `import()` of a module whose name is not a string literal                                                                                                        |
| `unpinned-install` | outside tests, installing packages: `pip install` without `--require-hashes`, `uv add`, `npm`/`pnpm`/`yarn` installs, `git+` URLs, direct `.whl` URLs; a `uv.lock` is allowed |
| `blob`             | a base64 or hex blob over 4 KB                                                                                                                                                |
| `link`             | a symbolic link or other special file                                                                                                                                         |
| `binary`           | a file with a NUL byte, unless an image, font or model weights (not `.ckpt`/`.pt`/`.pth`: pickles) with its format's header that Node cannot run                              |

A plugin installs nothing at run time that no lock pins by hash: Python packages come from a `uv.lock` (`uv sync --frozen`), and programs and runtimes from the app (`context.components`).

A finding that is right after all is waived in the plugin's `scan-waivers.json`, a list of `{ "rule", "file", "reason" }` (the file relative to the plugin folder). The maintainer reviews every waiver. A waiver that no longer matches anything fails the scan, so it is removed once its reason is gone.
