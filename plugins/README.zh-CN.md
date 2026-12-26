# 插件

[English](README.md) | 简体中文

这里的每个文件夹是一个插件。除 [EasyTier 直连](easytier/) 由用户在插件目录单独安装和更新外，其余插件随应用内置。新增插件就是提一个加文件夹的 PR，一个 PR 只加一个插件。manifest 能声明的内容见 [ARCHITECTURE.zh-CN.md](../ARCHITECTURE.zh-CN.md)。

## 插件文件夹

- `manifest.json`：`id`（`publisher.name`）、`version`、`name`、`description`（用一两句中文说明插件做什么）、`license`、`engines`，以及按需要写的 `host`、`ui` 和 `contributes`。`ui` 是插件的页面模块，内核怎样提供它见 [ARCHITECTURE.zh-CN.md](../ARCHITECTURE.zh-CN.md#进程)。`license` 是 SPDX 表达式，例如 `Apache-2.0`。插件的许可证和仓库的（Apache-2.0，见 [LICENSE](../LICENSE)）不同时，还要在 `LICENSE` 文件里附上许可证全文。
- 有宿主代码时放在 `host/index.ts`：导出 `activate(context)`，工作区的包里只导入 `@picreation/plugin-api`（界面另可导入 `@picreation/starry`）。
- 生成失败时，错误的消息用一句中文写明出问题的是什么（节点、模型文件、LoRA），引擎自己的原文原样放进 `said`（plugin-api 的 `RunError`），其中不要带提示词等请求内容。插件认不出的原因只作概括说明，留给 `said`，不要猜。
- 有代码时要有 `package.json` 和 `tsconfig.json`，和工作区里其他包一样做类型检查和测试。
- 光看 manifest 看不出插件做什么时，写一份 `README.md`。
- 在 [.github/CODEOWNERS](../.github/CODEOWNERS) 里加一行，写明插件的负责人，由他审查插件的改动。

合并进 `main` 后，每个插件的压缩包和应用安装时读取的签名目录会发布出去（`.github/workflows/plugins-publish.yml`）。已发布的版本不再改变，所以压缩包里的内容（测试、`node_modules`、`package.json` 和 `tsconfig.json` 以外的文件）每次改动都要提高 `version`，否则发布会失败。[blocked.json](blocked.json) 列出应用要停用的插件版本，每项是 `{ "id", "versions", "reason" }`：`versions` 是 `*`、一个版本号或一个 caret 范围，`reason` 用中文写给用户看。

### 本机引擎性能数据

只在引擎运行于本机时设置 `BackendCatalog.local`。卸载到内存等配置会影响性能时，用 `profile` 标明配置。在 `contributes.backends[].variants` 里写明模型的确切修订版、精度、格式、权重哈希（或服务端模型 ID），以及模型库中用于下载的 `offer`。只有等效的发布版本才能共用修订版，不能只看模型系列或文件名。

每条 `benchmarks` 都要用 HTTPS 链接注明测试出处，只填原文给出的条件。`standard` 指 PiCreation 的受控测试，`upstream` 指上游公布的结果。只有完整请求的耗时才能记为 `total`，时间以秒计，实测峰值以字节计。分别标明加载、冷启动或热启动、步数和去噪轮次。日期等未公开的值留空。画质取舍与特殊测试条件用中文说明。

## 信任

插件拥有和应用相同的权限：它不声明权限，安装和更新时应用也不逐项询问。保护用户的是审查和封禁清单：这里每个插件的每次改动都是一个 PR，由插件负责人和维护者审查；应用安装时读取的目录带签名；[blocked.json](blocked.json) 停用后来发现有害的版本。旧 manifest 里的 `capabilities` 字段，应用读到时直接忽略。

### 模型许可

`manifest.license` 是插件本身的许可证，不代表模型许可。在 `LibraryItem`（或 `ModelOffer`）与 `ModelChoice` 声明相同的 `licence`，包括用户导入的模型。填写 `name`、`commercial`、`url`（HTTPS），用单行中文 `terms` 说明来源、用途和附加条件。写明必要的辅助模型有什么限制，区分对软件和成品的不同要求。

模型有条款、商用受限或需同时安装运行环境（`ModelOffer.setup.python` 指定已声明的环境）时，宿主会先请人确认再下载。运行时，如果当前账号在本次插件会话内还未确认这些条款，宿主也会先询问。插件不要重复弹窗，不要把导入当作已获许可，也不要在激活时自动下载。应用内确认不替代上游授权。

## 测试

代码旁边放单元测试（`*.test.ts`），不联网、不用 GPU、不 sleep；和外部服务通信的插件对着一个假服务测试。有宿主代码的插件还要通过契约测试（`packages/kernel/src/pluginContract.test.ts`）：激活时只能注册 manifest 声明过的后端、编辑步骤、导出器和命令，它发给内核的调用也不能被拒绝。

## 检查

PR 会对改到的每个插件文件夹运行插件检查（`.github/workflows/plugins.yml`）：manifest、许可证和负责人，下面的静态扫描，然后是类型检查、lint、单元测试和契约测试。本地运行：`node .github/scripts/plugins/check.mjs <文件夹>...`。

静态扫描（`.github/scripts/plugins/scan.mjs`）拒绝下面这些。测试指 `test/` 文件夹和 `*.test.*` 文件，也就是插件归档里不打包的部分。

| 规则               | 查找的内容                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval`             | `eval`、`new Function`                                                                                                                            |
| `dynamic-import`   | 模块名不是字符串字面量的 `require` 或 `import()`                                                                                                  |
| `unpinned-install` | 测试以外安装软件包：不带 `--require-hashes` 的 `pip install`、`uv add`、`npm`/`pnpm`/`yarn` 安装、`git+` 地址、直接的 `.whl` 地址；`uv.lock` 不算 |
| `blob`             | 超过 4 KB 的 base64 或十六进制数据                                                                                                                |
| `link`             | 符号链接或其他特殊文件                                                                                                                            |
| `binary`           | 含 NUL 字节的文件，开头符合格式、Node 又运行不了的图片、字体或模型权重除外（`.ckpt`/`.pt`/`.pth` 是 pickle，不算）                                |

插件运行时不安装任何没有用哈希锁定的东西：Python 包来自 `uv.lock`（`uv sync --frozen`），程序和运行环境由应用提供（`context.components`）。

确实没问题的发现，在插件的 `scan-waivers.json` 里豁免：一个 `{ "rule", "file", "reason" }` 列表（`file` 相对插件文件夹）。每条豁免都由维护者审查。不再匹配任何内容的豁免会让扫描失败，所以理由不在了，豁免也要删掉。
