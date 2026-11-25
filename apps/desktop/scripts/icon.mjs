// Renders build/icon.svg to the PNGs the app uses: build/icon.png, from which electron-builder makes each installer's
// icons and which the Linux window shows, and src/renderer/favicon.png for the page and the share page. The PNGs are
// committed, so a build needs no extra step; run this after changing the SVG.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const app = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url))
const svg = await readFile(app('build/icon.svg'))

await sharp(svg).png({ compressionLevel: 9 }).toFile(app('build/icon.png'))
// A browser tab draws the favicon at 16 to 32 pixels, where the margin the macOS Dock needs would only shrink the
// star, so the favicon is the rounded square alone. Rendered at twice the size first, the downscale keeps edges smooth.
await sharp(svg, { density: 144 })
  .extract({ left: 200, top: 200, width: 1648, height: 1648 })
  .resize(64, 64)
  .png({ compressionLevel: 9 })
  .toFile(app('src/renderer/favicon.png'))
