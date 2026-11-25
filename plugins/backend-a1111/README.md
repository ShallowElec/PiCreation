# AUTOMATIC1111 / Forge

A backend for an [AUTOMATIC1111](https://github.com/AUTOMATIC1111/stable-diffusion-webui) or [Forge](https://github.com/lllyasviel/stable-diffusion-webui-forge) WebUI the user runs with `--api`. The plugin does not install or start one.

Its credentials are the WebUI's address (`http://127.0.0.1:7860` when left empty) and, for a WebUI started with `--api-auth user:password`, that login, sent as HTTP basic authentication. Every 30 s, and when the credentials change, it asks the WebUI for its checkpoints (`GET /sdapi/v1/sd-models`), samplers and schedulers; a model's id is its file's name without the extension, the name A1111 writes into a picture's `parameters` as `Model`, so a picture made there and imported runs again here (two files of the same name go by `model_name`, which has their folder).

A run is `POST /sdapi/v1/txt2img`, or `img2img` with an input picture, and its mask for inpainting (`inpainting_fill` 1, the picture under the mask). The checkpoint is chosen per request through `override_settings.sd_model_checkpoint` and stays loaded. The app names samplers as ComfyUI does (`dpmpp_2m`); A1111 lists those as aliases with `k_` in front, which is how they are matched; a sampler or scheduler the WebUI does not know is left to its default. While the request runs, `GET /sdapi/v1/progress` is asked once a second for the share done, the time left and the live preview. Cancelling sends `POST /sdapi/v1/interrupt`. The WebUI keeps nothing of a request across its own restart, so a run cut off by a restart of the app runs again.

Read on 2026-11-24, from AUTOMATIC1111's `master`: `modules/api/api.py` (routes, `encode_pil_to_base64`, progress), `modules/api/models.py`, `modules/sd_models.py` (the names a checkpoint is found by), `modules/sd_samplers_kdiffusion.py` (sampler aliases), `modules/processing.py` (`override_settings_restore_afterwards`, inpainting fields).

Not settled:

- The progress is the WebUI's, not the request's: while someone else's request runs in the same WebUI, the bar shows theirs.
- LoRAs, VAEs and ControlNet are not offered yet.
- Forge's API is taken to match A1111's for these routes; it was not tried.
