# stable-diffusion.cpp

A backend for [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp), which runs SD, Flux, Wan and other models from GGUF and safetensors files with ggml, on NVIDIA, AMD and Intel GPUs through Vulkan, on Apple chips through Metal, and on the CPU. It does not make pictures yet: its catalog says 尚未支持生成.

## The engine

Its builds are the backend's engines in 设置 › 引擎, one per build of this system, the one that fits the GPU marked as recommended: on Windows x64 CUDA 12, Vulkan and CPU; on Linux x86_64 Vulkan and CPU; on macOS arm64 Metal. CUDA is recommended for an NVIDIA driver of 528.33 or newer, Vulkan for any other GPU the app sees and for an older NVIDIA driver, else the CPU build. The release is pinned in `host/engine.ts` (`master-1141-e637c7b`) with each build's archive, its size and SHA-256; the app's download queue fetches it from GitHub and checks it, and the plugin unpacks it into `engine/<tag>-<build>/` in its data folder. The CUDA build comes without the CUDA runtime and cuBLAS, so it loads the app's shared `cudart-12` and `cuda-12` components, which the kernel finds on the machine or downloads before it starts the server; upstream's own archive of them (563 MB) is not used. A newer release in a newer plugin shows as an update.

Once installed, the build in use starts with the plugin, and again when another is installed or chosen: `sd-server --listen-ip 127.0.0.1 --listen-port <free port> --api-key-file work/api-key --no-media-view`, in `work/` of the data folder, under the kernel's process service. Changes of the build in use are taken one after another, so only one server is ever started; a build chosen while another starts waits for that start to end, then stops it. The key is new at every start and in a file only the user reads, so other programs on the machine cannot use the server; every request but `GET /` needs it as `Authorization: Bearer`. The kernel knows the server is up once `GET /` answers, since sd-server has no health route and that is the one it answers without the key. A start that fails or a server that ends shows in the catalog with the reason, until the build in use changes or the plugin starts again. A server that ended is started again by the next `ready()` of the same program, after the kernel's restart wait (1 s, doubling up to 60 s).

Read on 2026-11-26, from the release's assets and sd-server's `README.md`, `api.md`, `main.cpp`, `runtime.cpp` and `server_access.cpp` at that tag, and by starting the Linux CPU build: it starts without a model, answers `GET /` with 200, and `/sdcpp/v1/capabilities` with 401 without the key and 200 with it.

Not settled:

- Upstream has no CUDA 13 build and no Linux CUDA build, so an NVIDIA GPU on Linux runs the Vulkan build.
- The app's GPU probe sees only NVIDIA GPUs and Apple chips, so an AMD or Intel GPU is not seen and the CPU build is recommended; the Vulkan build can be installed by hand.
- The CUDA build loads cudart and cuBLAS from the components through `PATH` (the newest 12.x wheels on PyPI, not the versions upstream ships); it has not been run on Windows yet.
- The Linux builds are linked on Ubuntu 26.04 and need a C library as new; on an older system they fail to start, with the loader's message.
- The server holds no model until a run asks for one, but it makes its ggml context at start; how much GPU memory an idle GPU build holds is not measured.
