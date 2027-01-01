# Common models

Tells the app the families of common base models, and where other apps keep model files. The manifest holds the facts; this says where those come from that its JSON cannot.

- `promptLanguages` is stated only with a source. SD 1.5: its [model card](https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5) says "Language(s): English". SDXL: its card says nothing; in our own comparison a Chinese prompt gave pictures of something else, and the same words in English the right ones.
- SDXL starts as ComfyUI's template for it does: 25 steps, CFG 7, DPM++ 2M, Karras. Its words to avoid name faults only, no style.
- SD 1.5 starts at the CFG of its model card, with no sampler or words to avoid, as none were compared.
