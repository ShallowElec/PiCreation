# 插件

[English](README.md) | 简体中文

这里的每个文件夹是一个随应用内置的插件。新增插件就是提一个加文件夹的 PR，一个 PR 只加一个插件。manifest 能声明的内容见 [ARCHITECTURE.zh-CN.md](../ARCHITECTURE.zh-CN.md)。

## 插件文件夹

- `manifest.json`：`id`（`publisher.name`）、`version`、`name`、`license`、`engines`，以及按需要写的 `host`、`ui`、`contributes` 和 `capabilities`。`ui` 是插件的页面模块，内核怎样提供它见 [ARCHITECTURE.zh-CN.md](../ARCHITECTURE.zh-CN.md#进程)。`license` 是 SPDX 表达式，例如 `Apache-2.0`。插件的许可证和仓库的（Apache-2.0，见 [LICENSE](../LICENSE)）不同时，还要在 `LICENSE` 文件里附上许可证全文。
- 有宿主代码时放在 `host/index.ts`：导出 `activate(context)`，工作区的包里只导入 `@picreation/plugin-api`（界面另可导入 `@picreation/starry`）。
- 有代码时要有 `package.json` 和 `tsconfig.json`，和工作区里其他包一样做类型检查和测试。
- 光看 manifest 看不出插件做什么时，写一份 `README.md`。
- 在 [.github/CODEOWNERS](../.github/CODEOWNERS) 里加一行，写明插件的负责人，由他审查插件的改动。

合并进 `main` 后，每个插件的压缩包和应用安装时读取的签名目录会发布出去（`.github/workflows/plugins-publish.yml`）。已发布的版本不再改变，所以压缩包里的内容（测试、`node_modules`、`package.json` 和 `tsconfig.json` 以外的文件）每次改动都要提高 `version`，否则发布会失败。[blocked.json](blocked.json) 列出应用要停用的插件版本，每项是 `{ "id", "versions", "reason" }`：`versions` 是 `*`、一个版本号或一个 caret 范围，`reason` 用中文写给用户看。

## 能力

插件运行自己代码之外需要的一切，都在 `capabilities` 下声明，每项带一句中文的 `reason`，用户在允许之前会读到。只声明够用的最小范围：插件代码和它运行的程序要连的主机，而不是 `*`，除非地址由用户填写。插件调用需要某项能力、而它没有声明时，内核会拒绝。

## 测试

代码旁边放单元测试（`*.test.ts`），不联网、不用 GPU、不 sleep；和外部服务通信的插件对着一个假服务测试。有宿主代码的插件还要通过契约测试（`packages/kernel/src/pluginContract.test.ts`）：激活时只能注册 manifest 声明过的后端、编辑步骤、导出器和命令，它发给内核的调用也不能被拒绝。

## 检查

PR 会对改到的每个插件文件夹运行插件检查（`.github/workflows/plugins.yml`）：manifest、许可证和负责人，下面的静态扫描，然后是类型检查、lint、单元测试和契约测试。本地运行：`node .github/scripts/plugins/check.mjs <文件夹>...`。

静态扫描（`.github/scripts/plugins/scan.mjs`）拒绝下面这些。测试指 `test/` 文件夹和 `*.test.*` 文件，也就是插件归档里不打包的部分。

| 规则                | 查找的内容                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval`              | `eval`、`new Function`                                                                                                                            |
| `dynamic-import`    | 模块名不是字符串字面量的 `require` 或 `import()`                                                                                                  |
| `process-or-socket` | 测试以外导入 `node:child_process` 或 `node:net`                                                                                                   |
| `unpinned-install`  | 测试以外安装软件包：不带 `--require-hashes` 的 `pip install`、`uv add`、`npm`/`pnpm`/`yarn` 安装、`git+` 地址、直接的 `.whl` 地址；`uv.lock` 不算 |
| `blob`              | 超过 4 KB 的 base64 或十六进制数据                                                                                                                |
| `undeclared-host`   | 有宿主代码的插件里，测试以外出现的、`capabilities.net` 不允许的主机地址                                                                           |
| `link`              | 符号链接或其他特殊文件                                                                                                                            |
| `binary`            | 含 NUL 字节的文件，开头符合格式、Node 又运行不了的图片、字体或模型权重除外（`.ckpt`/`.pt`/`.pth` 是 pickle，不算）                                |

插件运行时不安装任何没有用哈希锁定的东西：Python 包来自 `uv.lock`（`uv sync --frozen`），程序和运行环境由应用提供（`context.components`）。

确实没问题的发现，在插件的 `scan-waivers.json` 里豁免：一个 `{ "rule", "file", "reason" }` 列表（`file` 相对插件文件夹）。每条豁免都由维护者审查。不再匹配任何内容的豁免会让扫描失败，所以理由不在了，豁免也要删掉。
