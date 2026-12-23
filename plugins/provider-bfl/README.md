# Black Forest Labs

A backend for Black Forest Labs' FLUX API: FLUX.2 [pro] (text to image, and editing one picture by an instruction), FLUX1.1 [pro] (text to image), FLUX.1 Kontext [pro] (editing from one picture) and FLUX.1 Fill [pro] (inpainting). The definition is `provider.json`.

Every model is a job: `POST https://api.bfl.ai/v1/<model>` with the `x-key` header answers `{ id, polling_url, cost }`; the backend polls `polling_url` until `Ready` and downloads `result.sample` at once, since it expires after 10 minutes. `Request Moderated` and `Content Moderated` are reported as refusals. The cost recorded is the submit's `cost` in credits, at $0.01 each; the balance is `GET /v1/credits`. The optional `region` credential picks `api.eu.bfl.ai` or `api.us.bfl.ai` instead of the global address.

Read on 2026-11-24:

- https://api.bfl.ai/openapi.json (request and answer schemas)
- https://docs.bfl.ml/api_integration/integration_guidelines.md (regions, polling, result expiry)
- https://docs.bfl.ml/api_integration/errors.md
- https://docs.bfl.ml/flux_2/flux2_overview.md, https://docs.bfl.ml/kontext/kontext_image_editing.md, https://docs.bfl.ml/flux_1_fill.md
- https://docs.bfl.ml/quick_start/pricing.md and https://bfl.ai/pricing
- https://docs.bfl.ml/api-reference/get-the-users-credits.md
- Read on 2026-11-26: https://help.bfl.ai/articles/7986977817-what-are-the-costs-associated-with-using-your-models (FLUX.2 [pro] editing from $0.045 per megapixel, against $0.03 for text to image: the input picture is billed by its megapixels too, and an instruct edit sends it at the output's size, so the estimate adds $0.015 for each megapixel of the output)
- Read on 2026-11-26: https://docs.bfl.ai/api-reference/models/generate-or-edit-an-image-with-flux2-%5Bpro%5D and https://github.com/black-forest-labs/skills/blob/HEAD/skills/bfl-api/references/endpoints.md (FLUX.2 edits from `input_image`, a URL or base64, at the `width` and `height` given)

What becomes of a request that is lost, read on 2026-12-23 in https://docs.bfl.ai/api-reference/utility/get-result, https://docs.bfl.ml/api_integration/errors and https://docs.bfl.ml/account_management/credits_billing: only a `Ready` result is charged. The docs have no cancel, so a request called off runs on and counts as open until it is done. `Task not found` is an id that does not exist or has expired, so what became of the request is not known. `jobsUrl` is the dashboard, which shows usage in all and lists no requests.

Not settled by the docs:

- Whether a wrong key is answered with 401 or 403; both are reported as a key problem. `/credits` answers a malformed key with 422, which counts as a refused key there too.
- Whether a 429 carries `Retry-After`; without one the backend backs off 1, 2 and 4 seconds.
- How FLUX.2 counts megapixels; the estimate counts 1024 × 1024 pixels as one and charges each one started after the first.
