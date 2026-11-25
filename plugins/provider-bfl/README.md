# Black Forest Labs

A backend for Black Forest Labs' FLUX API: FLUX.2 [pro] and FLUX1.1 [pro] (text to image), FLUX.1 Kontext [pro] (editing from one picture) and FLUX.1 Fill [pro] (inpainting). The definition is `provider.json`.

Every model is a job: `POST https://api.bfl.ai/v1/<model>` with the `x-key` header answers `{ id, polling_url, cost }`; the backend polls `polling_url` until `Ready` and downloads `result.sample` at once, since it expires after 10 minutes. `Request Moderated` and `Content Moderated` are reported as refusals. The cost recorded is the submit's `cost` in credits, at $0.01 each; the balance is `GET /v1/credits`. The optional `region` credential picks `api.eu.bfl.ai` or `api.us.bfl.ai` instead of the global address.

Read on 2026-11-24:

- https://api.bfl.ai/openapi.json (request and answer schemas)
- https://docs.bfl.ml/api_integration/integration_guidelines.md (regions, polling, result expiry)
- https://docs.bfl.ml/api_integration/errors.md
- https://docs.bfl.ml/flux_2/flux2_overview.md, https://docs.bfl.ml/kontext/kontext_image_editing.md, https://docs.bfl.ml/flux_1_fill.md
- https://docs.bfl.ml/quick_start/pricing.md and https://bfl.ai/pricing
- https://docs.bfl.ml/api-reference/get-the-users-credits.md

Not settled by the docs:

- Whether a wrong key is answered with 401 or 403; both are reported as a key problem.
- Whether a 429 carries `Retry-After`; without one the backend backs off 1, 2 and 4 seconds.
- Whether FLUX.2 takes a base64 input picture, so it is offered for text to image only; Kontext and Fill document base64.
- How FLUX.2 counts megapixels; the estimate counts 1024 × 1024 pixels as one and charges each one started after the first.
