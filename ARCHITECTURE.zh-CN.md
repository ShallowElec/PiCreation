# 架构

[English](ARCHITECTURE.md) | 简体中文

这里只写已经建成的部分。架构决策（包括还没建的部分）见 [issue #13](https://github.com/ShallowElec/PiCreation/issues/13)。

## 工作区

一个 pnpm 工作区，包分三类：`apps/*`、`packages/*` 和 `plugins/*`。

| 路径 | 包名 | 内容 |
| --- | --- | --- |
| `apps/desktop` | `@picreation/desktop` | Electron 应用。主进程打开一个沙箱化的窗口，持有打开的项目及其命令总线，运行生成，并启动插件宿主。preload 桥（`src/preload/`）是页面通往主进程的唯一途径。渲染进程（React）就是画布。 |
| `packages/core` | `@picreation/core` | 项目文档、所有修改都要经过的命令总线，以及撤销。纯 TypeScript；由主进程运行。 |
| `packages/plugin-api` | `@picreation/plugin-api` | 插件契约：manifest 格式及其校验、plugin-api 的版本号、插件的 `activate` 收到的上下文。 |
| `packages/starry` | `@picreation/starry` | UI 库：设计 token、动效、星空背景、噪点浮现效果。不依赖框架的 TypeScript。 |

## 文档和命令

项目文档包含 `nodes` 和 `edges`，各是一个按 id 存放的 map（`packages/core/src/document.ts`）。它只能通过 `CommandBus.execute` 修改：传入命令 id、参数、操作者（`user`、`agent:<会话>`、`external:<客户端>` 或 `system`）、可选的 agent 轮次和可选的基准版本号。命令总线用命令的 zod schema 校验参数，拒绝基准版本号不是当前版本的写操作，在事务上用参数的副本运行命令，然后广播变化了的记录及其前后的值。文档、它的表和记录都是冻结的，广播和历史里的变更列表也是。抛出 `CommandError` 的命令不会改动任何东西。广播按版本号顺序送达订阅者，订阅者自己运行命令时也一样；订阅者抛出的错误交给命令总线的 `onListenerError`，而不是抛给命令的调用方，因为修改已经生效。内置命令有 `node.create`、`node.move`、`node.setParams`、`node.delete`（同时删掉节点的连线）、`edge.connect` 和 `edge.disconnect`。

撤销是所有操作者共用的一条时间线，`undo` 和 `redo` 也像 `execute` 一样接受基准版本号。同一 agent 轮次里连续的命令算一步；人在中间修改、撤销或重做，这一轮就结束。`system` 的命令不进撤销历史。撤销和重做只在值仍是那一步写入的值时才改回去，`params` 这类对象逐个 key 比对，所以别人后来的写入会保留；已经没有东西可撤的步骤会被丢掉，端点节点已不在的连线不会恢复，撤销“创建节点”时也会移除别人之后连到它上面的连线。

## 项目、图和生成

一个项目是一个文件夹：`project.json` 存名字和文档，`assets/` 存所有图片，文件名是图片字节的 SHA-256（`apps/desktop/src/main/project.ts`）。主进程打开上次用的项目，没有就打开 `文档/PiCreation/未命名项目`；`PICREATION_HOME` 可以把项目和偏好设置挪到别处。页面通过 preload 桥把命令发给主进程的命令总线，并根据主进程的广播维护一份文档副本（`src/renderer/store.ts`）；每次修改后主进程都会保存项目。

每个节点都是一张图（`type: "image"`，`src/shared/image.ts`）。它的 params 包括：名字；配方（描述、不要出现的内容、模型、档位、LoRA、采样器、调度器、步数、CFG、VAE、CLIP skip、种子、尺寸、张数），导入的图为 `null`；历次生成的结果，每个结果记着生成它的配方和输入图；当前结果；以及它在画布上的宽度。连线把源头的当前图作为参考、重绘的底图或要遵循的构图送进目标（`to.port` 为 `reference`、`init` 或 `control`）。每次修改图的 params 前，主进程都会先校验；`image.setRecipe` 只改传入的那几个配方字段。“过时”是算出来的，不存储：当前结果的配方或输入图与节点现在的不同。

生成队列（`src/main/runs.ts`）按请求顺序一次跑一张图，用的是入队时那张图的配方和输入。生成完的图由一条 `system` 命令加入，所以撤销能撤回生成前后的编辑，但不会单独撤回一次生成。目前唯一的后端是 mock（`src/main/backend.ts`），它按描述里的词和参数画一张场景；`PICREATION_MOCK_STEP_MS` 设定每一步假装要花多久。

画布（`src/renderer/canvas/`）是 DOM，由一个 CSS 变换（即摄像机）移动。选中的图下方，以及还没生成的新图下方，有一条配方条，放大多数生成要用的设置。打开一张图时，同一个摄像机倾斜进 3D，在图下方叠出几张和图一样大的卡片，每张对应一组不常改的设置（采样、LoRA、模型、输入），卡片上只写这一层是什么。摄像机一次正对一张卡片，旁边的面板用来改这张卡片的设置。

## 插件

窗口加载完后，主进程读取工作区的 `plugins/` 文件夹，以及 `PICREATION_PLUGIN_DIRS`（分隔方式同 `PATH`）里每个文件夹下的 `<文件夹>/<插件>/manifest.json`。manifest 包含 `schemaVersion`、形如 `publisher.name` 的 `id`、`version`、`name`、`engines` 下要求的 plugin-api 版本范围（`^` 形式），以及可选的、位于插件文件夹内的 `host` 入口（`packages/plugin-api/src/manifest.ts`）。插件文件夹可以是链接；但 host 入口若经链接指到插件文件夹之外，则不认。读不出来、不合法、要求别的 plugin-api 版本、id 重复，或 host 入口不存在的插件会被跳过，原因写进日志。

插件的 host 入口都在同一个插件宿主进程里运行（Electron utility process，`apps/desktop/src/plugin-host/`）。它依次 import 每个入口并调用 `activate(context)`；抛错，或加载加 `activate` 超过 10 秒没完成的入口会被报告，后面的照常运行。同步的死循环仍会卡住宿主。host 入口是 TypeScript，由 Node 的类型剥离直接运行，所以只能用可擦除的语法（`tsconfig.base.json` 里的 `erasableSyntaxOnly`）。宿主进程意外退出时，主进程最多重启它 3 次，之后不再重启；有两次崩溃时都正在激活的插件从此停用，其他插件照常激活。这是按时间判断的，所以一个在激活之后才把宿主弄崩的插件，可能让另一个插件背锅。每记一次都用掉 3 次重启中的一次，所以如果有两个插件都在激活时弄崩宿主，重启次数会用完，宿主就此停下。窗口始终正常工作。

## 包边界

`eslint.config.mjs` 会拦下越界的包 import；用相对路径引用其他包的情况靠审查发现。规则已经覆盖了还没建的包，所以从它们的第一个文件起就生效。

| 代码所在 | 可以 import |
| --- | --- |
| `packages/starry` | 不依赖其他工作区包，不依赖 Electron |
| `packages/plugin-api` | 不依赖任何工作区包、Node 或 Electron |
| `packages/core` | 只能依赖 `@picreation/plugin-api`；不依赖 Node 和 Electron |
| `plugins/*` | `@picreation/plugin-api`，界面部分可以用 `@picreation/starry` |
| `apps/desktop/src/renderer` | 不依赖 Electron 和 Node，也不 import 主进程或插件宿主的代码 |

## 工具链

Node 和 pnpm 的版本固定在 `.nvmrc` 和 `package.json` 里。TypeScript 停在 6.0，因为 typescript-eslint 还不支持 7。ESLint 查 bug 并守住上面的边界，Prettier 管格式，Vitest 跑紧挨源文件的测试，knip 报告没用到的代码和依赖，jscpd 报告重复代码。electron-vite 负责构建应用，Playwright 在端到端测试里驱动构建好的应用；`apps/desktop/e2e/run.mjs` 在 Linux 上用 xvfb 运行它们，所以在 Linux 上不会在桌面上开窗口。
