# Hugging Face

Hugging Face as a model site, as data only: `sites/huggingface.json`, read by the kernel's site kit. The plugin has no host code.

A model page `https://huggingface.co/<owner>/<name>`, any page under it, and a file list or file page of a revision (`tree/<rev>`, `blob/<rev>/…`) are described by `GET https://huggingface.co/api/models/<owner>/<name>[/revision/<rev>]?blobs=true`. The files offered are the repo's model files at the commit that answer names (`sha`), as `https://huggingface.co/<id>/resolve/<sha>/<path>`, so a resumed download gets the same bytes; their size and SHA-256 come from `lfs`. The card takes the repo id as its name, the first example picture of the model card as its cover, `instance_prompt` as its trigger word, the licence and the first base model, which also gives the architecture through the `baseModels` table. The version is the commit. A diffusers repo (`model_index.json`) is also offered as one folder, and split weights (`*-00001-of-00002.safetensors` with their `.index.json`) as one set each; the kit decides what goes in them (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). First path segments that are Hugging Face's own pages (`datasets`, `spaces`, `docs`, …) are not owners.

A file downloaded from a repo has a newer version when its LFS SHA-256 on the default branch (`GET https://huggingface.co/api/models/<id>?blobs=true`) differs from the file's, so a commit that leaves the file alone is no new version. A diffusers folder has no one file to compare, so it is not checked.

The optional token is sent as `Authorization: Bearer <token>`, for gated and private repos.

Read on 2026-11-25:

- Hub API: https://huggingface.co/docs/hub/api (`/api/models/{repo_id}` and `/api/models/{repo_id}/revision/{revision}`; `blobs=true` adds sizes and LFS hashes)
- Download URLs: https://huggingface.co/docs/huggingface_hub/guides/download
- Tokens: https://huggingface.co/docs/hub/security-tokens

The fixtures in `test/fixtures/` are API answers recorded for `nerijs/pixel-art-xl`, `alvdansen/flux-koda` and `black-forest-labs/FLUX.1-schnell` (the diffusers repo, recorded on 2026-11-26), trimmed.
