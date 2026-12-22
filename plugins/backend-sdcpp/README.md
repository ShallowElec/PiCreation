# stable-diffusion.cpp

A backend for [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp), which runs SD, Flux, Wan and other models from GGUF and safetensors files with ggml, on NVIDIA, AMD and Intel GPUs through Vulkan, on Apple chips through Metal, and on the CPU. It makes pictures with SD 1.5, SDXL, SD 3 and Flux models and FLUX.2 klein 4B, changes them as words say with the last, and makes videos from a description with Wan 2.1.

## The engine

Its builds are the backend's engines in 引擎与平台, one per build of this system, the one that fits the GPU marked as recommended: on Windows x64 CUDA 12, Vulkan and CPU; on Linux x86_64 Vulkan and CPU; on macOS arm64 Metal. CUDA is recommended for an NVIDIA driver of 528.33 or newer, Vulkan for any other GPU the app sees and for an older NVIDIA driver, else the CPU build. The release is pinned in `host/engine.ts` (`master-1141-e637c7b`) with each build's archive, its size and SHA-256; the app's download queue fetches it from GitHub and checks it, and the plugin unpacks it into `engine/<tag>-<build>/` in its data folder. The CUDA build comes without the CUDA runtime and cuBLAS, so it loads the app's shared `cudart-12` and `cuda-12` components, which the kernel finds on the machine or downloads before it starts the server; upstream's own archive of them (563 MB) is not used. A newer release in a newer plugin shows as an update.

Once installed, the build in use starts with the plugin, and again when another is installed or chosen: `sd-server --listen-ip 127.0.0.1 --listen-port <free port> --api-key-file work/api-key --no-media-view`, in `work/` of the data folder, under the kernel's process service. Changes of the build in use are taken one after another, so only one server is ever started; a build chosen while another starts waits for that start to end, then stops it. The key is new at every start and in a file only the user reads, so other programs on the machine cannot use the server; every request but `GET /` needs it as `Authorization: Bearer`. The kernel knows the server is up once `GET /` answers, since sd-server has no health route and that is the one it answers without the key. A start that fails shows in the catalog with the reason, until the build in use changes or the plugin starts again. A server that ended is started again by the next run, after the kernel's restart wait (1 s, doubling up to 60 s); the run it ended fails with the reason. A build other than the CPU one is marked as holding GPU memory.

## Models and runs

The models are the app's model library's, used where they are:

