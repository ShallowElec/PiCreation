# 架构

[English](ARCHITECTURE.md) | 简体中文

这里只写已经建成的部分。架构决策（包括还没建的部分）见 [issue #13](https://github.com/ShallowElec/PiCreation/issues/13)。

## 工作区

一个 pnpm 工作区，包分三类：`apps/*`、`packages/*` 和 `plugins/*`。

| 路径                    | 包名                       | 内容                                                                                                                                                                                                 |
| ----------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/desktop`          | `@picreation/desktop`      | Electron 外壳和网页界面。主进程启动内核，打开一个沙箱化的窗口显示内核提供的页面；preload（`src/preload/`）补上只有桌面应用才有的能力。渲染进程（React）就是画布，由内核同样提供给窗口和浏览器。      |
| `packages/kernel`       | `@picreation/kernel`       | 内核：一个 Node 进程，持有打开的项目及其命令总线，运行生成，为每个带 host 代码的插件启动一个进程，并通过 HTTP 提供这一切。`src/shared/` 放页面也要用的类型和纯函数。                                 |
| `packages/agent`        | `@picreation/agent`        | 内置 Agent，运行在内核里：pi 的模型（`@earendil-works/pi-ai`），加上插件声明的登录方式，凭据存在内核的密钥库；它的对话跑在 pi 的 Agent 循环（`@earendil-works/pi-agent-core`）上。内核还没有用到它。 |
| `packages/core`         | `@picreation/core`         | 项目文档、所有修改都要经过的命令总线，以及撤销。纯 TypeScript；由内核运行。                                                                                                                          |
| `packages/plugin-api`   | `@picreation/plugin-api`   | 插件契约：manifest 格式及其校验、plugin-api 的版本号、插件的 `activate` 收到的上下文，以及插件注册的后端。                                                                                           |
| `packages/provider-kit` | `@picreation/provider-kit` | 服务商定义格式（用 JSON 描述的云端 API）、把定义变成后端的实现，以及供测试用的假服务商。由插件进程运行。                                                                                             |
| `packages/starry`       | `@picreation/starry`       | UI 库：设计 token、动效、星空背景、噪点浮现效果。不依赖框架的 TypeScript。                                                                                                                           |

## 进程

进程有：外壳、内核，以及每个带 host 代码的插件各一个进程。

内核（`packages/kernel`）就是应用本身。`createKernel(options)`（`src/kernel.ts`）打开项目，返回一个对象，带有 `Api`（`src/shared/api.ts`）的调用和事件；测试在进程内直接调用它。`serve`（`src/http.ts`）把它放到 HTTP 上，这是其他一切访问它的唯一途径：

- 调用是 `POST /rpc/<名字>`，参数以 JSON 数组传入，最大 32 MiB；返回结果的 JSON，或 `{ error, code }`。`code` 说明失败的原因，并决定状态码：`invalid` 400（请求体超限时是 413）、`not-found` 404、`conflict` 409、`refused` 422、`unavailable` 503（比如没有打开的项目），内核没料到的错误是 `internal` 500，同时写进日志。页面在 `x-picreation-client` 请求头里带上自己标签页的 id，处理函数从 `ctx.client` 拿到它。
- 每个调用只在 `src/shared/calls/<领域>.ts` 里定义一次，带参数的 schema 和结果的类型；`src/shared/api.ts` 把它们合成 `CALLS`，页面的客户端、路由表和处理函数的类型都由它推出。内核在处理函数运行前按 schema 检查每个调用的参数，进程内调用和 HTTP 调用一样（`src/routes/index.ts`）。`createKernel` 只构建一次内核的各个部件（`src/parts.ts`），再由按领域划分的路由模块（`src/routes/<领域>.ts`）在这些部件之上处理调用。
- 事件走一条 Server-Sent Events 流 `GET /events`，事件名就是频道（`update`、`runs`、`error`、`backend`、`plugins`、`contributions`、`components`、`project`、`export`、`shares`、`log`、`models`、`downloads`、`asks`）。
- 图片、视频和声音是 `GET /assets/<id>`，可以按 `Range` 只取一段字节，这样视频能跳转而不必整个加载；`GET /thumbs/<w>/<id>` 是图片 `w` px 宽的 WebP（64、128、256、512 或 1024，其他宽度返回 404），第一次用时由 sharp 生成，存在数据文件夹的 `thumbs/<w>/<id>.webp`；`GET /library/<key>/thumbs/<w>/<id>` 是最近一次 `listProjects` 列出的项目里某张图的同样缩略图。画布上的图取在屏幕上盖得住它的最窄一档，宽过 1024 个设备像素时取原文件。id 是字节的哈希，所以两者都可以永久缓存。`POST /assets` 把请求体作为图片存下，返回 `{ id }`。`GET /previews/<node>` 是正在生成的图最新的预览，不缓存。
- `prepareDownload` 备好的下载（打包成一个 zip 的导出，或一张拼图）是 `GET /export/<id>/<文件名>`，10 分钟内有效，边生成边发送。
- 网页界面来自 `--web`。`GET /hello` 返回 `{ app, version, protocol }`，是除分享链接外唯一不需要令牌的路由；页面遇到 `protocol` 和自己的 `PROTOCOL` 不同的内核会拒绝连接。

其余请求都需要令牌：`Authorization: Bearer <令牌>`，或者页面第一次打开 `/?token=<令牌>` 时拿到的 HttpOnly、SameSite=Strict 的 cookie，这样 `<img>` 和 EventSource 也会带上它。cookie 以端口命名，因为浏览器不按端口区分 cookie。分享链接是例外：它带着自己的密钥，只能打开这一个分享（见[导出与分享](#导出与分享)）。

内核自己的服务通过 `Ask`（`src/ask.ts`；问题的结构和对回答取值的检查在 `src/shared/ask.ts`）询问页面前的人：标题、说明和详情，用插件字段 schema 构成的字段（文字、密钥、数字、是否、选项），以及两个按钮上的文字，可以指定某个页面，也可以问任意页面。页面在调用的请求头和 `GET /events?client=<id>` 里带上同一个标签页 id，这条流开着，内核就认为它在。等待中的问题通过 `asks` 频道和会话发给页面；页面用 `answerAsk` 回答，第一个回答结束问题；问题不是问这个页面的，或者取值不符合字段，回答会被拒绝，问题继续等待。询问按失败即拒绝处理：没有页面在时立即得到 `unavailable`；没人回答的问题以 `timeout` 结束（默认 5 分钟，提问方可另定）；页面最后一条流关闭时，问它的问题以 `cancel` 结束，内核关闭时所有问题都这样结束；提问方只在 `accept` 时继续。

`picreation-kernel`（`src/cli.ts`，由 `pnpm build` 构建为 `dist/cli.js`）接受 `--data`、`--projects`、`--host`（127.0.0.1）、`--port`（0，即任一空闲端口）、`--token`（或 `PICREATION_TOKEN`；都没有就随机生成）、`--web`、`--builtin-plugins`、`--plugins`（可重复）、`--backend` 和 `--app-version`，并打印要打开的地址（含令牌）。它需要 `engines` 里写的 Node（26）：插件的 host 代码靠类型剥离运行，至少要 23.6，这里取当前的 LTS。要对网络提供服务，给 `--host` 一个地址或 `0.0.0.0`，再加固定的 `--port`；那边的浏览器拿到完整界面。没有 TLS：令牌守住内核，网络通过 SSH 隧道或 Tailscale 这类私有网络到达。

桌面外壳（`apps/desktop/src/main/`）在一个独立的 Node 上 fork 出内核，从不用 Electron 自带的 Node：内核要在没有任何外壳时同样运行，而且 sharp 在 Linux 上的 Electron 里会崩溃（[electron/electron#46323](https://github.com/electron/electron/issues/46323)）。安装好的应用在资源目录里带着这个 Node，旁边是内核和 sharp（`apps/desktop/scripts/runtime.mjs` 由 `pnpm dist` 运行，从 nodejs.org 下载固定的版本，用它的 SHASUMS256.txt 校验，并缓存在 `~/.cache/picreation/node`）；从源码运行时，外壳用 `PICREATION_NODE` 或 PATH 上的 `node`，比内核 `engines` 要求旧的会拒绝。插件进程跑在内核的 Node 上。外壳通过环境变量（而不是进程列表里可见的参数）传入新生成的令牌，在 127.0.0.1 上用端口 0，等内核发来 `{ type: 'ready', port }`，再打开窗口访问 `http://127.0.0.1:<端口>/?token=…`。内核还会在启动时和每次改动时报告用户设置的代理 `{ type: 'proxy', proxy }`，外壳（`proxy.ts`）把它的协议、主机和端口设到每个 Electron 会话上：窗口的、每个网站的分区和 electron-updater 的。带用户名或密码的代理在保存时会被拒绝，因为这些会话无法用它们登录代理。随后关闭这些会话已有的连接，窗口的除外，因为它只连本机的内核；没有设置代理时，各会话跟随系统代理。内核的输出并入应用的输出。退出时发送 `{ type: 'shutdown' }`，等内核保存完最后一次后退出；外壳没了，内核会自己停下；内核意外退出，应用提示后结束。开发时页面来自 electron-vite 的开发服务器，它把内核的路由转给 47613 端口（`PICREATION_DEV_KERNEL_PORT`）上的内核。

preload 给页面提供 `window.picreationShell`（`apps/desktop/src/shared/shell.ts`）：系统的文件和文件夹对话框，在文件管理器里显示文件夹或文件（文件只显示，从不打开），把 PNG 和文字一起放到系统剪贴板，把项目里的图片文件拖出窗口（由页面的 `dragstart` 触发，经 `webContents.startDrag`，拖出的是临时文件夹里以图名命名的副本），Electron 和 Chromium 的版本，以及通过 electron-updater 的更新，页面把更新通道和是否自动检查告诉它。浏览器没有外壳：在那里，路径用文件浏览器（`src/renderer/chrome/FileBrowser.tsx`）选择，背后是内核的 `listFolder` 和 `folderRoots`，它们列出内核所在用户能读的任何文件夹：持有令牌的人就是主人。“在文件夹中显示”和更新设置会隐藏，链接在新标签页打开，图的配方条提供下载而不是拖出，复制时只有浏览器允许页面写入（安全来源）才会把图片放进剪贴板。

事件流断开时，页面在顶部说明，0.5 秒后重连，等待时间逐次加倍，最多 15 秒，连上后重新获取整个会话。另一个项目打开时（`project`），页面重新加载。

## 文档和命令

项目文档包含 `nodes` 和 `edges`，各是一个按 id 存放的 map（`packages/core/src/document.ts`）。它只能通过 `CommandBus.execute` 修改：传入命令 id、参数、操作者（`user`、`agent:<会话>`、`external:<客户端>` 或 `system`）、可选的 agent 轮次、可选的基准版本号和可选的授权。命令总线用命令的 zod schema 校验参数，基准版本号比文档到过的版本还新就以 `stale` 拒绝，在运行前问宿主的 `authorize` 这个操作者能不能运行这条命令（不能就以 `denied` 拒绝；排在版本号检查之后，所以不可能成功的写入不会用掉授权），在事务上用参数的副本运行命令；如果它改动的某条记录在基准版本号之后被写过，就以 `stale` 拒绝这次写入（之后改的是别的记录则不算），然后广播变化了的记录及其前后的值。文档、它的表和记录都是冻结的，广播和历史里的变更列表也是。抛出 `CommandError` 的命令不会改动任何东西。广播按版本号顺序送达订阅者，订阅者自己运行命令时也一样；订阅者抛出的错误交给命令总线的 `onListenerError`，而不是抛给命令的调用方，因为修改已经生效。内置命令有 `node.create`、`node.move`、`node.setParams`、`node.delete`（同时删掉节点的连线）、`edge.connect` 和 `edge.disconnect`。内核的 `authorize`（`packages/kernel/src/permissions.ts`）让 `user` 和 `system` 运行任何命令；其他操作者可以运行 `read` 和 `edit` 命令，但 `run` 和 `destructive` 命令要带内核的 `Grants` 发出的一次性授权。授权代表有人同意过，只对这个操作者和这条命令有效，一分钟后失效。撤销和重做（包括 `undoTurn` 和 `undoByActor`）在 `authorize` 看来是 destructive 命令 `undo` 和 `redo`，因为撤回一步可能删掉别人建的东西。所以绕过内核自身检查的调用，也会在命令总线被拒绝。

撤销是所有操作者共用的一条时间线，`undo` 和 `redo` 也接受基准版本号，基准版本号之后有任何改动就拒绝。同一操作者用同一个轮次 id 发出的命令（agent 的一轮、插件的一次动作、外部 agent 的一个任务）算一步，名字取这一轮的标签，没有标签就取第一条命令的名字；别人在中间修改也不拆开：这一轮每来一条命令，这一步就移到历史最上面，到 `endTurn` 或任何一次撤销、重做时结束。`undoTurn` 和 `undoByActor` 撤回某一轮或某个操作者最新的一步，不管它在历史的哪里，之后的步骤都保留；`undoPreview` 不改动任何东西，列出撤销时会保留别人后来写入的记录，以及会被删掉、但之后被别的步骤改过或建出来的记录；运行写入结果以 `system` 身份写，不算步骤，所以不算谁的修改。撤销的结果是这一步的名字和保留了别人后来写入的记录数，页面用一条提示告诉用户。页面的 `undo` 和 `undoTurn` 调用（`packages/kernel/src/undo.ts`）以 `user` 撤销；如果这一步是一轮，撤销它会删掉之后被改过的记录，内核先问发起调用的页面（`Ask`，来源 `undo`，危险操作，列出这些记录），用户不同意就什么都不改，调用返回 `declined`；询问期间文档有改动，这次撤销按 `stale` 拒绝。普通的一步不询问：它是最新的、仍有效果的一步，之后的步骤对它所建记录的修改已经一点不剩。`system` 的命令不进撤销历史。撤销和重做只在值仍是那一步写入的值时才改回去，`params` 这类对象逐个 key 比对，所以别人后来的写入会保留；已经没有东西可撤的步骤会被丢掉，端点节点已不在的连线不会恢复，撤销“创建节点”时也会移除别人之后连到它上面的连线。撤销一步时，如果之后还有步骤覆盖了它写入的值（比如一轮的那一步排在这一轮第一条命令之后的修改上面，或者选择性撤销），这些步骤会改写成好像这一步从没发生过：之后再撤销它们，放回的是这一步之前的值；这一步创建的记录被撤掉后，别人之后对它的修改也一并丢掉。所以全部撤销后会回到起点。

## 项目、图和生成

一个项目是一个文件夹：`project.json` 存名字和文档，`assets/` 存所有图片（PNG、JPEG、WebP）、视频（MP4、WebM）和声音（WAV、MP3），文件名是字节的 SHA-256，格式由文件开头的字节判断（`packages/kernel/src/project.ts`）。内核打开上次用的项目，没有就打开项目文件夹里的 `未命名项目`（桌面应用里是 `文档/PiCreation`）；桌面应用里 `PICREATION_HOME` 可以把项目和偏好设置挪到别处。页面把命令发给内核的命令总线，并根据它的广播维护一份文档副本（`apps/desktop/src/renderer/store.ts`）；每次修改后内核都会保存项目。

项目库（`packages/kernel/src/projects.ts`）包括项目文件夹下一层里每个有 `project.json` 的文件夹，以及最近打开过的 50 个项目，不论它们在哪里（偏好设置里的 `recentProjects`）。`listProjects` 为每个项目整理出画缩略岛所需的信息：名字、格式和保存它的应用版本、保存时间、在最近打开的项目里排第几、图的张数和 `assets/` 的字节数、所有图的外框，以及最大的 48 张图（一样大时新的优先）和每张图缩小显示的素材。文件夹已经不在的最近项目标为 `missing`；这个版本读不了的项目（比如格式更新的）在 `problem` 里说明原因。摘要保存在内存里，直到 `project.json` 改变。地址里用 `key` 指代项目，即项目文件夹路径的 SHA-256 的前 16 位十六进制，所以页面从不按路径请求文件。`trashProject` 把项目文件夹里的项目（打开着的除外）移到 `<projects>/.trash/<名字>-<UTC 的 yyyymmddHHMMss>/`；`restoreProject` 把它移回来，原名被占用时改名为 `<名字> 2`…；列出项目时会删掉在回收站里超过 30 天的项目。其他位置的项目在用户自己的文件夹里，所以 `forgetProject` 只把它从最近打开的项目里去掉。

`project.json` 记着自己的格式（`packages/kernel/src/formats.ts`）。打开时，从文件的格式起逐级升到当前格式，读到的原文件留作 `project.v<旧格式>.json`；更新的格式会被拒绝。每个升级步骤都有一个降级步骤，并用文字说明旧格式容不下什么（格式 2 没有视频、声音、费用记录和接到首帧或尾帧的连线；格式 1 没有 shift 和构图设置）；某个格式缺少降级步骤时，测试会失败。装回旧版应用之前，内核的 `downgradeProjects(to, force)` 把项目库里格式高于 `to` 的项目都降到 `to`，较新的文件留作 `project.v<新格式>.json`，并返回每个项目会丢掉什么；只要有一个项目会丢东西，没有 `force` 就一个都不改。打开着的项目如果也要降，会先被关掉，此后不再打开，正在跑的任务也会取消，这样之后不会再按较新的格式保存。它不是页面能调用的接口。内核每次启动都把自己的版本和它写的格式记进偏好设置的 `installs`，保留最近运行过的 10 个版本，每个版本一条；`installs` 调用回答这之前运行的那个版本。

每个节点都是一张图（`type: "image"`，`packages/kernel/src/shared/image.ts`）；视频是会动的图。它的 params 包括：名字；配方（生成什么，`image` 或 `video`；描述、不要出现的内容、模型、档位、LoRA、采样器、调度器、步数、CFG、VAE、种子、尺寸、张数；视频的时长和帧率），导入的图为 `null`；历次生成的结果，每个结果记着生成它的配方、输入图和花费；当前结果；以及它在画布上的宽度。结果默认是图片，`kind` 为 `video` 或 `audio` 时记着时长，视频还有帧率和静止时显示的图（`poster`）。连线把源头的当前图作为参考、重绘的底图或要遵循的构图送进目标，送进视频时则作为它的首帧或尾帧（`to.port` 为 `reference`、`init`、`control`、`first` 或 `last`）；一张图只提供它所生成内容的输入口，并且只接受它的模型能做的（`connectBlocker`）。用户改了生成内容或模型后，`fitRecipe` 把配方调整到模型接受的范围内。每次修改图的 params 前，内核都会先校验；`image.setRecipe` 只改传入的那几个配方字段。“过时”是算出来的，不存储：当前结果的配方或输入图与节点现在的不同。

图还带着它的编辑步骤（`packages/kernel/src/shared/steps.ts`：局部重绘、扩图、放大、裁剪和调色）和每一步最近的输出；视频没有编辑步骤。每一步读前一步的输出，第一步读当前结果；输出是用这个输入、按步骤现在的设置做出来的，就是最新的。图显示的、连线送出去的，是最后一个最新的输出（`shownResult`），所以某一步有了新输出，被它喂的图就过时了。`image.setSteps` 整个替换步骤列表。运行步骤（`packages/kernel/src/edits.ts`）只按顺序跑过时的那些：裁剪和调色在内核里直接处理像素，其余的交给重绘服务（`packages/kernel/src/redraw.ts`）。它按模型在目录里声明的上限（`limits.pixels` 和 `side`；没有声明时，原生约 1 MP，单次最多 4.2 MP、单边 4096）安排引擎调用。有蒙版的重绘只画蒙版的外框，四周再各加外框的三分之一：外框比原生尺寸小时放大到接近原生尺寸（最多 4 倍），比原生尺寸大但在上限以内时按原尺寸画，超出上限时缩小到上限以内（最多缩小到 ¼，再小就分块）；超出上限的图分块绘制，每块约为原生尺寸，相邻块重叠八分之一，按行依次画，每块都从已经放回的块上画起，并在重叠处渐变过渡；后端有 `tile` 控制适配器时，每块还把自己的像素作为控制图。交给引擎的蒙版会略微外扩，并按强度羽化；画好的结果再按原蒙版混回去，没涂到的地方保持原样。混合前先把重绘结果的色调对齐到蒙版保留区域的原图（`matchTone`）：引擎重绘出来的图即使在保留区域也会偏几个色阶，不对齐接缝就会露出来。一个步骤的输出最大为单边 16384、总计 64 MP。

生成队列（`packages/kernel/src/runs.ts`）按请求顺序一次跑一张图，用的是入队时那张图的配方和输入；一次运行是生成这张图，或者跑它的编辑步骤。生成时按张数逐张向当前后端发请求（`packages/kernel/src/backend.ts`），每个请求写进一个专属的空文件夹，内核再把生成的文件复制进项目。生成图片时，后端可以反复改写内核在请求里指定的预览文件（PNG 或 JPEG），并在进度里告知（`Progress.preview`）；内核立即读取，只在内存里保留最新的一张，计数写在运行状态里，运行结束即丢弃。后端报告进度却不给完成比例时，按已用时间与模型声明的一次生成通常耗时来估算，且不会估到完成。生成完的图由一条 `system` 命令加入，所以撤销能撤回生成前后的编辑，但不会单独撤回一次生成。运行入队、开始、失败、结束或花费变化时，会话立即告诉页面；只有进度变化时每秒最多告诉四次，最新的一次最多压后 250 毫秒（`packages/kernel/src/runsThrottle.ts`）：本地引擎每个采样步都报一次进度，而页面每收到一次就要重绘。

这类运行在进行期间保存在磁盘上，位于数据文件夹的 `runs/` 下，每个项目一个文件（`packages/kernel/src/keptRuns.ts`）：入队时的任务、已完成请求的结果，以及服务商接下的那个请求由后端交出的状态。退出应用时先停插件、再停运行，所以后端不会收到取消；项目再次打开时，保存的运行重新入队：带状态的请求交给后端的 `resume` 收取结果，其余的重新运行。运行结束、失败或被取消后就不再保存；打开另一个项目会取消前一个项目的运行。

图片通过 `importImage`（页面手里的字节）或 `importUrl`（内核自己下载的 http 或 https 地址，最多 50 MB、30 秒，`packages/kernel/src/fetchPicture.ts`；GIF、AVIF、HEIF 和 TIFF 转成 PNG）进入项目。之后 `pictureInfo` 给出存下的图的尺寸和文件里带的配方（`embedded.ts`）：PiCreation 自己的，A1111 和 Forge 的 `parameters`（PNG 文本、EXIF UserComment 或 XMP），或 ComfyUI 的 `prompt` 或 `workflow` 图，叠加在新图默认的配方上。这样的图导入时带着这份配方，可以重新生成。在画布上，粘贴或拖入（`canvas/incoming.ts`）可以带来在 PiCreation 里复制的图、图片文件、复制或拖入的网页中的图片或图片地址、配方文件的文本，其他文字则作为新图的描述；图片落在指针周围，不与其他图重叠，落在一张图的左边缘时像连线一样成为它的输入。

画布（`apps/desktop/src/renderer/canvas/`）是 DOM，由一个 CSS 变换（即摄像机）移动。它分成几个有名字的层来画（世界里的分组、连线、图、线端和各种条，屏幕上的小地图角落、底边和舞台），每层都是一个错误边界（`canvas/Mount.tsx`），某一块出错时只有它所在的层消失，并记一条 `[mount <id>]` 日志。选中的图下方，以及还没生成的新图下方，有一条配方条，放大多数生成要用的设置。打开一张图时，同一个摄像机倾斜进 3D，在图下方叠出几张和图一样大的卡片，每张对应一组不常改的设置（采样、LoRA、模型、输入），卡片上只写这一层是什么。摄像机一次正对一张卡片，旁边的面板用来改这张卡片的设置。用非云端后端的模型生成图片时（`renderer/gpuBusy.ts`），装饰保持静止，把 GPU 留给生成：星空和噪点面纱停在最后一帧，不再放出星光粒子，页面根元素上的 `.gpu-busy` 关掉循环的 CSS 动画。

视频在鼠标移上去或被选中前显示封面图，之后静音播放，底部有进度条可拖动，角上显示时长；它较早的结果以封面图叠在下面，对比时视频并排播放。有模型能生成视频时，配方条提供“视频”选项，之后只列出该模型接受的模型、尺寸、时长和帧率；后端给出估价时，配方条显示一次运行的预计花费，每个结果也显示它的花费。有价格的模型的运行在排队或运行时，运行状态带着它的预计花费（`packages/kernel/src/estimate.ts`：排队时向后端检查，乘以张数），生成出结果后改为到目前为止的实际花费；图的状态和队列都显示它，队列还汇总所有进行中的运行。队列面板和设置的“引擎”分区按币种汇总项目中现存结果的花费（`projectCost`），所以删掉一张图，它的花费也随之扣除；编辑步骤的输出记着它那次引擎调用的花费，图还带着这个步骤时就计入，且只保留最近一次输出。预算是一项偏好设置，一个金额和一种币种，对每个项目都适用。页面开始生成前（运行、新图、变体，或用多个模型生成，后者在新图加入前作为一组一起计算；`apps/desktop/src/renderer/actions/budget.ts`），只对有价格的模型，向后端的检查询问每张图以及已在排队或运行的每张图的预计花费，乘以张数；运行一张图的编辑步骤前，向内核询问过时步骤的预计花费（`stepsCost`：按这些步骤会发出的每次引擎调用及其绘制尺寸向后端检查，分块时每块算一次，算到第一个无法运行的步骤为止）。若加上项目在预算币种下的已有花费会超过预算（`pastBudget`），用浏览器的确认框问用户是否仍要继续。其他币种的花费一概不计，因为没有汇率。

## 导出与分享

图片有四种方式离开应用，取的都是图显示的样子（经过编辑步骤之后），或者喜欢但没在显示的候选图生成时的样子（`packages/kernel/src/delivery.ts`、`shares.ts`、`zip.ts`，以及 `src/shared/delivery.ts` 和 `recipe.ts`）。页面通过同一张卡片发起，卡片从按下的按钮展开（`apps/desktop/src/renderer/chrome/ExportCard.tsx`）。

- 视频和声音按后端生成的原文件复制，不受所选格式、尺寸和元数据影响；拼图用视频的封面图，分享链接不接受视频和声音。
- 导出：sharp 把每张图编码为 PNG、JPEG 或 WebP，尺寸可以是原始、指定长边（不放大）或倍数，文件名按 `{name}`、`{n}`、`{seed}`、`{date}` 组成的规则生成，不覆盖已有文件。保留配方时，PNG 带两个 iTXt 块：`parameters` 是其他图像工具读取的文本格式，`picreation` 是 JSON；JPEG 和 WebP 以 XMP 带同样内容。不保留时文件不带任何元数据。内核写入它所在机器上的文件夹，并通过 `export` 报告进度；或者用 `ZipWriter`（不压缩条目、UTF-8 文件名、不支持 zip64）流式输出一个 zip。
- 拼图：把多张图排成网格的一张图，顶部是标题和日期，每张图下方是名称以及模型、步数和种子；文字由 sharp 以 SVG 绘制，使用系统的 sans-serif 字体。
- 配方文件：`.picreation-recipe.json`，带版本号并用 zod 校验，保存图的配方、编辑步骤的设置（不含蒙版）以及图之间的连线。页面负责写出和读取；导入时把这些图作为一步可撤销的粘贴加到画布上，尚未生成。
- 分享链接：若干张图的快照，带自己的密钥，按项目保存在数据文件夹的 `shares/` 中，无论打开的是哪个项目都可访问。`/s/<id>?k=<密钥>` 返回 `share.html`，这是和应用页面一起构建的一个小页面；凭密钥可以访问 `GET /s/<id>/data`、`GET /s/<id>/p/<n>` 和 `/t/<n>`（原图和 512 px 的缩略图）、`POST /s/<id>/like`，以及 `share.html` 引用的文件，其他一概不能访问。访客的喜欢（可附名字）和访问次数记在分享上，不写进项目。链接使用页面访问内核时的地址，所以页面在 127.0.0.1 上时会说明链接只在本机可用。

## 插件

内核的插件管理器（`packages/kernel/src/pluginManager.ts`）负责查找插件、为每个已启用的插件启动一个进程，并保管它们的设置和凭据。内核打开项目后，读取内置插件文件夹（`--builtin-plugins`：桌面应用从源码运行时是工作区的 `plugins/`）、用户安装的插件所在的文件夹，以及每个 `--plugins` 文件夹（桌面应用传入 `PICREATION_PLUGIN_DIRS` 里的文件夹，分隔方式同 `PATH`）下的 `<文件夹>/<插件>/manifest.json`。manifest 包含值为 2 的 `schemaVersion`、形如 `publisher.name` 的 `id`、`version`、`name`、`engines` 下要求的 plugin-api 版本范围（`^` 形式）、可选的、位于插件文件夹内的 `host` 入口（`packages/plugin-api/src/manifest.ts`），以及 `contributes` 下它给应用添加的东西：`backends`、`settings`、`credentials`、`mirrors`、`editSteps`、`modelFamilies`（模型库能分辨的模型系列）、`toolFolders`（其他工具默认存放模型文件的位置）和 `agentProviders`。应用自己的 `modelFamilies` 和 `toolFolders` 也用同样的形式声明（`packages/kernel/src/appManifest.ts`）。`mirrors` 列出下载镜像规则的 JSON 文件（`contributions/mirrors.ts`）：上游及其拥有的规范 URL，以及按模板（`{name}` 是一段路径，`{name*}` 是其余部分）改写这些 URL 的镜像；每个模板都是 https 加字面主机名，每条改写都带一个必须原样重现的示例。`packages/kernel/src/net/mirrors.ts` 合并所有插件的这些文件（id 重复时先声明的生效，超出所属上游的规则被去掉），并把一个文件的规范 URL 展开成依次尝试的来源：用户选定的镜像，然后是规范 URL；只有已知 SHA-256 的文件，才接着加上精确镜像，最后是可能内容不同的宽松镜像。每当贡献变化，内核重新读取已启用插件的这些文件（`net/rules.ts`），去掉的文件或规则写进日志；由网络服务使用它们（见「模型与下载」）。内置规则是一个没有宿主代码的插件（`plugins/mirrors`）：Hugging Face、GitHub、Python 构建、PyPI 及其 NVIDIA 软件包元数据、PyTorch 安装包和 Node.js。编辑步骤声明名称、颜色、编辑什么（图片、视频）、需要的引擎任务、带默认值的设置字段，以及至多一个绑定应用自有叠加工具（遮罩、扩展边界、裁剪框、剪切范围）的字段；它的 host 代码实现 `packages/plugin-api/src/editSteps.ts` 里的运行器接口。内核目前只为编辑步骤建索引，还不运行它们；下文的四种内置步骤仍来自 `shared/steps.ts`。每类贡献在 `packages/plugin-api/src/contributions/` 下有自己的 schema 文件，用 `defineKind` 定义，并列在该文件夹的 `index.ts` 里；应用不认识的类型会被拒绝。设置、凭据以及插件向用户要的其他字段，都由 `contributions/fields.ts` 里唯一的一份字段 schema 构成。0.x 期间，plugin-api 只做增补时升补丁号，有破坏性改动时升次版本号，因为 `^` 范围固定次版本号。插件文件夹可以是链接；但 host 入口或镜像规则文件若经链接指到插件文件夹之外，则不认。读不出来、不合法、要求别的 plugin-api 版本、id 重复，或 host 入口不存在的插件会被跳过，原因写进日志。

内核给每份 manifest 的贡献建一个索引（`packages/kernel/src/contributions.ts`）：先是应用自己的 manifest（`appManifest.ts`），再是找到的每个插件，无论启用与否；每一项记着所属插件、类型、id、插件版本以及是否启用。没有 host 代码的插件也算启用。插件管理器每次（重新）加载时重建索引，设置、凭据和后端都从索引里读；内核把整个索引推到 `contributions` 频道，也放进会话里。索引只有声明，从不包含凭据的值。某个已启用插件声明的后端 id 如果已经被应用或另一个已启用插件声明过，这一项不进索引，原因写进日志，并列在插件问题里。

后端（`packages/plugin-api/src/backend.ts`）在目录里说明它能提供什么：它的模型，每个模型具备的能力（文生图或文生视频、重绘、局部重绘、参考图、构图控制、由首帧和尾帧生成视频、声音……）、接受的取值（尺寸、步数、时长、帧率）以及一次生成通常耗时多久。能力是一个名字，不是固定的清单：已知的能力还包括去除背景、选出物体、按描述修改图片、给视频插帧、放大视频、给视频配声音和朗读文字；步骤插件和后端也可以约定新的能力。这类任务的请求在 `task` 里写明能力，在 `media` 里给出要处理的文件，其余参数放在 `params` 里。内核的 `Backends.task` 先用步骤选定的模型；没有选定时，图片本身的模型能做就用它；否则依次在当前后端、就绪的本地后端、就绪的云端后端里找第一个能做的模型。`checkTask` 说明由谁运行、大约花费多少。请求说明要生成什么，并写进指定的文件夹；`generate` 返回生成的文件（图片、视频或声音，附尺寸、时长、帧率、类型，以及视频的封面图）、所用种子和花费。服务商接下任务后，后端交出用来重新找到它的状态（`JobContext.submitted`），重启后由 `resume` 据此完成。`check` 在运行前说明能否运行、大约多久和大约花费多少；`balance` 给出账户余额。演示后端（`plugins/fake-backend`）按描述里的词和参数画一张场景，每一步耗时 `PICREATION_MOCK_STEP_MS`；它还有一个视频模型，像服务商的任务一样运行：提交、轮询 30 步的时间、计费，最后写成由未压缩（I_PCM）帧组成的 H.264 MP4，不需要编码器。它的图片模型还能去除背景（固定的椭圆形蒙版）、选出物体（第一个点周围的圆）和按描述修改图片（偏暖的色调）。

大多数云端后端是一份服务商定义（`packages/provider-kit/src/definition.ts`）：用 zod 校验、以 `schemaVersion` 标明版本的 JSON，写明各区域的 API 地址、请求如何登录（用插件凭据填写的请求头或查询参数）、各个模型及其能力、取值限制、通常耗时和价格规则（按次、按秒或按百万像素，可按档位、尺寸和能力区分），以及每种能力由哪个操作完成。操作用模板从 `GenerateRequest` 写出请求（描述、尺寸、宽高比、种子、时长，输入图片可作为 data URL、base64、multipart 文件或先上传，蒙版也可转成某些 API 要求的透明蒙版），再按路径读取应答：要么直接拿到文件，要么记下任务 id，以逐渐变长的间隔轮询、取回结果，并能取消。出错的应答按定义列出的错误码（安全审核拒绝、余额不足、密钥错误）或按状态码变成正式的中文提示；429，以及带 Retry-After 的 503，按要求的时间等待，没有说明时按指数退避，最多再试三次。记录的花费以应答给出的为准，没有时用估算值。插件调用 `context.providers.define(definition, hooks)`，其中小的钩子函数处理定义表达不了的变量或应答，再注册得到的后端。这套实现放在应用里而不是每个插件里，因为安装后的插件没有 `node_modules`；插件的测试用 `@picreation/provider-kit/testing` 运行自己的定义：一个按 fixture 应答的本地 HTTP 服务器，所有请求不论原本发往哪个主机都会发到它。内置的服务商有 fal.ai、OpenAI、Black Forest Labs、Google Gemini 和火山方舟（`plugins/provider-*`），各自的 README 列出编写时依据的 API 文档。

用户自己运行的出图服务也是后端，各是一个直接使用该服务 API 的插件，而不是服务商定义，因为它们能提供什么取决于服务上装了什么：`plugins/backend-a1111` 连接以 `--api` 启动的 AUTOMATIC1111 或 Forge WebUI；`plugins/backend-comfyui` 连接 ComfyUI，其中的 checkpoint 用内置工作流运行，用户以 API 格式导出的工作流各自成为一个模型。两者的地址都写在各自的凭据里，插件通过 `context.credentials` 读取它来列出服务提供的内容，并每 30 秒重新读取一次。对没有 ComfyUI 的用户，ComfyUI 插件把固定版本的 ComfyUI 作为引擎安装在自己的数据文件夹里：用 uv 和应用提供的 Python 建虚拟环境，装上适配本机 CUDA 的 PyTorch，再在本机的空闲端口上运行它，并把模型库的文件夹作为它的额外模型路径，模型共用而不复制。用到的接口、ComfyUI 如何填写导入的工作流，以及尚未确定的地方，见各自的 README。

页面能看到所有就绪后端的模型，排在当前后端的模型之后，每个模型都标明由哪个后端运行；生成、检查和编辑步骤都交给提供该配方所用模型的后端，所以本地模型和云端模型可以在同一张画布上并用。模型选择按后端分组，云端后端标有「云端」并显示每次的价格，还缺 API 密钥的后端会链接到它所属插件的设置。每个模型旁有一个开关，可把它加进这次生成：图片用自己的模型生成，旁边再为每个加进来的模型各新建一张图，输入相同，配方按该模型调整。预估把各模型的检查结果相加（`check` 可以接收图片自身之外的配方）。全部生成完后，如果它们仍被选中，就并排对比，每张标明生成它的模型和后端。

diffusers 后端（`plugins/backend-diffusers`）在本机显卡上用 Python 运行 Hugging Face diffusers。它的 Python 环境是它的库里唯一的引擎项，只在用户要求时安装：由 uv 对插件的 `python/` 项目执行 `uv sync --frozen`（`uv.lock` 锁定了每个软件包），装进插件数据文件夹里的 `env/`，使用 uv 下载到数据文件夹并留在那里的 Python 3.12，不用本机已有的（它的主人可能会卸载它）；驱动为 580 或更新且显卡为 Turing 或更新时用 CUDA 13.0 版的 PyTorch，否则用 CUDA 12.6 版。uv 的下载缓存放在数据文件夹里，安装完成后删除；按旧锁文件装的环境在更新之前不会使用。它的服务（`python/server.py`）在标准输入输出上每行收发一个 JSON 对象，标准错误留给 Python 和各个库，写进应用的日志；它在第一次生成时启动，标准输入关闭时退出，并让上一次用的模型留在内存里。它运行模型库里 SD 1.5、SDXL、SD 3 和 Flux 的 diffusers 文件夹，以及 SD 1.5 和 SDXL 的单个检查点文件（diffusers 会从 Hugging Face 取一次它的管线配置，存进数据文件夹），并可加上与模型同一系列的 LoRA；权重和已占用的显存放得下时整个放在显卡上，否则一次只放一个模型，再不行就逐层放入。文生图、重绘和局部重绘共用已加载的模型；SD 1.5 和 SDXL 采样时用一个固定矩阵把潜变量换算成预览，不经过 VAE。

插件连接服务商需要的东西，比如 API 密钥、令牌、区域或地址，在清单的 `contributes.credentials` 下声明，类型为 `secret` 或 `text`，并注明是否选填。内核把它们放在项目和偏好设置之外，存在 `SecretStore` 里（`packages/kernel/src/secrets.ts`）：默认是数据文件夹里一个 AES-256-GCM 加密文件，只有当前用户可读，密钥由本机和当前账户派生，复制到别处无法打开；有系统钥匙串的外壳可以通过 `KernelOptions.secrets` 传入自己的实现。每次调用都会把它们交给后端，插件在运行之外需要它们时（比如列出某台服务器上的模型要用它的地址）通过 `context.credentials` 读取；缺少非选填的凭据时拒绝运行。页面用 `saveCredential` 设置凭据，在设置里当前后端和每个插件下都能填写；保存后，密钥只显示为已保存，不会把值发回页面。

内置 Agent 的登录方式也是数据：`contributes.agentProviders` 列出 JSON 文件（`contributions/agentProviders.ts`），每种登录方式一个，写明用哪个 pi 提供方（应用自带的 `anthropic`、`openai` 或 `openrouter`）、有哪些登录方法（`api_key`、`oauth`）、请求按量计费还是由用户的订阅支付，以及一个用捕获组表示模型版本的模式。`latestModel`（`packages/agent/src/latest.ts`）在提供方的模型列表里挑模式匹配的最高版本，所以默认模型会跟上新发布；只有列表为空时才用文件里的备用模型。`plugins/agent-providers` 提供用 API 密钥登录的 Anthropic、用 ChatGPT 登录和 OpenRouter，每种一个文件，可以单独去掉。`createAgentModels`（`packages/agent/src/providers.ts`）只把文件列出的登录方法交给 pi，Anthropic 永远不提供 Claude.ai 登录（Anthropic 的条款禁止其他应用提供）。要求这种登录的文件，或者和前面的文件 id 相同、用同一个 pi 提供方的文件（pi 每个提供方只存一份凭据），会被略过，连同原因放进 `skipped`，由内核记进日志、列进插件问题；前面那个文件照常可用。凭据以 JSON 存在内核密钥库的 `picreation.agent.credentials` 下，从不写进 pi 的 `~/.pi`，写入按提供方排队，不同提供方之间也排队；Agent 通过 `AgentSecrets` 按命名空间读写密钥库，内核要在所有写入方共用的那份内存副本上实现它，因为自己读写文件的视图会被下一次保存的插件凭据覆盖；环境变量里的密钥（比如 `ANTHROPIC_API_KEY`）不算数。内核还没有读取这些文件。

`BuiltInAgent`（`packages/agent/src/agent.ts`）是内置 Agent 的一段对话，跑在 pi 的 Agent 循环（`@earendil-works/pi-agent-core`）上，对应一个项目和一个页面；内核要为每一对保留一个，「新对话」时换一个新的。一轮就是一次 `prompt(text, options)`：先解析 options 指定的提供方的模型，发出用户的话，画布说明作为数据放在同一条消息前面的 `<canvas>` 块里，从不作为系统消息（系统提示和之前的消息保持发出时的样子，提供方的提示缓存因此仍然有效），然后通过 `ToolHost` 依次执行模型调用的工具。`ToolHost` 每次调用都拿到轮次 id 和页面，所有策略都在它那里：Agent 包不决定一次调用能做什么。轮次进行中用 `steer` 发的消息会进入模型的下一次请求；发进一个失败或被停止的轮次的消息会被丢掉。`abort` 把停止信号传给正在运行的工具，之后不再请求模型，在第一次请求之前停止也一样。`onUsage` 收到每次回复的费用（美元）和提供方的计费方式，内核据此对照本轮上限并决定是否停止；`onEvent` 收到轮次开始、每个工具的开始（标签和参数）和结束（标签和结果的第一行）、模型的回复，以及完成、出错、已停止三者之一。工具失败时，错误结果交给模型，轮次继续；轮次的 `error` 指模型请求失败。请求不带指向 pi 的来源标识。内核还没有用到它。

每个插件的 host 入口在它自己的进程里运行，由内核 fork 出来（`packages/kernel/src/pluginHost.ts`，运行 `src/plugin-host/`）；没有 host 入口的插件没有进程。进程 import 入口并调用 `activate(context)`；抛错，或加载加 `activate` 超过 10 秒没完成的入口会被报告为启动失败。host 入口是 TypeScript，由 Node 的类型剥离直接运行，所以只能用可擦除的语法（`tsconfig.base.json` 里的 `erasableSyntaxOnly`）。插件进程只拿到程序运行所需的环境变量（路径、主目录和临时文件夹、语言区域、XDG 文件夹、代理、GPU 选择、共享库路径、额外的 TLS 根证书和 Windows 系统文件夹），以及个别插件按名字读取的几个，绝不会拿到内核的令牌。启用或停用、安装或卸载一个插件，只启动或停止这个插件的进程，其他插件照常运行，进行中的调用也不受影响。停止插件时，内核请它的进程退出：进程调用模块可选的 `deactivate()`，最多等 5 秒，然后退出；请求发出 10 秒后还没退出的，内核直接结束它。进程意外退出时，它进行中的调用失败，内核在 1 秒后重启它，10 分钟内每多一次崩溃，等待时间翻倍；10 分钟内第三次崩溃后，插件停用（`struck`），直到用户重新启用。崩溃或同步的死循环只影响它自己的插件，窗口始终正常工作。分开进程是为了隔离崩溃，而不是安全边界：每个插件进程都有用户的全部权限。

插件用 `context.log(message, level)` 写应用日志，级别为 `info`、`warn` 或 `error`（`packages/kernel/src/logs.ts`）。内核以 `kernel` 为来源记下自己的重要事件：插件激活、失败或被停用，宿主重启，跳过的插件文件夹，运行和保存失败。它在内存里保留最新的 1000 行供 `logs()` 读取，新行在 `log` 上最多每 250 ms 推送一次，并统计警告和错误，直到页面调用 `markLogsSeen()`；每一行都打印到内核的控制台，并追加到数据文件夹的 `logs/kernel.log`，超过 2 MB 后重新开始，上一份保留为 `kernel.1.log`。moss 插件记下 moss-server 的 stderr 和 `log` 事件、生成结束时 `done` 报告的警告（前面是描述的开头），以及引擎无法启动或退出。页面在角落图标行打开的面板里显示日志（`apps/desktop/src/renderer/chrome/LogPanel.tsx`），图标上标出未读的数量。

## 模型与下载

内核为所有后端和插件只维护一个模型库和一个下载队列。

模型库（`packages/kernel/src/modelLibrary.ts`）列出数据文件夹里应用自己的 `models/`（下载都放在这里），以及用户导入的文件夹和文件中的每个模型文件（`.safetensors`、`.sft`、`.gguf`、`.ckpt`、`.pt`、`.pth`）和模型文件夹；导入的内容在原处使用，从不复制。它在本机查找其他工具的模型文件夹（ComfyUI、ComfyUI Desktop、Stable Diffusion WebUI 和 Forge，连同它们额外配置的路径，以及应用和已启用插件的 `toolFolders` 声明、在本机存在的文件夹；`toolFolders.ts`），并提供共用。扫描最深进入六层文件夹，在启动时、模型库每次变动后以及页面请求时进行（页面窗口每次获得焦点时都会请求）。每一项（`packages/plugin-api/src/models.ts` 里的 `ModelEntry`）有种类（图像模型、视频模型、文本编码器、VAE、LoRA、构图适配器、文本嵌入、放大模型或其他）、能判断时的所属系列、大小、来源，以及由插件和用户填写的资料卡（名称、封面地址、触发词、推荐设置、许可、备注）。文件是什么由它的 safetensors 文件头判断：`classify.ts` 把张量名和元数据先与自己的系列表（SD 1.5、SD 2、SDXL、SD 3、Flux、Wan、HunyuanVideo、LTX-Video）对照，再依次对照应用清单声明的系列（CogVideoX、LTX-2、HunyuanVideo 1.5）和已启用插件声明的系列，声明了 `before` 的系列排在它指定的系列之前；没有系列能认出的文件和文件夹，插件还可以添加规则。diffusers 文件夹（`model_index.json`）或插件规则描述的文件夹算作一个模型；diffusers 文件夹的系列由其 pipeline 类名的开头确定。GGUF 和 pickle 文件不打开，由所在的工具文件夹（`loras/`、`vae/` 等）确定种类，否则为 `other`。每个文件是什么、以及在后台从最小的文件开始算出的 SHA-256，按路径、大小和修改时间记在 `library.json` 里，所以重新扫描只打开新增或改动过的文件；系列和上次判断时用的不同时，所有文件夹和 safetensors 文件都重新判断一遍。多处相同的内容只算一项，应用自己的那份排在前面，其余作为 `copies`；算出哈希后 id 为 `sha256:<hex>`，之前为 `path:<路径>`。只有应用自己文件夹里的模型可以删除；导入的文件夹和文件只会被移除，不会被删除。

下载队列（`downloads.ts`）按优先级、同级按请求顺序运行，默认同时两个，用户可设为 1 到 4 个；每个下载都经过网络服务（`net/service.ts`）。请求用规范 URL 指明文件；网络服务按镜像规则展开它们（用户选定的镜像在前；自动模式下，只有已知 SHA-256 的文件才用第三方镜像），健康记录（`net/health.ts`）给大文件的各个来源测速，把每个请求发给快的来源，出错的主机先冷却一段时间。传输由分块下载器（`download.ts`）完成：用 Range 请求写入 `<文件>.part`，完成的块记在 `<文件>.part.json`；请求失败时换下一个来源重试（没有这个文件的来源在本次下载中不再使用）；重定向自己跟随，不接受从 https 跳到 http；校验 SHA-256 后文件才改为正式名称。请求头按源（origin）分组，每个源都必须是某个规范 URL 的源；请求头只发给对应的源，不发给镜像，重定向离开这个源后也不再发送。下载可以暂停、继续和取消（取消会删除部分文件），每秒数次报告已下载字节、速度、剩余时间和正在提供它的镜像。队列保存在 `downloads.json` 
里，只记规范 URL，只有用户本人可读，连同每个请求的请求头（登录凭据、Cookie），下载完成或取消后删去请求头（失败的保留，以便继续），请求头从不写入日志，也不发给页面；重启后，进行中的下载从部分文件继续，按当时的规则和设置重新选择镜像。带宽限制归网络服务，它的所有传输共用；内核和插件进程发出的每个请求都经过用户设置的代理（`setGlobalProxyFromEnv`；本机地址除外）。下载到模型库文件夹的文件完成后加入模型库，带上请求方给出的来源和资料卡；来源记规范 URL，如果实际是别的地址或镜像提供的，也记下那个地址和镜像名。运行环境（`components.ts`）和插件的 `net.download` 仍自行下载。

插件通过 `context.models`（`list`、按种类和系列查找的 `find`、`onChange`、在原处登记文件或说明文件是什么的 `register`、添加规则的 `classify`）和 `context.downloads`（`enqueue`、`finished`、`list`、`onProgress`、`cancel`）使用两者；每个插件进程保存模型库和队列的副本，由内核在激活它的插件前以及每次变动后发送；下载的文件只能放在模型库文件夹或插件自己的文件夹里。`net.download` 仍用于插件需要等待的小文件。moss 插件把目录里的文件作为下载提供，下载到模型库，并从模型库中找自己的模型：它的模型包（含 `transformer/`、`text_encoder/`、`tokenizer/` 和 `vae/` 的文件夹，由它添加的规则描述），以及不属于其他系列的 safetensors 文件，它会向引擎询问这些文件，再把引擎判断的结果告诉模型库。设置里，「模型」按种类显示模型库，提供搜索、种类筛选、各种类的磁盘占用、模型文件夹和发现的工具文件夹，以及后端提供下载的模型；「下载」显示队列和网络设置，有下载任务时，角落图标行里的图标也能打开它。

## 包边界

`eslint.config.mjs` 会拦下越界的包 import；用相对路径引用其他包的情况靠审查发现。规则已经覆盖了还没建的包，所以从它们的第一个文件起就生效。

| 代码所在                     | 可以 import                                                                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/starry`            | 不依赖其他工作区包，不依赖 Electron                                                                                                            |
| `packages/plugin-api`        | 不依赖任何工作区包、Node 或 Electron                                                                                                           |
| `packages/core`              | 只能依赖 `@picreation/plugin-api`；不依赖 Node 和 Electron                                                                                     |
| `packages/provider-kit`      | 只依赖 `@picreation/plugin-api`；不依赖 Electron                                                                                               |
| `packages/agent`             | 只依赖 `@picreation/plugin-api`，不 import 内核代码；pi 的提供方逐个从子路径导入，不用 `providers/all`，也不用 GitHub Copilot；不依赖 Electron |
| `packages/kernel`            | `@picreation/core`、`@picreation/plugin-api`、`@picreation/provider-kit` 和 `@picreation/agent`；不依赖 Electron                               |
| `packages/kernel/src/shared` | `@picreation/core` 和 `@picreation/plugin-api`；不依赖 Node，也不 import `shared/` 以外的内核代码                                              |
| `plugins/*`                  | `@picreation/plugin-api`，界面部分可以用 `@picreation/starry`；测试还可以用 `@picreation/provider-kit`                                         |
| `apps/desktop/src/renderer`  | 不依赖 Electron 和 Node；内核只能用 `@picreation/kernel/shared/*`，其余走 HTTP；不 import 主进程或 preload 的代码                              |

## 工具链

Node 和 pnpm 的版本固定在 `.nvmrc` 和 `package.json` 里。TypeScript 停在 6.0，因为 typescript-eslint 还不支持 7。ESLint 查 bug 并守住上面的边界，Prettier 管格式，Vitest 跑紧挨源文件的测试，knip 报告没用到的代码和依赖，jscpd 报告重复代码。Vite 把内核构建到 `packages/kernel/dist`，electron-vite 构建外壳和页面；`pnpm build` 两者都跑。Playwright 在端到端测试里驱动构建好的应用，并在 `browser.e2e.ts` 里用 Chrome 驱动单独运行的内核；在 Linux 上每个测试 worker 给应用起一个自己的 Xvfb（`apps/desktop/e2e/app.ts`），所以不会在桌面上开窗口，worker 之间也不共用指针和剪贴板。
