# PiCreation

![PiCreation：女孩穿过三个画框，从海边跃过夜晚的港口，跑进樱花里](.github/images/cover.zh-CN.webp)

[English](README.md) | 简体中文

本地优先的 AI 图像创作工作台：在一张无限画布上，用节点组织生成、编辑和参考，模型以插件形式接入，内置 Agent 可以完成你在画布上能做的一切。

项目还在早期，变化很快，但已经可以运行：`pnpm install` 后用 `pnpm dev` 打开桌面应用。核心是一个独立的内核，它同时把应用提供给浏览器，所以可以跑在有显卡的机器上，在任何地方使用（见 [ARCHITECTURE.zh-CN.md](ARCHITECTURE.zh-CN.md)）。

参与开发请先阅读 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。

采用 Apache-2.0 许可，见 [LICENSE](LICENSE)。

## 运行服务器

PiCreation 服务器让几个人共用一台有显卡的机器，各自有自己的项目，用浏览器或桌面应用访问。它运行在 Linux x64 和 arm64 上。

**命令。** 从发布页取得 `picreation-server-<版本>-linux-<x64|arm64>.tar.gz`，或者用 `pnpm build:server` 自己构建，用它的 `.sha256` 核对后解压并启动。它自带 Node；默认的自签证书需要 `openssl`。

```bash
tar -xzf picreation-server-<版本>-linux-x64.tar.gz
mv picreation-server-<版本>-linux-x64 ~/picreation-server
~/picreation-server/bin/picreation-server serve --root ~/picreation-data --host 0.0.0.0
```

第一次启动会在控制台打印所有者的邀请：一个链接和一个六位邀请码，在用掉之前也保存在 `<根目录>/owner-invite.txt`。打开链接、输入邀请码就成为服务器的所有者，之后在「成员」里邀请其他人。`serve --new-owner-invite` 会重新生成一个。服务器保存的一切都在 `--root` 下。

要让它一直运行，可以把 `picreation-server.service` 装成 systemd 用户服务（步骤写在文件里，包括 `loginctl enable-linger`）；没有 systemd 的地方（比如大多数租用的容器）用 `~/picreation-server/run.sh serve …` 启动。`picreation-server update <tarball> --root <目录>`（或 `--latest`，取最新的发布，下载时和服务器自己的下载一样走镜像和代理）最多等 10 分钟让运行中的任务结束（`--now` 不等），停下服务器，换上新版本，再由 systemd、`run.sh` 或 Docker 重新启动它；`update --rollback --root <目录>` 退回上一个版本。

**Docker。** 用放 tarball 的文件夹构建镜像，再加 `--gpus all` 运行；这需要宿主机装好 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)。所有者的邀请在容器日志里。更新时构建新版本的镜像，在同一个卷上启动新容器。

```bash
docker build -f tools/server/Dockerfile -t picreation-server dist/server
docker run -d --name picreation --gpus all -p 47610:47610 -v picreation-data:/data picreation-server
docker logs picreation
```

**HTTPS**，用 `--tls` 选择：

- `self-signed`：监听本机以外的地址时的默认值，浏览器会提示一次。核对控制台打印的指纹；桌面应用会记住第一个。
- `own --tls-cert <cert.pem> --tls-key <key.pem>`：用自己的证书，证书文件更新后不用重启。
- `platform --public-url https://… --trust-proxy <地址或网段>`：放在平台的 HTTPS 代理后面，代理从 `--trust-proxy` 列出的地址连过来。每次有人登录时，`<根目录>/gateway.log` 里会记下请求来自的地址（`from <地址>`）。
- `none`：明文 HTTP，只能监听 127.0.0.1，供通过 SSH 访问的人使用（`ssh -L 47610:127.0.0.1:47610 <机器>`）。

**租用的 GPU。**

- RunPod：开放 HTTP 端口 47610，用 `--tls platform --public-url https://<pod id>-47610.proxy.runpod.net --trust-proxy <地址>` 启动。把 `--root` 放在卷 `/workspace` 上。
- vast.ai：映射端口（`-p 47610:47610`）；外部通过实例页显示的共享地址和另一个端口访问，是明文 TCP，所以保留自签证书。
- AutoDL：它的服务协议规定实例的链接只能由账号本人使用，不要把链接发给别人；改为让大家通过 SSH 访问（`--tls none`，每人一条 SSH 隧道）。把 `--root` 放在数据盘 `/root/autodl-tmp` 上。
