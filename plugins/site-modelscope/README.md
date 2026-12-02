# ModelScope

ModelScope as a model site, as data only: `sites/modelscope.json`, read by the kernel's site kit. The plugin has no host code.

`icons/modelscope.png` is ModelScope's own icon, which the app shows the site by. It is ModelScope's, not under this plugin's licence.

A model page `https://modelscope.cn/models/<owner>/<name>`, any tab under it (`summary`, `files`, …), and a view of a revision (`tree/<rev>/…`, `file/view/<rev>/…`, `files/<commit>`) are described by `GET https://modelscope.cn/api/v1/models/<owner>/<name>/repo/files?Recursive=true[&Revision=<rev>]`; with no revision the API lists the default branch. The files offered are the entries of `Data.Files` of type `blob` that are model files, with `Size` and `Sha256`. Each file's URL is `https://modelscope.cn/models/<owner>/<name>/resolve/<commit>/<path>`, where the commit is the entry's `Revision`, the last commit that changed it: the answer names no commit for the whole revision, and a branch name would let a resumed download get other bytes. An entry without one is not offered. The card takes `<owner>/<name>` as its name; the API gives no licence or picture. The version is the short id of the revision's latest commit (`Data.LatestCommitter.ShortId`), and the ref keeps the repo and the revision the page showed. The owners `create` and `edit` are ModelScope's own pages.

The optional token is sent as `Authorization: Bearer <token>`, for private repos and those that need a login.

Read on 2026-11-26:

- File list and download URLs: answers of `modelscope.cn`, and the `modelscope` Python SDK (https://github.com/modelscope/modelscope)
- Page routes: the site's web app (`/models/:owner/:name/tree/:version/*`, `/:tabKey/view/:revision/*`, `/files/:commitId`)
- Tokens: https://modelscope.cn/my/access/token

The fixture in `test/fixtures/` is the API answer recorded for `AI-ModelScope/sdxl-vae-fp16-fix`, without its request id.
