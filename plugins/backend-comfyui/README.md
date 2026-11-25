# ComfyUI

A backend for [ComfyUI](https://github.com/Comfy-Org/ComfyUI) at the address in the plugin's credentials (`http://127.0.0.1:8188` when left empty). Every 30 s, and when the credentials or settings change, it asks ComfyUI what `CheckpointLoaderSimple`, `KSampler`, `LoraLoader` and `VAELoader` offer (`GET /object_info/<node>`) and reads the workflow folders again.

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

After a restart the run opens the websocket of the same client, then looks the prompt up in the history (finished: its pictures are fetched) and the queue (still there: it is followed to its end), then the history once more, for a prompt that finished in between. A prompt that is in neither, because ComfyUI restarted too, is queued again.

Read on 2026-11-24, from ComfyUI's `server.py` (routes, the websocket, `/prompt` with a client's `prompt_id`, `/interrupt` with a `prompt_id`), `protocol.py` (binary event types), `main.py` (the history is stored before `executing` with no node is sent), `execution.py` and `latent_preview.py` (`extra_data.preview_method`), on a checkout of 0.33.

Not settled:

- Model ids are ComfyUI's checkpoint names, extension and folder included, while a picture ComfyUI made and the app imports names its model without either; such a picture does not find its checkpoint here.
- Several samplers in an imported workflow (a second, refining pass) all get the same steps, CFG and denoise.
- A workflow's own sampler, scheduler and model stay as saved; the recipe's are not used for it.
- ComfyUI without a login is assumed; one behind a proxy that asks for one cannot be reached.
- Uploaded input pictures stay in ComfyUI's `input/picreation/`.
