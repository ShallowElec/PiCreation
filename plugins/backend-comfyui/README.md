# ComfyUI

A backend for [ComfyUI](https://github.com/Comfy-Org/ComfyUI): the one at the address in the plugin's credentials, else the one the plugin installs and runs itself, else one at `http://127.0.0.1:8188`. Every 30 s, and when the credentials or settings change, it asks ComfyUI what `CheckpointLoaderSimple`, `KSampler`, `LoraLoader` and `VAELoader` offer (`GET /object_info/<node>`) and reads the workflow folders again.

## The ComfyUI the plugin runs

Installing it is the backend's one engine in 设置 › 引擎. The plugin downloads ComfyUI's release archive (pinned in `host/managed.ts`, checked against its SHA-256) through the app's download queue, unpacks it into `comfyui/<tag>/` in its data folder, and makes a virtual environment there with uv and the app's Python. PyTorch comes from the newest CUDA build the NVIDIA driver runs (13.0 from driver 580, 12.8 from 570, 12.6 from 525), else the CPU build, then ComfyUI's `requirements.txt`. A newer release in a newer plugin shows as an update and installs beside the old one, which is removed once the new one works. Custom nodes are not installed.

Once installed it starts with the plugin, since the models it lists come from it, on a free port of 127.0.0.1, with `--base-directory` a folder of the plugin's (`work/`: its own models, custom nodes, inputs and outputs, kept across updates) and `--extra-model-paths-config` listing the folders of the app's model library by kind (checkpoints and diffusion models, VAEs, LoRAs, ControlNets, text encoders, embeddings, upscalers), so ComfyUI uses those files where they are. When that list changes it starts again, on the next refresh or run while no run is under way, so a checkpoint downloaded into a new folder shows up and a run is never cut off. A start that fails, one that takes longer than 3 minutes (the process is then ended), and a ComfyUI that ends on its own show as the engine having failed, with the reason; it is started again after 30 s, twice as long after each failure in a row up to 10 min (one that goes down within 2 min of starting counts as failing again), or at once when the library's folders change or the user presses 重试, which starts it again rather than installing an older release anew. A ComfyUI being stopped is let exit before the next starts. On Linux it is told to end when the plugin host ends; elsewhere it is ended when the host exits normally.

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

`describe` gives the app's 流程 view the workflow a run would queue, built the same way but without uploading anything: the input pictures go by their file names, and a seed the run would pick is null.

Read on 2026-11-24, from ComfyUI's `server.py` (routes, the websocket, `/prompt` with a client's `prompt_id`, `/interrupt` with a `prompt_id`), `protocol.py` (binary event types), `main.py` (the history is stored before `executing` with no node is sent), `execution.py` and `latent_preview.py` (`extra_data.preview_method`), on a checkout of 0.33.

Not settled:

- Model ids are ComfyUI's checkpoint names, extension and folder included, while a picture ComfyUI made and the app imports names its model without either; such a picture does not find its checkpoint here.
- Several samplers in an imported workflow (a second, refining pass) all get the same steps, CFG and denoise.
- A workflow's own sampler, scheduler and model stay as saved; the recipe's are not used for it.
- ComfyUI without a login is assumed; one behind a proxy that asks for one cannot be reached.
- Uploaded input pictures stay in ComfyUI's `input/picreation/`.
- uv downloads PyTorch and the requirements without the proxy set in the app's network settings, only one in the environment.
- On Windows and macOS a plugin host that is killed leaves the ComfyUI it started running.
- The ComfyUI the plugin runs starts with the app once installed and holds a CUDA context while idle; it loads a model only for a run.
- ComfyUI publishes no source archive of its own for a release (its release assets are Windows portable 7z files), so the install takes the tag archive GitHub makes, whose SHA-256 is pinned.
- A model of the library's kind `model` is offered as a checkpoint, also when it is a diffusion model on its own, which CheckpointLoaderSimple cannot load.
