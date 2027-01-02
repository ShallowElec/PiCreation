# Google Gemini

Use a [paid Gemini API key](https://aistudio.google.com/docs/billing) from Google AI Studio. The web subscription allowance does not cover these calls, and [Google's third-party coding plan](https://aistudio.google.com/docs/google-ai-plan-in-other-apps#plan-limits) excludes image generation. Eligible personal Google AI Pro and Ultra primary subscribers can [claim Cloud credits](https://aistudio.google.com/docs/google-ai-plans#claim-api-credits) against API charges. Prepay accounts need a positive paid balance. Check the [balance](https://aistudio.google.com/billing) and [spending cap](https://aistudio.google.com/spend) first: costs beyond those credits are still billed.

[Nano Banana 3](https://aistudio.google.com/docs/models/gemini-nano-banana-3) (`gemini-nano-banana-3`) is distinct from Nano Banana Pro (`gemini-3-pro-image`) and Nano Banana 2.1 (`gemini-nano-banana-2.1`). All three generate pictures from text or references and edit by instruction. For 2.1 and Pro, the size menu selects the aspect ratio at 1K; the saved size is the picture's own. On Nano Banana 3:

- Use up to 14 input pictures. The quality tiers `turbo`, `standard` and `high` select minimal, medium and high thinking. The canvas transparency control requests an RGBA PNG; the cutout step also forces transparency and asks to keep the original framing.
- A [masked redraw](https://aistudio.google.com/docs/image-generation?generate-content=true#hard-mask-editing) sends the base and a binary mask separately. The workbench fits the region into 2048² pixels; the shorter side must be at least 512 px and the ratio no wider or taller than 8:1. Only pixels above 127 are editable. An empty selection stops before submission, and local blending keeps the original feathering. Masked redraws and cutouts request 2K without forcing an aspect ratio.
- The [documented presets](https://aistudio.google.com/docs/image-generation?generate-content=true#aspect-ratios-and-image-size) that fit the 4096 px recipe limit include all 1K shapes, 2K except 1:8 and 8:1, and square 4K. A size is an area budget, not a side length. For example, 2816×352 is 1K. Google recommends a 300-second timeout for heavy requests, hence the 100-second estimate the provider kit triples.
- The [standard output estimates](https://aistudio.google.com/docs/pricing#gemini-nano-banana-3) are $0.0336, $0.0504 and $0.1134 per 1K, 2K and 4K picture. These are not spending limits. When the [response](https://ai.google.dev/api/generate-content) breaks out image tokens, the recorded cost uses the reported input, text, thinking and image tokens. Otherwise it uses the estimate.
- Each input picture adds to an estimate: $0.0011 on Pro, as its price page says. For the other models the page gives only $1.50 per million input tokens, so each picture and mask counts as 1,120 tokens ($0.00168), which Google's [media resolution](https://ai.google.dev/gemini-api/docs/media-resolution) table gives a picture by default (read 2027-01-01). Thinking and description tokens are not in the estimate: Google says no number of them before a run.

[Image API examples](https://aistudio.google.com/docs/image-generation?generate-content=true) and prices checked 2026-12-29.

- Pictures: `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`, with the description and any input pictures as parts, answered at once with the picture as `inlineData`. A blocked description (`promptFeedback.blockReason`) or a safety `finishReason` is reported as a refusal.
- Videos with sound (Gemini Omni 1.2 Flash): `POST /v1beta/interactions` with `background: true`, then `GET /v1beta/interactions/<id>` until `completed`; the video is the base64 `data` of the `model_output` step. Cancelling calls `POST /v1beta/interactions/<id>/cancel`. Omni has no last-frame field: the two pictures go in order, with a sentence saying which frame each is, as Google's guide says to.

Requests are signed with the `x-goog-api-key` header. A key is checked with `GET /models`, which spends nothing; Google answers a wrong one with 400 `API_KEY_INVALID`. Prices for the other models are estimates.

Imagen (`:predict`) and Veo (`:predictLongRunning`) are not offered: Google shut down every Imagen 4 model on 2026-08-17 and every Veo model in the Gemini API by 2026-10-22.

Read on 2026-11-24:

- https://ai.google.dev/gemini-api/docs/image-generation, https://ai.google.dev/api/generate-content
- https://ai.google.dev/gemini-api/docs/omni, https://ai.google.dev/api/interactions-api, https://ai.google.dev/gemini-api/docs/interactions-overview
- https://ai.google.dev/gemini-api/docs/api-errors, https://ai.google.dev/gemini-api/docs/troubleshooting
- https://ai.google.dev/gemini-api/docs/pricing, https://ai.google.dev/gemini-api/docs/billing
- https://ai.google.dev/gemini-api/docs/deprecations, https://ai.google.dev/gemini-api/docs/imagen, https://ai.google.dev/gemini-api/docs/video

What becomes of a request that is cancelled or lost, read on 2026-12-23 in https://ai.google.dev/gemini-api/docs/background-execution, https://ai.google.dev/gemini-api/docs/billing and https://aistudio.google.com/docs/long-decode: a cancel is answered with `status: cancelled`, which the interaction itself shows a little later, and work done before that is paid for. The page's list of models that run in the background leaves out Omni, so that its videos can be cancelled is not confirmed. A picture's request has no job, so one whose answer was lost cannot be asked about. `jobsUrl` is AI Studio's log of interactions, which Google lists for projects of the paid tier.

Not settled by the docs:

- How a blocked video comes back, as an error or as a `failed` interaction; both are handled, but a `failed` one is reported only with Google's message.
- Whether a 429 carries a retry delay; the backend backs off 1, 2 and 4 seconds, as the troubleshooting guide asks.