- a whole checkpoint of SD 1.5, SDXL or SD 3 (safetensors, or GGUF as sd.cpp converts it) runs on its own, as `--model`;
- a Flux.1 diffusion model runs with CLIP-L, T5-XXL and the Flux VAE, and a Wan text-to-video one (2.1's 1.3B and 14B) with UMT5-XXL and the Wan 2.1 VAE, as `--diffusion-model` beside `--clip_l`, `--t5xxl` and `--vae`;
- FLUX.2 klein 4B runs with Qwen3 4B and the Flux.2 VAE, as `--diffusion-model` beside `--llm` and `--vae`.

The parts are told apart by their headers: a text encoder by the words it knows and the width it gives them, a VAE by the channels of its latents. Family and file name decide where that says too little: Flux.1's VAE has the shapes of SD 3's, and Wan 2.1's those of Qwen-Image's. A GGUF text encoder in no tool's folder is found by its header too. Not taken for klein's parts are ComfyUI's own 4- and 8-bit packings of Qwen3 (`.comfy_quant`), which sd.cpp cannot read, and a Flux.2 VAE published without its encoder, which cannot take a picture in. A model whose parts are not all there is listed with 缺少 and the parts it lacks, and its runs are refused saying so.

Beside its builds, the plugin's library offers one model to download into the model library, so a machine with no GPU the other engines need has one it can run (`host/offers.ts`): SD 1.5 at Q8_0 as one GGUF file holding its text encoder and VAE (`second-state/stable-diffusion-v1-5-GGUF`, 1.76 GB, CreativeML OpenRAIL-M, which allows commercial use), pinned to a commit with its SHA-256. It is recommended only on a machine without an NVIDIA GPU of 6 GB of memory of its own, the least a starter plan of the other engines needs; on one that has it they run larger models far faster. It counts as there once the model library holds its bytes, wherever they are.

The library does not open GGUF files, so the plugin reads their header itself (`host/header.ts`, up to 8 MB of it): ComfyUI-GGUF's converter names the family under `general.architecture` (`flux`, `wan`, `sd3`, `sdxl`, `sd1`), and a file without it is taken for Flux or Wan when its name says so, else for a whole checkpoint, as sd.cpp's own conversions are, under the user's name for it. A Wan GGUF in a folder of picture models, such as ComfyUI's `unet/`, makes videos all the same. A header that cannot be read is logged, and the file told apart by its name.

The plugin also reads the tensors' names and shapes, of GGUF and safetensors files alike, to tell apart what shares a family's names but does not run as above. Each is listed with 暂不支持 and what it is, and refused:

- a file of SD 1.5, SDXL or SD 3 without its text encoder (`cond_stage_model.`, `conditioner.`, `text_encoders.`), such as SD 3.5's own files and every ComfyUI-GGUF file of these families;
- Wan's image-to-video models (`img_emb`, or 36 input channels in `patch_embedding`), VACE (`vace_` blocks), 2.2 TI2V 5B (48 input channels) and 2.2 A14B's experts (by name only, as they match 2.1's 14B);
- klein 9B and dev of Flux.2, both licensed for non-commercial use only (12288 and 15360 numbers a word in `txt_in`, where klein 4B takes 7680), and klein Base (by name only, as it has klein 4B's shapes and needs many more steps);
- Chroma (`double_blocks` without `vector_in`, as it takes no CLIP-L), Flux.3 (`emb_in.image`), Flux Fill (384 input channels in `img_in`), Depth and Canny (128), and Kontext (by name only, as it matches Flux.1 dev).

sd-server's API selects a model only among files under its `--model-dir` folders, sorted by kind into folders such as `checkpoints/` and `vae/`, and refuses links that lead outside them, while the library's files are wherever the user keeps them. So a run of a model other than the server's starts the server again with that model's files as its options, which take any path; runs of the same model reuse it. Runs take turns, since one would otherwise restart the server under another.

A run takes a turn on the GPU (`context.gpu`), asking for its files' size and 3 GB (a picture) or 6 GB (a video) besides, and says it holds its files' size afterwards. When another runtime needs the memory, the server is stopped, as the API has no route that unloads a model; the next run starts it again. The CPU build takes no turn.

A run is a job of the native API: `POST /sdcpp/v1/img_gen` or `/sdcpp/v1/vid_gen`, looked at every 500 ms under `GET /sdcpp/v1/jobs/{id}` for its stage, its sampling steps and its latest preview (`proj`, which needs no VAE), and called off with `POST /sdcpp/v1/jobs/{id}/cancel`, which it heeds at the next step; until then it is still looked at every 500 ms, and its progress is no longer shown. `GET /sdcpp/v1/capabilities` says whether the build encodes WebM and previews by projection. The request takes the recipe's description, negative, size (rounded to the model's grid of 8 or 16 pixels), steps, CFG (for Flux the distilled guidance, with CFG 1), shift (0 keeps the model's), seed, sampler and scheduler (`automatic` sends none, so the model's own is used), and a redraw's picture, strength and mask. FLUX.2 klein takes the description, the size and the seed alone and runs with Euler, the four steps it was distilled to and no CFG; the pictures it follows or changes go as `ref_images`, up to four, never as the picture to redraw, so a strength means nothing to it. It draws at most 1024 × 1024 pixels at once. The seed is always sent, a random one when the recipe has none, so the one used is known; sd-server's default RNG, `cuda`, gives a seed the same noise on every build and as A1111 does. The samplers are offered by the names the app's other backends use and sent as sd.cpp's (`dpmpp_2m` as `dpm++2m`, `ddim` as `ddim_trailing`). A picture comes back as a PNG. A Wan video is made at 16 frames a second with 4k + 1 frames, rounded up from the length asked (5 s is 81 frames), encoded by the server as WebM when its build can, else as MJPEG in AVI, which the app's FFmpeg component encodes as VP9 in WebM; FFmpeg also takes its first frame as the poster.

Read on 2026-11-27 from sd-server's `api.md` and `README.md` at the pinned tag (model selection, jobs, capabilities, output formats, frame counts) and `examples/common/options.h` (sampler and scheduler names).

Read on 2026-11-26, from the release's assets and sd-server's `README.md`, `api.md`, `main.cpp`, `runtime.cpp` and `server_access.cpp` at that tag, and by starting the Linux CPU build: it starts without a model, answers `GET /` with 200, and `/sdcpp/v1/capabilities` with 401 without the key and 200 with it.

Not settled:

- Upstream has no CUDA 13 build and no Linux CUDA build, so an NVIDIA GPU on Linux runs the Vulkan build.
- The app's GPU probe sees only NVIDIA GPUs and Apple chips, so an AMD or Intel GPU is not seen and the CPU build is recommended; the Vulkan build can be installed by hand.
- The CUDA build loads cudart and cuBLAS from the components through `PATH` (the newest 12.x wheels on PyPI, not the versions upstream ships); it has not been run on Windows yet.
- The Linux builds are linked on Ubuntu 26.04 and need a C library as new; on an older system they fail to start, with the loader's message.
- The server holds no model until a run asks for one, but it makes its ggml context at start; how much GPU memory an idle GPU build holds is not measured.
- Not yet run with real models: SDXL, Flux Q8 GGUF and Wan 2.1 1.3B are to be timed on an RTX 4090 Laptop GPU (16 GB), with their peak GPU memory.
- Whether starting the server again for each change of model costs more than loading the model, and whether a run's first job reports the load as `preparing`, is not measured.
- LoRAs are not offered: the API takes them only from one `--lora-model-dir`.
- Image-to-video, Wan 2.2 (TI2V 5B's own VAE, A14B's two experts), SD 3.5's separate text encoders, Flux Kontext's reference pictures and the other families sd.cpp runs are not offered; the ones above that share a family's names are listed as not supported, the other families not at all.
- What a GGUF header names is not given back to the library, so other backends and 模型库 still see a GGUF file by its folder only.
- Whether the release's builds encode WebM is not known; without it, a video goes through FFmpeg.
