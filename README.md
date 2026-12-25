# PiCreation

![PiCreation: a girl leaps through three picture frames, from the sea through a harbour at night into cherry blossom](.github/images/cover.webp)

English | [简体中文](README.zh-CN.md)

A local-first AI image workbench: generation, editing and references are nodes on an infinite canvas, models plug in as plugins, and a built-in agent can do anything you can do on the canvas.

It is early and changing fast, but it runs: `pnpm install`, then `pnpm dev` opens the desktop app. The core is a standalone kernel that also serves the app to a browser, so it can run on a machine with a GPU and be used from anywhere (see [ARCHITECTURE.md](ARCHITECTURE.md)).

To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md) first.

Apache-2.0, see [LICENSE](LICENSE).

## Running a server

A PiCreation server lets several people use one machine with a GPU, each with their own projects, from a browser or the desktop app. It runs on Linux x64 and arm64.

**The command.** Take `picreation-server-<version>-linux-<x64|arm64>.tar.gz` from a release, or build it with `pnpm build:server`, check it against its `.sha256`, unpack it and start it. It brings its own Node; the default self-signed certificate needs `openssl`.

```bash
tar -xzf picreation-server-<version>-linux-x64.tar.gz
mv picreation-server-<version>-linux-x64 ~/picreation-server
~/picreation-server/bin/picreation-server serve --root ~/picreation-data --host 0.0.0.0
```

The first start prints the owner's invite to the console, a link and a six-digit invite code, also kept in `<root>/owner-invite.txt` until it is used: open the link and enter the code to become the server's owner, then invite the others from 成员. `serve --new-owner-invite` makes a new one. Everything the server keeps is under `--root`.

To keep it running, install `picreation-server.service` as a systemd user service (the steps, `loginctl enable-linger` included, are in the file), or, where there is no systemd, as in most rented containers, start it as `~/picreation-server/run.sh serve …`. `picreation-server update <tarball> --root <dir>` (or `--latest`, the newest release, downloaded through the mirrors and proxy the server's own downloads use) waits up to 10 minutes for the jobs running (`--now` does not), stops the server, puts the new version in place and lets systemd, `run.sh` or Docker start it again; `update --rollback --root <dir>` goes back to the version before.

**Docker.** Build the image from the folder holding the tarball, then run it with `--gpus all`, which needs the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) on the host. The owner's invite is in the container's log. To update, build the new version's image and start a new container on the same volume.

```bash
docker build -f tools/server/Dockerfile -t picreation-server dist/server
docker run -d --name picreation --gpus all -p 47610:47610 -v picreation-data:/data picreation-server
docker logs picreation
```

**HTTPS**, chosen with `--tls`:

- `self-signed`, the default on any address but this machine's: browsers warn once. Compare the fingerprints the console prints; the desktop app pins the first.
- `own --tls-cert <cert.pem> --tls-key <key.pem>`: your certificate, renewed files picked up without a restart.
- `platform --public-url https://… --trust-proxy <address or range>`: behind a platform's HTTPS proxy, which connects from the addresses `--trust-proxy` names. The address requests come from is in `<root>/gateway.log` (`from <address>`) at each sign-in.
- `none`: plain HTTP, on 127.0.0.1 only, for people who reach it through SSH (`ssh -L 47610:127.0.0.1:47610 <machine>`).

**Rented GPUs.**

- RunPod: expose HTTP port 47610 and serve with `--tls platform --public-url https://<pod id>-47610.proxy.runpod.net --trust-proxy <address>`. Keep `--root` on the volume, `/workspace`.
- vast.ai: map the port (`-p 47610:47610`); it is reached at another port on a shared address, shown on the instance, over plain TCP, so keep the self-signed certificate.
- AutoDL: its service agreement restricts an instance's link to the account holder, so do not hand the link out; let people in through SSH instead (`--tls none` and an SSH tunnel each). Keep `--root` on the data disk, `/root/autodl-tmp`.
