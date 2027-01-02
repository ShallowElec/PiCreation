# Common models

Tells the app the families of common base models, and where other apps keep model files. The manifest holds the facts; this says where those come from that its JSON cannot.

- `promptLanguages` is stated only with a source. SD 1.5: its [model card](https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5) says "Language(s): English". SDXL: its card says nothing; in our own comparison a Chinese prompt gave pictures of something else, and the same words in English the right ones.
- SDXL starts at 25 steps, CFG 7, DPM++ 2M, Karras. Its negative prompt names faults, not a style.
- SD 1.5 starts at the CFG of its model card, with no sampler or words to avoid, as none were compared.

## SDXL comparison

Two reviewers independently ranked shuffled pictures from SDXL Base 1.0 on an RTX A6000. Each group used the same prompt and seed. The three scenes were a street-corner bookshop, a forest stream in watercolour and a fisher at dawn, each with four seeds. Reviewers looked for a match to the prompt, visible faults and sharpness.

Of the 60 pictures, the Chinese prompt ranked last in all 12 groups for both reviewers. With the same English prompt and the same negative prompt, the start above beat 50 steps, CFG 5, Euler in 20 of 24 judgments. Without the negative prompt it won 17 of 24. At the chosen start, adding the negative prompt won 18 of 24. These are paired comparisons of two recipes, not evidence for any one setting in isolation.

The other 64 results were two local edits at four seeds, with a third or a half of the shorter side as context and 0%, 2%, 4% or 8% edge transition. Both reviewers chose 8% for the black cat at all four seeds: ears and paws were less likely to be cut off. For the matcha they chose 4% at three seeds and 8% at one. At 8%, green could spill onto the white rim. New edits therefore start at 4%; try 8% when replacing a whole subject. The smaller context won 26 of 32 paired judgments for the cat. Both contexts gave identical files for the cup, so it contributed no vote on context.
