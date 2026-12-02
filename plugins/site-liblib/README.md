# LiblibAI

LiblibAI as a model site, as data only: `sites/liblib.json`, read by the kernel's site kit. The plugin has no host code.

`icons/liblib.png` is LiblibAI's own icon, which the app shows the site by. It is LiblibAI's, not under this plugin's licence.

LiblibAI has no API that describes or downloads its models: its open platform only makes pictures. Its model pages, `https://www.liblib.art/modelinfo/<id>` (a version adds `?versionUuid=<id>`), are therefore capture pages. They show no 安装到 PiCreation button; a model file the page itself starts downloading from `/web/model/…` on the site's hosts goes to PiCreation's queue instead, into `liblib/<id>/<file name>`, with the window's cookies for those hosts. Any other download is saved where the user says. The card is named after the file without its extension, and LiblibAI names its files by their SHA-256, so that is often the name until it is edited.

The hosts are `liblib.art`, `liblib.ai`, which redirects to `www.liblib.art`, and `liblib.cloud`, the site's storage now, which serves its pictures and is expected to serve its files under the path they had before.

Read on 2026-11-26, without an account:

- Pages: `www.liblib.art` answers `/modelinfo/<32 hex digits>`; `www.liblib.ai` answers it with a 301 to `www.liblib.art`; the page's pictures are on `liblibai-online.liblib.cloud/web/image/…`.
- Files: published model links have the path `/web/model/<sha256>.safetensors`, on the storage hosts the site used before `liblib.cloud` (`liblibai-online.liblibai.com`, `liblibai-online.vibrou.com`, which no longer answer). Since 2024 such a link works only with the sign-in check the site adds to it.
- A signed-in download has not been watched. If the site's button starts its download from another path, it is not captured, and the window saves it as any other download.
