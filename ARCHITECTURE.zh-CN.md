# 架构

[English](ARCHITECTURE.md) | 简体中文

这里只写已经建成的部分。架构决策（包括还没建的部分）见 [issue #13](https://github.com/ShallowElec/PiCreation/issues/13)。

## 工作区

一个 pnpm 工作区，包分三类：`apps/*`、`packages/*` 和 `plugins/*`。

| 路径 | 包名 | 内容 |
| --- | --- | --- |
| `apps/desktop` | `@picreation/desktop` | Electron 应用。主进程打开一个沙箱化的窗口，渲染进程（React）画出 Starry 的星空背景。还没有 preload 和 IPC。 |
| `packages/starry` | `@picreation/starry` | UI 库：设计 token、动效、星空背景、噪点浮现效果。不依赖框架的 TypeScript。 |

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
