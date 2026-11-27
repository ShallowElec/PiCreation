# PiCreation browser extension

Sends the model on a model site's page, in Chrome or Edge, to the download queue of a PiCreation kernel, which may run on another machine. The site's API requests run inside the tab, with the user's session on the site; no cookie is read or sent to the kernel.

## Load it unpacked

1. `pnpm --filter @picreation/extension build` writes the extension to `apps/extension/dist`.
2. Open `chrome://extensions` (Edge: `edge://extensions`), turn on developer mode and choose "Load unpacked" with `apps/extension/dist`.
3. In PiCreation, open ✦ → 模型网站 → 连接浏览器扩展 for the kernel's address and a pairing code, and enter both in the extension's popup. The browser asks for access to that address only.
4. On a model page of a site a PiCreation plugin describes, such as Hugging Face, open the popup and click a file to queue it.

After `pnpm --filter @picreation/extension build` again, click the reload button on the extension's card.
