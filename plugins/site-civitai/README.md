# Civitai

Civitai as a model site, as data only: `sites/civitai.json`, read by the kernel's site kit. The plugin has no host code.

`icons/civitai.png` is Civitai's own icon, which the app shows the site by. It is Civitai's, not under this plugin's licence.

A model page `https://civitai.com/models/<id>[/<slug>][?modelVersionId=<version>]` is described by `GET https://civitai.com/api/v1/models/<id>`. The files offered are those of the version the page names, else of the first version the API lists, which is the newest. Each goes to `civitai/<model id>/<version id>/<name>`, since versions often share a file name, with its SHA-256 lower-cased and no size, because Civitai rounds sizes to kilobytes. A file of type `Model` or `Pruned Model` is of the model's kind (the `kinds` table), a `VAE` file is a VAE, and the library works out the others. The cover is the first picture rated safe (`nsfwLevel` 1); a picture not rated yet (`nsfwLevel` 0, or none at all) is not used. Trigger words lose the commas and spaces at their ends. The architecture comes from the version's base model through the `baseModels` table. The version is the version id.

The window may also go to the sign-in providers Civitai uses (Google, GitHub, Discord, Reddit), whose cookies stay in the window. Downloads start at `/api/download/…`, which redirects to the file's storage.

Asked which model a file is, the kernel looks its SHA-256 (or, from a picture's infotext, its AutoV2) up with `GET https://civitai.com/api/v1/model-versions/by-hash/<hash>`, whose `modelId` and `id` give the version's page; a hash Civitai does not know answers 404. The newest version of a model downloaded from Civitai is the first version `GET https://civitai.com/api/v1/models/<model id>` lists.

The examples come from a second request, `GET https://civitai.com/api/v1/images?modelVersionId=<version>&withMeta=true&nsfw=None&limit=20`, since the pictures the model API lists carry no `meta`, and the images API gives it only with `withMeta=true`. They are its pictures rated safe (`browsingLevel` 1; there `nsfwLevel` is a name such as `None`) whose `meta` has a prompt. When that request fails, the page offers nothing, as when the model request fails. Their sampler names are A1111's, which the `samplers` and `schedulers` tables turn into the ComfyUI ids backends list (`DPM++ 2M Karras` is `dpmpp_2m` with `karras`); a name the tables lack keeps the backend's. The models they were made with come from `meta.civitaiResources` (a version id, which `GET https://civitai.com/api/v1/model-versions/<id>` turns into the version's page), else from `meta.resources` (a name and an AutoV2 hash); their types map to the library's kinds through `resourceKinds`.

The optional token is sent as `Authorization: Bearer <token>`, for models whose creator requires a login to download.

Read on 2026-11-25:

- REST API: https://developer.civitai.com/site/reference/models, https://developer.civitai.com/site/reference/model-versions, https://developer.civitai.com/site/reference/images
- Base models and model types: https://developer.civitai.com/site/reference/enums (`GET /api/v1/enums`)
- Tokens: https://developer.civitai.com/site/guide/authentication

The fixtures in `test/fixtures/` are API answers recorded for Blindbox, MeinaMix and Realistic Vision, and images API answers for Blindbox and DreamShaper 8 (recorded on 2026-11-26, when the pictures in the model API's answer had no `meta` and those in the images API's had), trimmed.
