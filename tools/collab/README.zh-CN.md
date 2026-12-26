# PiCreation 协作服务

这个目录部署用于介绍协作者的轻量服务。两端在 WebRTC 直连失败后才申请中转。服务不保存项目文件，也不包含 Core、Kernel、插件、模型、GPU 或生成队列。

如需优先打洞，请更新本服务，在两台桌面端分别从插件目录安装「EasyTier 直连」，按需安装 EasyTier 组件，再在「协作服务」里开启「EasyTier 直连」。打洞时，DreamLife 上海发现节点和 EasyTier 默认的[第三方 STUN 服务](https://www.easytier.cn/guide/privacy.html)能看到你的公网 IP 和端口，均不中转项目数据。15 秒内未能直连时，自动尝试 WebRTC 直连，最后才用本服务的 Coturn。旧版信令服务会跳过 EasyTier。

`service.mjs` 负责协作协议。服务只监听回环地址或容器私有网络。Caddy 负责 HTTPS，并从日志中移除请求标识。Coturn 提供 STUN 和短时 TURN REST 凭据。项目数据只在所有者与受邀设备之间流转。

Compose 将信令容器放进内部网络。反代同时连接内部网络和公网网络，用于 ACME 与客户端流量。Coturn 只连接公网网络，因为中转流量需要到达对端。

## 准备服务器

使用专用 Linux 账号、空的状态目录和受信 DNS 域名。主机需要 TCP 80/443、TCP/UDP 3478/5349、UDP 49160–49200。状态目录和 TURN 配置不能放进仓库。在 `compose.env` 填入该账号的数字 UID 和 GID，这样只读的信令容器才能读取权限为 0600 的状态文件。

```sh
install -d -m 700 /srv/picreation-collab/state /srv/picreation-collab/turn-tls
umask 077
openssl rand -hex 32 > /srv/picreation-collab/turn-rest.secret
node tools/collab/service.mjs init \
  --state /srv/picreation-collab/state \
  --origin https://collab.example.com \
  --turn-uri turns:collab.example.com:5349?transport=tcp \
  --turn-secret-file /srv/picreation-collab/turn-rest.secret
cp tools/collab/deploy/turnserver.conf.example /srv/picreation-collab/turnserver.conf
chmod 600 /srv/picreation-collab/turnserver.conf /srv/picreation-collab/turn-rest.secret
```

把复制后配置中的 TURN 密钥替换为 `turn-rest.secret` 内容。服务在 `init` 时读取一次，并把它保存在受保护的状态目录中。证书与私钥放在 `turn-tls/fullchain.pem` 和 `turn-tls/privkey.pem`，只允许启动 Coturn 的账号读取。将 `deploy/compose.env.example` 复制到仓库外，填写实际绝对路径，再从这个目录用 Compose 启动。

Compose 会给 Coturn 固定地址。为 `COLLAB_PUBLIC_SUBNET` 选择未使用的私有子网，并在其中为 `TURN_CONTAINER_IP` 选择地址。复制出的 TURN 配置中，两个 `REPLACE_WITH_TURN_CONTAINER_IP` 都替换成该地址，`REPLACE_WITH_PUBLIC_IPV4` 替换成主机公网 IPv4。Docker 发布 TURN 端口时必须这样设置，中转候选地址才可达。主机在上游 NAT 后时，这个公网地址必须是上游 NAT 映射的地址。`external-ip` 的前半部分不能填写私有地址。

```sh
docker compose --env-file /srv/picreation-collab/compose.env -f tools/collab/compose.yaml up -d --build
node tools/collab/check.mjs --state /srv/picreation-collab/state
node tools/collab/check.mjs --state /srv/picreation-collab/state --url https://collab.example.com
```

单用 `--state` 只读取本机公开配置。单用 `--url` 只检查 `GET /health`，返回 `verified: false`。同时指定两项会用本机公钥核对 `POST /hello` 的签名，验证通过才返回 `verified: true`。超时限额包含两次请求的 TLS 握手和响应正文读取。

检查不会建房、申请中转凭据或读取项目。邀请真实协作者前，分别测试直连、TURN TCP/TLS 回退、邀请过期和撤销建房授权。

## 管理

双方在「设置 → 通用 → 协作服务」开启协作。所有者复制设备码，交由运维人员存为私有 PEM 文件。签发授权后，所有者将返回的 JSON 粘贴到「服务配置」，核对服务身份。升级时保留原状态目录，已有配置时再次执行 `init` 会被拒绝。

所有者打开项目，在画布点击「协作」，默认权限为「仅查看」。成员从项目页进入「协作」，粘贴邀请并检查服务身份。双方核对同一组短码后，由所有者点击「同意」。断线后使用新的邀请加入，成员可以核对本地草稿与项目版本。

服务没有 HTTP 管理接口。通过受信渠道向每位所有者单独交付建房授权。

```sh
node tools/collab/service.mjs creator issue --state /srv/picreation-collab/state --owner-key-file /srv/picreation-collab/owner-public.pem
node tools/collab/service.mjs creator rotate --state /srv/picreation-collab/state --credential <凭据 ID> --owner-key-file /srv/picreation-collab/owner-public.pem
node tools/collab/service.mjs creator revoke --state /srv/picreation-collab/state --credential <凭据 ID>
```

不要把签发输出、创建凭据、邀请、TURN 密钥、私钥或项目标题写进 shell 历史、工单和日志。所有者公钥通过权限为 0600 的 PEM 文件提供。轮换和撤销会阻止新建房间和续发中转。已建立协作由所有者在桌面中结束。

## 限额与运行

附带的 Coturn 配置使用 REST 凭据，限制每用户和全局分配数、带宽与中转端口范围，并拒绝 RFC 1918、CGNAT、回环、链路本地、基准测试网段和组播对端。信令服务限制房间、消息尺寸、有效期和 SSE 订阅数。Caddy 禁止响应缓存，并移除日志中的请求头、路径和远端地址。

这是部署模板，不会配置域名、证书、防火墙、NAT 映射、Docker 或 Coturn 密钥。不要暴露 TURN 管理接口。生产部署前应核对 Coturn 官方镜像的当前版本。
