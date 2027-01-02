# OpenAI

A backend for OpenAI's GPT Image models, `gpt-image-2.6-flare` (fast) and `gpt-image-2.6-sunburst` (precise editing), at the low, medium and high quality OpenAI offers. The definition is `provider.json`.

- Making a picture: `POST https://api.openai.com/v1/images/generations` (JSON), answered at once with the picture as base64.
- Redrawing, inpainting, following reference pictures and editing a picture by an instruction: `POST /v1/images/edits` (multipart), with the picture to redraw first among `image[]` and the mask as a PNG that is transparent where the picture changes, which the kit makes from the app's mask.

The cost recorded comes from the answer's `usage`: text input at $5, image input at $8 and output at $30 per million tokens. The estimate before a run has two parts, read on 2027-01-01:

- The output price by quality and size from OpenAI's [table for the 2.6 models](https://developers.openai.com/api/docs/guides/image-generation). An edit asks for `size: auto`, so it counts as the dearest size offered.
- $0.0123 for each input picture and mask. OpenAI publishes no token count for them; [measurements of gpt-image-2](https://community.openai.com/t/openai-must-document-the-input-image-pricing-of-gpt-image-2-so-i-did/1382940) never passed 1,536 tokens a picture, which is that much at $8 per million.

Read on 2026-11-24:

- https://developers.openai.com/api/reference/resources/images (`/methods/generate`, `/methods/edit`)
- https://developers.openai.com/api/docs/guides/image-generation
- https://developers.openai.com/api/docs/pricing
- https://developers.openai.com/api/docs/deprecations (gpt-image-1 is shut down, 1.5 and 1-mini end on 2026-12-01, gpt-image-2 on 2027-02-10)
- https://developers.openai.com/api/docs/guides/error-codes, https://developers.openai.com/api/docs/guides/rate-limits

A picture's request has no job, no cancel and no idempotency key (read on 2026-12-23 in https://developers.openai.com/api/reference/resources/images/methods/generate/ and https://developers.openai.com/api/reference/overview/), so one whose answer was lost may have been charged and cannot be asked about. `jobsUrl` is the platform's Usage page, which shows usage in all and lists no requests.

Not settled by the docs:

- How many tokens an input picture or a mask takes on the 2.6 models, and what size `auto` answers a large picture with. If a picture comes back without a complete token breakdown, the recorded cost is the higher of the estimate and the reported charges.
- Whether the 2.6 models take any size; only 1024×1024, 1536×1024 and 1024×1536, which every GPT Image model takes, are offered.
- The code of a wrong key: the error table gives only the status, 401; `invalid_api_key` is what third-party docs show.
- There is no balance endpoint for an ordinary API key; a key is checked with `GET /models`, which spends nothing. There only `invalid_api_key` counts as a refused key: a restricted key without read access to models is answered with 401 or 403 and "Missing scopes", yet may make pictures, so it stays unverified.
