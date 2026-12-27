# 参与 PiCreation 开发

[English](CONTRIBUTING.md) | 简体中文

怎么干活由你决定：手写、用 AI，或者两者结合都行。我们只提几条基本要求，以及诚实。

## 基本要求

- **知道你的改动做了什么。** 不必读懂每一行，但要知道 AI 写了什么、改了什么，别人问起时答得上来。
- **诚实。** 没测过就别说测过。PR 模板末尾的声明都是自愿的，一条不勾也完全没问题；但勾了不属实的声明，而代码又是 slop，PR 会被关闭，作者会被拉黑。
- **一个 PR 只做一件事，并且要小。** 按 [CI 的计数规则](.github/scripts/pr-size.sh)，源码改动超过 800 行会警告，源码超过 1,500 行或总改动超过 3,000 行会失败。更大的工作先开 issue，再分片合入。确需超出限制时，先和维护者商定，再由维护者添加 `large-change` 标签。
- **设计先商量。** 新依赖、新抽象、改默认值或文件格式，先在 issue 里讨论，再写代码。
- **用自己的话写，越短越好。** 想想怎样用最少的字把信息说清楚。致谢一两个字就够，不要铺垫，也不要像 AI 那样列一长串。

  不要这样：

  > 感谢您的宝贵意见！关于画布在大量节点下的性能问题，我进行了全面的分析：1. 渲染方面：…… 2. 内存方面：…… 综上所述，我认为当前实现在大多数场景下表现良好。期待您的进一步指导！

  要这样：

  > 谢谢。试了：画布上放 200 张 1024² 的图，拖动 60 fps；到 300 张掉到 35 fps，因为缩略图每帧都重新解码。缩略图缓存另开了 issue。

## 准备环境

需要 Node（版本见 `.nvmrc`，内核至少需要这个版本）、pnpm，以及 PATH 上的 Python 3，命令名为 `python3`（Windows 上为 `python`；Microsoft Store 那个只会提示去安装的别名不算）：单元测试用它运行 diffusers 插件的 Python 测试，只需要标准库。运行 `pnpm install`，用 `pnpm dev` 打开应用。开 PR 前运行 `pnpm check`，改了应用的话再运行 `pnpm build && pnpm test:e2e`；视频的测试需要 PATH 上有 FFmpeg 6 或更高版本及 ffprobe。阶段分支合回 `main` 之前，维护者按[检查点表单](.github/ISSUE_TEMPLATE/checkpoint.yml)检查 CI 覆盖不到的部分，比如安装包、真实显卡、其他系统、手机和审查用的截图。

### 创作评测

`pnpm build` 后，`pnpm eval:creation:replay` 用固定的 Agent 动作操作桌面应用，每个场景新建项目，不接图像生成引擎，实际用 FFmpeg 导出。它验证工作台，不代表模型能力。

`pnpm eval:creation` 会把委托和测试项目上下文发给真实模型，**可能产生费用**。未提供密钥时，在评测窗口的「设置 → Agent」中登录，成功后自动开始。例如 `PICREATION_EVAL_PROVIDER=openai-codex pnpm eval:creation` 直接进入 Codex 账号登录。`PICREATION_EVAL_AUTH` 可指定提供商支持的 `oauth` 或 `api_key`，`PICREATION_EVAL_MODEL` 可固定模型，不指定则使用匹配的最新模型。

只需填一个密钥时，可通过环境变量 `PICREATION_EVAL_KEY` 无人值守登录，默认用 DeepSeek，另选提供商用 `PICREATION_EVAL_PROVIDER`。账号授权和多步表单请先取消设置 `PICREATION_EVAL_KEY`。每个场景新建项目，不读取日常登录。评测不会代替用户批准操作。取消登录会停止后续真实评测。

不同场景间只复用所选提供商的 OAuth 登录和设备标识，保存在独立的加密凭据库中。每场需重新输入 API 密钥（设置 `PICREATION_EVAL_KEY` 后自动输入）。插件凭据、SSH 密钥、Worker 令牌和其他登录只在当场有效。

