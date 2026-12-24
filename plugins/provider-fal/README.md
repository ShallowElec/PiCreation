# fal.ai

A backend for [fal.ai](https://fal.ai): FLUX.1 [schnell] and [dev] (text to image, and [dev] redrawing), FLUX.1 Kontext [pro] (editing from one picture), Kling 3.0 Pro and MiniMax H3 Max (text to video, from a first frame, and from a first and last frame). For edit steps: BiRefNet v2 (remove-background), SAM 2 (segment, from clicks), Object Removal (erase), RIFE (video-interpolate), SeedVR2 (video-upscale) and MMAudio V2 (video-to-audio). The definition is `provider.json`; `host/index.ts` adds H3 Max's resolution in capitals, RIFE's frames between two from the multiplier, SAM 2's click labels and MMAudio's bounds, and drops pictures FLUX's safety check blacked out.

Every model runs through fal's queue: `POST https://queue.fal.run/<endpoint>`, then the `status_url`, `response_url` and `cancel_url` the submit answers, signed with `Authorization: Key <key>`. Input pictures and videos are uploaded to fal's storage first. Prices are the listed ones; fal's answers carry no cost, so the cost recorded is the estimate. MMAudio takes a length of 1 to 30 s and a seed of 0 to 65535: a longer video gets sound for its first 30 s, and a larger seed is taken modulo 65536. H3 Max's videos always have sound, which fal offers no way to turn off; from a first frame a video keeps the frame's shape, and the size chosen sets only its resolution. Its prompt goes as written, with fal's prompt expansion, which rewrites it, turned off. Object Removal runs at the best of its four qualities, fal's default, and is told not to widen the mask, since the app has. BiRefNet, SAM 2 and RIFE are priced per compute second and SeedVR2 per megapixel of every frame, which a price rule cannot say, so they are `unpriced` and the app shows no estimate.

Read on 2026-11-24:

- Queue API: https://fal.ai/docs/documentation/model-apis/inference/queue.md, https://fal.ai/docs/api-reference/inference-api/queue/submit.md (and `status.md`, `result.md`, `cancel.md`)
- Errors: https://fal.ai/docs/documentation/model-apis/errors.md, https://fal.ai/docs/documentation/model-apis/request-errors.md
- Files: https://fal.ai/docs/documentation/model-apis/fal-cdn.md
- Models and prices: https://fal.ai/models/fal-ai/flux/schnell/llms.txt, `fal-ai/flux/dev`, `fal-ai/flux/dev/image-to-image`, `fal-ai/flux-pro/kontext`, `fal-ai/kling-video/v3/pro/text-to-video`, `fal-ai/kling-video/v3/pro/image-to-video` (each at `https://fal.ai/models/<id>/llms.txt`)
- H3 Max, read on 2026-12-19: `minimax/h3-max/text-to-video` and `minimax/h3-max/image-to-video` (each at `https://fal.ai/models/<id>/api` and `llms.txt`), https://fal.ai/minimax-h3-max (24 fps, 1344×768 at 16:9 and 768p) and https://fal.ai/models/minimax/h3-max/reference-to-video (prices and output tokens)
- Edit models, read on 2026-11-26: `fal-ai/birefnet/v2`, `fal-ai/sam2/image`, `fal-ai/rife/video`, `fal-ai/seedvr/upscale/video`, `fal-ai/mmaudio-v2` (each at `https://fal.ai/models/<id>/api` and `llms.txt`)
- Object Removal, read on 2026-12-22: `fal-ai/object-removal/mask` (at `https://fal.ai/models/<id>/api` and `llms.txt`)

What becomes of a request that is cancelled or lost, read on 2026-12-23 in https://fal.ai/docs/documentation/model-apis/inference/queue, `/pricing`, `/request-errors` and `/media-expiration`:

- A cancel is answered with 200 while the request waits, and with 202 once it runs, when it "can still complete". A cancelled request has the status `COMPLETED` with an `error`, so it counts as over here; the docs do not say whether one cancelled while it ran is charged.
- A request that fails with a 5xx is never charged, one that fails with a 422 may be.
- A result is kept for an hour, one of 10 KB or more for six minutes, unless the account stores payloads.
- Submitting takes no idempotency key.
- The docs name the dashboard's Recent History for past requests, without its address; `jobsUrl` is the dashboard.

Not settled by the docs:

- The storage upload (`POST https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3`, then a PUT to `upload_url`) is not documented as REST; it is what fal's JavaScript client (`@fal-ai/client` 1.11.0, `src/storage.js`) does.
- How a price per megapixel is rounded; the estimate counts 1024 × 1024 pixels as one megapixel, unrounded.
- The size Kling 3.0 Pro makes; the sizes offered assume 1080p.
- H3 Max's sizes at 480p and 1080p; fal gives those at 768p, 1344×768 at 16:9 and 768×768 square. 832×480 at 480p is what its reference-to-video token counts imply: at 480p they are 390/1,008 of those at 768p, as 832×480 is to 1344×768 in tiles of 32 × 32 pixels. 1080p is a refinement of the 768p canvas, with the same reference-video token counts, so it is taken to keep that canvas's shape: 1890×1080. A 16:9 size such as 1280×720 then fits to 1344×768, listed first, rather than to 1080p at twice the price.
- Whether the up to 0.7 s that H3 Max may add to a video is billed; the cost recorded is that of the length asked for, which fal's reference-to-video page says it bills.
- Whether fal holds its own licence from MiniMax for H3 Max. fal marks it `license_type: commercial` but does not say; the open-weights MiniMax H3 it is post-trained from is under a community licence (https://huggingface.co/MiniMaxAI/MiniMax-H3/raw/main/LICENSE) that limits outputs, and it governs H3 Max unless fal holds a separate licence from MiniMax. The model note states the first two limits:
  - It does not license using or displaying outputs in the United States, the EU, the UK or South Korea (I.5, V.4).
  - A commercial product must show "MiniMax H3" prominently in its interface (IV.2).
  - A commercial product or service with yearly revenue over USD 20M needs prior written authorisation from MiniMax (IV.1).
- Typical run times are not published, H3 Max's denoising aside (2.46 s for 5 s at 768p, 17.63 s for 15 s at 1080p); the `seconds` are guesses for the progress bar.
- What SAM 2 returns with `apply_mask: false` is only called the segmented image; the mask it is taken to be is not documented.
- Which sizes Object Removal takes, and whether it answers in the picture's own; the app scales its answer to the picture.
- The balance API needs a key with billing permission, which a key made for calling models does not have, so the backend offers no balance. A key is checked with `GET https://api.fal.ai/v1/models`, which the `API` preset may call and which spends nothing. Only its 401 counts as a refused key there: fal answers a locked account, such as one whose balance ran out, with 403.
