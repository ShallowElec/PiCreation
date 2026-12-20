# PiCreation browser extension

Sends the model on a model site's page, in Chrome, Edge or Firefox, to the download queue of a PiCreation kernel, which may run on another machine. The site's API requests run inside the tab, with the user's session on the site. The site's cookies go to the kernel only after the user agrees for that site, and only those of the site's own hosts; the options page lists the remembered choices with 撤回.

## Load it unpacked

1. `pnpm --filter @picreation/extension build` writes the Chrome and Edge build to `apps/extension/dist/chrome`; `pnpm --filter @picreation/extension build:firefox` writes the Firefox build to `apps/extension/dist/firefox` and its archive to `apps/extension/dist/picreation-firefox.zip`.
2. Chrome or Edge: open `chrome://extensions` (Edge: `edge://extensions`), turn on developer mode and choose "Load unpacked" with `apps/extension/dist/chrome`. Firefox 142 or later (the first with `URLPattern`, which matches a site's download paths): open `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on…" and pick `apps/extension/dist/picreation-firefox.zip`.
3. In PiCreation, open 模型库 › 获取模型 → 连接浏览器扩展 for the kernel's address and a pairing code, and enter both in the extension's popup. The browser asks for access to that address only.
4. On a model page of a site a PiCreation plugin describes, such as Hugging Face, open the popup and click a file to queue it. On a site with no API for its models, such as LiblibAI, the popup offers to take over the downloads the site starts itself; each one then brings a notification that hands it to PiCreation when clicked.

After building again, click the reload button on the extension's card (Firefox: on its entry in `about:debugging`).