要跨次复用该登录，指定 `PICREATION_EVAL_PROVIDER` 和 `PICREATION_EVAL_AUTH=oauth`，首次加 `PICREATION_EVAL_KEEP_LOGIN=1`。以后指定同一提供商和 OAuth 会复用 `$XDG_STATE_HOME/picreation/creation/<provider>` 下的评测凭据库（默认 `~/.local/state/picreation/creation/<provider>`）。设为 `0` 可临时跳过复用。异常中断、租机未确认释放或 Colab 记录无法读取时，会保留 `active` 目录并阻止复用。恢复前先检查运行中的进程，并到平台确认机器已释放。

租用的远程机器用完后先断开，到平台核实已经停机或释放，再在机器卡上确认结束本地计时，最后关闭场景。仅断开不代表计费已结束。下一场景不会继承临时机器设置。

用 `--grep "off-screen"` 单跑一个场景，或用 `--repeat-each=3` 独立重复三次。比较时固定模型和花费上限。`apps/desktop/playwright-report/creation/<run>/summary.json` 指向每次尝试的耗时、工具结果、窗口状态和检查项，截图或成片在旁边。正确指出受阻不算交付成片。复核时先不看工具日志：能否看懂改了什么、改在哪里、还在等什么？叙事连贯性、文字可读性与自动检查分开评价。

评测中断后，等原进程退出。对汇总里 `resume` 的每一项，保留原命令和模型设置，加上 `--grep '<grep>'`，将 `<grep>` 替换成该项的筛选表达式，只运行一次。不加 `--repeat-each`，不用原运行编号。这样只选中 `not-started`（未开始）的试次。`unfinished`（未收口）要单独核对：`submission: uncertain` 表示可能已发送，`submitted` 表示已提交，均不要自动重发。

## 改动怎么进入 `main`

1. 从 `main` 拉分支：`feat/`、`fix/`、`docs/`、`refactor/`、`chore/`、`build/`、`ci/`、`test/`、`perf/`。
2. 开 PR。标题用英文 [Conventional Commit](https://www.conventionalcommits.org/)（`fix(canvas): keep the selection after undo`），描述用中文或英文都行。
3. CI 检查标题、大小、代码和测试。Codex 辅助人工审查，已配置为在创建 PR 时（`On PR open`）自动审查全部 PR（`All PRs`）。
4. 通常以 squash 方式合并，标题就是 `main` 上的提交信息。

插件也这样进来。插件拥有和应用相同的权限，安装时应用不询问，所以保护用户的是这里的审查、签名的插件目录和它的封禁清单；插件需要什么见 [plugins/README.zh-CN.md](plugins/README.zh-CN.md)。

## 版本和发布

- 应用的版本以 `apps/desktop/package.json` 为准。项目文件带有自己的格式编号；改变项目文件里存的内容时，编号加一，并补一步从上一个格式迁移过来的代码。
- 发布是在 `main` 上打 `vX.Y.Z` 标签：CI 构建各平台安装包，并用合并过的 PR 生成更新说明。每晚只要 `main` 有新提交，CI 就发一个预发布版。应用按用户选的通道更新：稳定版或每日构建。

`.gitignore` 只管构建产物。编辑器和 AI 工具的文件放进你自己的 `.git/info/exclude`。

## 审查看什么

先看用户可能遇到什么问题。请求会不会越权访问其他账号的数据？选中的引擎能否运行界面提供的配置？重新打开项目后，之前的工作是否完整保留？

在 [PR 模板](.github/pull_request_template.md)里写清楚你验证过的最高风险场景、结果和还没测到的部分。比如修复队列时，等任务显示「排队中」就退出应用，再连续重启两次。任务是否仍然暂停？点击「继续」后是否只执行一次？

[审查规则](AGENTS.md#code-review-rules)说明了 P0–P3 的含义和每条审查意见需要提供的依据。推送新改动后，可以在 PR 中评论 `@codex review` 请求复审。
