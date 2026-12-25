# syntax=docker/dockerfile:1
# The PiCreation server as an image, built from the server's tarball (`pnpm build:server`, or a release's) for each
# processor it is built for:
#   docker build -f tools/server/Dockerfile -t picreation-server dist/server
# The context is the folder holding picreation-server-<version>-linux-<x64|arm64>.tar.gz. Everything the server keeps
# is in the volume /data; run it with --gpus all, which needs the NVIDIA Container Toolkit on the host. The server's
# worker starts with --no-halt, as no gateway.json allows otherwise here: nothing in the image powers the machine off.
ARG TARGETARCH

# The LGPL FFmpeg the app downloads itself, as pinned by FFMPEG in packages/kernel/src/runtimes.ts (a test checks they
# match): LGPL keeps GPL code such as libx264 out of what is handed on.
FROM scratch AS ffmpeg-amd64
ADD --checksum=sha256:6046d6731b26f58887e953561551d254a6eec9fbca4100dfeab56e19af8328d5 https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/ffmpeg-n9.0.2-39-g7adfbe40dc-linux64-lgpl-9.0.tar.xz /ffmpeg.tar.xz

FROM scratch AS ffmpeg-arm64
ADD --checksum=sha256:3d1f66827a73ce5a446312bc4924234dc1515726d3743e2df35c0177e1f82128 https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/ffmpeg-n9.0.2-39-g7adfbe40dc-linuxarm64-lgpl-9.0.tar.xz /ffmpeg.tar.xz

FROM ffmpeg-${TARGETARCH} AS ffmpeg

# The CUDA runtime libraries for engines that load them from the system; the app brings the others itself.
FROM nvidia/cuda:12.9.2-runtime-ubuntu24.04
ARG TARGETARCH
# The image's own CUDA check would refuse to start on a driver older than its CUDA, yet the app picks the CUDA
# libraries a driver can run and runs on the CPU or in the cloud without one.
ENV NVIDIA_DISABLE_REQUIRE=1
# OpenSSH's client for remote machines, openssl for the self-signed certificate, xz for FFmpeg's archive, tini to reap
# the processes the server's own children leave. The fonts are for captions burnt into a film.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates fontconfig-config fonts-noto-cjk openssh-client openssl tini xz-utils \
  && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.13.13 /uv /uvx /usr/local/bin/
RUN --mount=type=bind,from=ffmpeg,target=/tmp/ffmpeg \
  tar -xJf /tmp/ffmpeg/ffmpeg.tar.xz -C /usr/local --strip-components=1 --wildcards '*/bin/ffmpeg' '*/bin/ffprobe'
RUN --mount=type=bind,target=/tmp/server \
  machine=$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64) \
  && mkdir /opt/picreation-server \
  && tar -xzf /tmp/server/picreation-server-*-linux-$machine.tar.gz -C /opt/picreation-server --strip-components=1 \
  && ln -s /opt/picreation-server/bin/picreation-server /usr/local/bin/picreation-server

VOLUME /data
EXPOSE 47610
# Through run.sh, which starts the server again after `picreation-server update` and stops it with the container.
ENTRYPOINT ["tini", "--", "/opt/picreation-server/run.sh"]
CMD ["serve", "--root", "/data", "--host", "0.0.0.0"]
