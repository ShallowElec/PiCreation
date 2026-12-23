# Google Gemini

A backend for Google's Gemini API with an API key from Google AI Studio: Nano Banana 2.1 and Nano Banana Pro make and edit pictures, Gemini Omni 1.2 Flash makes videos with sound from a description, a first frame, or a first and last frame. The definition is `provider.json`; `host/index.ts` keeps only the model's own steps of an interaction's answer.

- Pictures: `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`, with the description and any input pictures as parts, answered at once with the picture as `inlineData`. A blocked description (`promptFeedback.blockReason`) or a safety `finishReason` is reported as a refusal.
- Videos: `POST /v1beta/interactions` with `background: true`, then `GET /v1beta/interactions/<id>` until `completed`; the video is the base64 `data` of the `model_output` step. Cancelling calls `POST /v1beta/interactions/<id>/cancel`. Omni has no last-frame field: the two pictures go in order, with a sentence saying which frame each is, as Google's guide says to.

Signed with the `x-goog-api-key` header. Google gives no cost in its answers and no balance endpoint, so the cost recorded is the estimate from the listed prices. A key is checked with `GET /models`, which spends nothing; Google answers a wrong one with 400 `API_KEY_INVALID`.

Imagen (`:predict`) and Veo (`:predictLongRunning`) are not offered: Google shut down every Imagen 4 model on 2026-08-17 and every Veo model in the Gemini API by 2026-10-22.

Read on 2026-11-24:

- https://ai.google.dev/gemini-api/docs/image-generation, https://ai.google.dev/api/generate-content
- https://ai.google.dev/gemini-api/docs/omni, https://ai.google.dev/api/interactions-api, https://ai.google.dev/gemini-api/docs/interactions-overview
- https://ai.google.dev/gemini-api/docs/api-errors, https://ai.google.dev/gemini-api/docs/troubleshooting
- https://ai.google.dev/gemini-api/docs/pricing, https://ai.google.dev/gemini-api/docs/billing
- https://ai.google.dev/gemini-api/docs/deprecations, https://ai.google.dev/gemini-api/docs/imagen, https://ai.google.dev/gemini-api/docs/video

What becomes of a request that is cancelled or lost, read on 2026-12-23 in https://ai.google.dev/gemini-api/docs/background-execution, https://ai.google.dev/gemini-api/docs/billing and https://aistudio.google.com/docs/long-decode: a cancel is answered with `status: cancelled`, which the interaction itself shows a little later, and work done before that is paid for. The page's list of models that run in the background leaves out Omni, so that its videos can be cancelled is not confirmed. A picture's request has no job, so one whose answer was lost cannot be asked about. `jobsUrl` is AI Studio's log of interactions, which Google lists for projects of the paid tier.

Not settled by the docs:

- The guide's picture samples use `/v1/`, the REST reference `/v1beta/`; this uses `/v1beta/`.
- The sizes of Nano Banana's pictures at each aspect ratio; the sizes offered pick the aspect ratio, and the size saved is the picture's own.
- How a blocked video comes back, as an error or as a `failed` interaction; both are handled, but a `failed` one is reported only with Google's message.
- Whether a 429 carries a retry delay; the backend backs off 1, 2 and 4 seconds, as the troubleshooting guide asks.
