# ComfyUI

A backend for [ComfyUI](https://github.com/Comfy-Org/ComfyUI): the one at the address in the plugin's credentials, else the one the plugin installs and runs itself, else one at `http://127.0.0.1:8188`. Every 30 s, and when the credentials or settings change, it asks ComfyUI what `CheckpointLoaderSimple`, `KSampler`, `LoraLoader` and `VAELoader` offer (`GET /object_info/<node>`) and reads the workflow folders again.

## The ComfyUI the plugin runs

Each release installed is an engine of the backend in 设置 › 引擎; the pinned one (`RELEASE` in `host/managed.ts`) is the one to download. Installing it downloads ComfyUI's release archive, checked against its SHA-256, through the app's download queue by its GitHub address (mirror rules can serve it), unpacks it into `comfyui/releases/<tag>/` in the plugin's data folder, and asks the kernel for the environment `comfyui` the manifest declares. The plugin runs no uv or pip: the kernel builds the environment from `python/uv.lock`, which pins the release's `requirements.txt` with hashes and PyTorch as one extra per build (cu130, cu128, cu126, cpu; macOS takes PyTorch from PyPI), picks the build the machine runs, and shows its progress, repair and rollback in 设置 › 组件. A release unpacked before is not downloaded again when only its environment failed. The new release is used from then on, and the one used before it stays installed as a second engine: 使用 on it goes back to it in one step, and `comfyui/active.json` remembers which is in use. Once the release in use has started, the releases other than it and the one to go back to are removed. Custom nodes are not installed.

Once installed it starts with the plugin, since the models it lists come from it. The kernel runs it with the environment's Python, in its release's folder, on a free port of 127.0.0.1, with `--base-directory` a folder of the plugin's (`work/`: its own models, custom nodes, inputs and outputs, kept across updates) and `--extra-model-paths-config` listing the folders of the app's model library by kind (checkpoints and diffusion models, VAEs, LoRAs, ControlNets, text encoders, embeddings, upscalers), so ComfyUI uses those files where they are, and the folder of node packs in use (`comfyui/nodes/empty/`, empty until node packs can be installed). Its address is reported once `/system_stats` answers. When the library's folders change or another release is put in use, it starts again on the next refresh or run while no run is under way, so a checkpoint downloaded into a new folder shows up and a run is never cut off; when the environment changes it is stopped at once, as the Python it runs from may be gone. A start that fails, one that takes longer than 3 minutes (the process is then ended), and a ComfyUI that ends on its own show as the engine having failed, with the reason; it is started again after 30 s, twice as long after each failure in a row up to 10 min (one that goes down within 2 min of starting counts as failing again), or at once when the library's folders change or the user presses 重试, which starts it again rather than installing anew. A ComfyUI being stopped is let exit before the next starts. On Linux it is told to end when the kernel ends; elsewhere the kernel ends it when it exits.

To move to a new release: set `RELEASE` in `host/managed.ts` (tag, archive address, SHA-256), copy that tag's `requirements.txt` into `dependencies` in `python/pyproject.toml` and set `[tool.picreation] comfyui` to the same tag (a test checks they agree), then run `uv lock` in `python/`.

## Checkpoints

Each checkpoint is a model whose id is its name in ComfyUI (`SD15/dreamshaper_8.safetensors`). It runs in a built-in workflow: CheckpointLoaderSimple, the LoRAs chained through LoraLoader, VAELoader when a VAE is chosen, CLIPTextEncode for the description and for what must not appear, KSampler, VAEDecode and PreviewImage, which leaves the picture in ComfyUI's temp folder rather than among the user's outputs. Text to image starts from EmptyLatentImage; a redraw loads the input picture, scales it to the size asked (ImageScale, lanczos, centred crop) and encodes it, with the strength as KSampler's `denoise`; an inpaint loads the mask's red channel (LoadImageMask) and keeps the latent outside it (SetLatentNoiseMask). A sampler or scheduler ComfyUI does not list, such as one picked for another backend, becomes `euler` or `normal`.

## Imported workflows

Each `.json` file in the folders under the plugin's setting 工作流文件夹 that is a workflow in API format (saved from ComfyUI with Export (API)) is a model of its own, named after the file. A file saved in the editor's format, with `nodes` and `links`, is logged and left out. Before a run the workflow is filled in from the request, and the rest stays as the file has it, the model and the sampler's name included:

- Samplers are the nodes with a `positive` and a `negative` input taken from other nodes (KSampler, KSamplerAdvanced and the like). The node each takes `positive` from gets the description in its `text` input, the node it takes `negative` from what must not appear, when that node has a `text` input (CLIPTextEncode).
- Each sampler's `seed` or `noise_seed`, `steps` and `cfg` are set where they are numbers, and with an input picture its `denoise` is the strength.
- Every node with numeric `width`, `height` and `batch_size` (EmptyLatentImage, EmptySD3LatentImage…) gets the size asked and a batch of one.
- The first LoadImage, by node id, gets the input picture; the first LoadImageMask its mask. A workflow with a LoadImage offers redrawing, with a LoadImageMask also inpainting; any other offers text to image.
- What it made is every picture its output nodes list: the ones saved (type `output`, SaveImage) when there are any, else the previews. PNG, JPEG and WebP are kept.

Custom nodes the workflow needs must be installed in ComfyUI by the user; the plugin does not install them.

## Runs

A run uploads its input pictures (`POST /upload/image`, into `input/picreation/`), opens the websocket (`/ws?clientId=<id>`), and queues the workflow (`POST /prompt`) under a prompt id it chose, with `extra_data.preview_method` `auto` so the sampler sends previews. Before the workflow is sent, the run hands the app the prompt id, the client id, the server and the seed, so a restart can pick it up. The websocket's `progress` messages give the share done, its binary frames (event 1: 4 bytes of event, 4 of format, then a JPEG or PNG) the previews, which are written as they come, and `executing` with no node the end, after which `GET /history/<id>` says whether it worked (`status`, with ComfyUI's error message when not) and which pictures it made; each is fetched from `GET /view`. Cancelling deletes the prompt from the queue (`POST /queue`) and interrupts it only if it is the one running (`POST /interrupt` with its `prompt_id`), and does both again once `/prompt` has answered when the cancel came while it was being sent.

