# fal.ai

A backend for [fal.ai](https://fal.ai): FLUX.1 [schnell] and [dev] (text to image, and [dev] redrawing), FLUX.1 Kontext [pro] (editing from one picture), Kling 3.0 Pro and Wan 2.2 A14B (text to video, from a first frame, and from a first and last frame). For edit steps: BiRefNet v2 (remove-background), SAM 2 (segment, from clicks), RIFE (video-interpolate), SeedVR2 (video-upscale) and MMAudio V2 (video-to-audio). The definition is `provider.json`; `host/index.ts` adds Wan's frame count, RIFE's frames between two from the multiplier, SAM 2's click labels and MMAudio's bounds, and drops pictures FLUX's safety check blacked out.

Every model runs through fal's queue: `POST https://queue.fal.run/<endpoint>`, then the `status_url`, `response_url` and `cancel_url` the submit answers, signed with `Authorization: Key <key>`. Input pictures and videos are uploaded to fal's storage first. Prices are the listed ones; fal's answers carry no cost, so the cost recorded is the estimate. MMAudio takes a length of 1 to 30 s and a seed of 0 to 65535: a longer video gets sound for its first 30 s, and a larger seed is taken modulo 65536. BiRefNet, SAM 2 and RIFE are priced per compute second and SeedVR2 per megapixel of every frame, which a price rule cannot say, so they are `unpriced` and the app shows no estimate.

Read on 2026-11-24:

- Queue API: https://fal.ai/docs/documentation/model-apis/inference/queue.md, https://fal.ai/docs/api-reference/inference-api/queue/submit.md (and `status.md`, `result.md`, `cancel.md`)
- Errors: https://fal.ai/docs/documentation/model-apis/errors.md, https://fal.ai/docs/documentation/model-apis/request-errors.md
- Files: https://fal.ai/docs/documentation/model-apis/fal-cdn.md
- Models and prices: https://fal.ai/models/fal-ai/flux/schnell/llms.txt, `fal-ai/flux/dev`, `fal-ai/flux/dev/image-to-image`, `fal-ai/flux-pro/kontext`, `fal-ai/kling-video/v3/pro/text-to-video`, `fal-ai/kling-video/v3/pro/image-to-video`, `fal-ai/wan/v2.2-a14b/text-to-video`, `fal-ai/wan/v2.2-a14b/image-to-video` (each at `https://fal.ai/models/<id>/llms.txt`)
- Edit models, read on 2026-11-26: `fal-ai/birefnet/v2`, `fal-ai/sam2/image`, `fal-ai/rife/video`, `fal-ai/seedvr/upscale/video`, `fal-ai/mmaudio-v2` (each at `https://fal.ai/models/<id>/api` and `llms.txt`)

Not settled by the docs:

- The storage upload (`POST https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3`, then a PUT to `upload_url`) is not documented as REST; it is what fal's JavaScript client (`@fal-ai/client` 1.11.0, `src/storage.js`) does.
- How a price per megapixel is rounded; the estimate counts 1024 × 1024 pixels as one megapixel, unrounded.
- The size Kling 3.0 Pro makes; the sizes offered assume 1080p.
- Typical run times are not published; the `seconds` are guesses for the progress bar.
- What SAM 2 returns with `apply_mask: false` is only called the segmented image; the mask it is taken to be is not documented.
- The balance API needs a key with billing permission, which a key made for calling models does not have, so the backend offers no balance. A key is checked with `GET https://api.fal.ai/v1/models`, which the `API` preset may call and which spends nothing. Only its 401 counts as a refused key there: fal answers a locked account, such as one whose balance ran out, with 403.
