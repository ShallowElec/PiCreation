# Common models

Tells the app the families of common base models, and where other apps keep model files. The manifest holds the facts; this says where those come from that its JSON cannot.

- `promptLanguages` is stated only with a source. SD 1.5: its [model card](https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5) says "Language(s): English". SDXL: its card says nothing; in our own comparison a Chinese prompt gave pictures of something else, and the same words in English the right ones.
- SDXL starts at 25 steps, CFG 7, DPM++ 2M, Karras. Its negative prompt names faults, not a style.
- SD 1.5 uses the size and CFG of the [CompVis SD 1.x example](https://github.com/CompVis/stable-diffusion/blob/main/scripts/txt2img.py). We did not compare samplers or negative prompts for it.

## SDXL comparison

Two reviewers independently ranked shuffled pictures from SDXL Base 1.0 on an RTX A6000. Each group used the same prompt and seed. The three scenes were a street-corner bookshop, a forest stream in watercolour and a fisher at dawn, each with four seeds. Reviewers looked for a match to the prompt, visible faults and sharpness.

Of the 60 pictures, the Chinese prompt ranked last in all 12 groups for both reviewers. With the same English prompt and the same negative prompt, the start above beat 50 steps, CFG 5, Euler in 20 of 24 judgments. Without the negative prompt it won 17 of 24. At the chosen start, adding the negative prompt won 18 of 24. These are paired comparisons of two recipes, not evidence for any one setting in isolation.

The other 64 results were two local edits at four seeds, with a third or a half of the shorter side as context and 0%, 2%, 4% or 8% edge transition. Both reviewers chose 8% for the black cat at all four seeds: ears and paws were less likely to be cut off. For the matcha they chose 4% at three seeds and 8% at one. At 8%, green could spill onto the white rim. New edits therefore start at 4%; try 8% when replacing a whole subject. The smaller context won 26 of 32 paired judgments for the cat. Both contexts gave identical files for the cup, so it contributed no vote on context.

## Diffusers prompt examples

PiCreation's Diffusers plugin ran on an RTX A6000 with Diffusers 0.43.0 and PyTorch 2.14.1+cu130. Each prompt got one picture per model at 512×512, Euler, seed 42, without a negative prompt or LoRA. SD 1.5 used `v1-5-pruned-emaonly.safetensors` at 25 steps, CFG 7, not the CPU starter GGUF. SDXL Turbo used the fp16 Diffusers folder at 4 steps, CFG 1. These examples do not estimate success rates.

- `正面彩照，橘猫坐在蓝门前，右边的白牌写着“春风”。` gave a woman on SD 1.5 and a bird among blossoms on Turbo. `A front view color photograph of an orange cat sitting in front of a blue door. A white sign on the right reads “春风”.` gave an orange cat with a blue door frame on SD 1.5 and a cat and blue door on Turbo. Neither language produced a legible 春风 on either model.
- At a bus stop we asked for a woman in a yellow raincoat with a red umbrella on the left and a man in a blue jacket with a blue suitcase on the right. SD 1.5 reversed their positions. Turbo got the raincoat and umbrella on the left but dressed the man in yellow too. Neither showed the blue suitcase.
- In a long description of a lighthouse at sunset, the last sentence put a pink elephant in the foreground. Retokenizing with each model's CLIP tokenizer showed that the prompt took 101 tokens and the 77 retained, including special tokens, omitted that sentence. Neither picture showed the elephant.

## GGUF editing examples

These runs used stable-diffusion.cpp `e637c7b` on an RTX A6000 with Euler, 4 steps and CFG 1. The observations apply to these quantized models and inputs.

- FLUX.2 klein 4B Q4_0, not Base: at 1360×768, seeds 1 and 2, all eight edits followed their instructions: “雨衣换成黄色”, “让她戴上眼镜”, “去掉桌上的信” and “改成夜晚”. This tested following Chinese instructions, not lettering. With a two-person layout on a pier and two character references at 1344×768, seeds 1 through 6, five pictures showed two people and one showed an extra person in orange.
- Qwen-Image-Edit-2511 Q4_K_M with the Lightning LoRA at weight 1, flow shift 3, seed 1: at 1344×768 we asked the woman in image 2 and captain in image 3 to look at each other on the pier in image 1. They stood facing each other on the pier. At 1376×768, “Remove the envelope.” removed it from the desk while the window, lamp and boat remained visible.