After a restart the run opens the websocket of the same client, then looks the prompt up in the history (finished: its pictures are fetched) and the queue (still there: it is followed to its end), then the history once more, for a prompt that finished in between. A prompt that is in neither, because ComfyUI restarted too, is queued again, and so is one kept from the plugin's own ComfyUI once that has started again on another port.

A run has its turn on the GPU (`context.gpu`) from before it queues or picks up its workflow until ComfyUI has ended it, then reports the `torch_vram_total` of `GET /system_stats` as what the plugin holds, when its first device is `cuda`, `xpu`, `npu` or `mlu`: on `cpu` and `mps` that figure is the machine's RAM, and under DirectML a placeholder, so nothing is reported. When another runtime needs the GPU, the ComfyUI the last run used gets `POST /free` with `unload_models` and `free_memory`. ComfyUI only flags that and answers; its worker frees the memory on its next loop, once no workflow runs there. So the plugin then reads `/system_stats` every 250 ms and has freed the GPU, reporting what is left, once that figure is under 256 MiB or has dropped and is the same twice in a row; still held after 25 s, it fails, and the kernel stops the plugin's own ComfyUI.

`describe` gives the app's 流程 view the workflow a run would queue, built the same way but without uploading anything: the input pictures go by their file names, and a seed the run would pick is null.

Read on 2026-11-24, from ComfyUI's `server.py` (routes, the websocket, `/prompt` with a client's `prompt_id`, `/interrupt` with a `prompt_id`), `protocol.py` (binary event types), `main.py` (the history is stored before `executing` with no node is sent), `execution.py` and `latent_preview.py` (`extra_data.preview_method`), on a checkout of 0.33.

Not settled:

- Model ids are ComfyUI's checkpoint names, extension and folder included, while a picture ComfyUI made and the app imports names its model without either; such a picture does not find its checkpoint here.
- Several samplers in an imported workflow (a second, refining pass) all get the same steps, CFG and denoise.
- A workflow's own sampler, scheduler and model stay as saved; the recipe's are not used for it.
- ComfyUI without a login is assumed; one behind a proxy that asks for one cannot be reached.
- Uploaded input pictures stay in ComfyUI's `input/picreation/`.
- On Windows and macOS a kernel that is killed leaves the ComfyUI it started running.
- Going back to an earlier release keeps the environment of the plugin's lock, which pins the requirements of the release the plugin pins.
- Cancelling an install while its environment is being built stops only the engine's install; the environment's own install is cancelled in 设置 › 组件.
- The ComfyUI the plugin runs starts with the app once installed and holds a CUDA context while idle; it loads a model only for a run.
- ComfyUI publishes no source archive of its own for a release (its release assets are Windows portable 7z files), so the install takes the tag archive GitHub makes, whose SHA-256 is pinned.
- A model of the library's kind `model` is offered as a checkpoint, also when it is a diffusion model on its own, which CheckpointLoaderSimple cannot load.
