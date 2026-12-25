// Renders the app's icon to the files the app and its installers use; they are committed, so a build needs no extra
// step. Run this after changing one of the two sources:
//   build/icon.webp       the mascot, 1536 pixels square, no rounded corners
//   build/icon-small.svg  her companion alone, for 48 pixels and less
// It writes build/icon.png (macOS and Linux installers, the Linux window), build/icon.ico (Windows) and
// src/renderer/favicon.png (the page, the share page and the browser extension).
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const app = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url))
const small = (size) => sharp(app('build/icon-small.svg'), { density: (72 * size) / 64 }).resize(size, size)

/** The mascot as a rounded square, corners in Apple's proportion of 185 to 824. */
async function large(size) {
  const corner = (size * 185) / 824
  const mask = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${corner}"/></svg>`
  const art = await sharp(app('build/icon.webp')).resize(size, size).ensureAlpha().png().toBuffer()
  return sharp(art).composite([{ input: Buffer.from(mask), blend: 'dest-in' }])
}

// In the macOS Dock an icon is an 824-pixel square on a canvas of 1024, so it is as large as its neighbours.
const dock = await (await large(824)).png().toBuffer()
await sharp(dock)
  .extend({ top: 100, bottom: 100, left: 100, right: 100, background: { r: 0, g: 0, b: 0, alpha: 0 } })
  .png({ compressionLevel: 9 })
  .toFile(app('build/icon.png'))

await small(64).png({ compressionLevel: 9 }).toFile(app('src/renderer/favicon.png'))

/** An uncompressed entry of an .ico: a bitmap header, the rows from the bottom up as BGRA, then an unused 1-bit mask. */
async function bitmap(size) {
  const pixels = await (size <= 48 ? small(size) : await large(size)).ensureAlpha().raw().toBuffer()
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  const rows = Array.from({ length: size }, (_, y) => pixels.subarray((size - 1 - y) * size * 4, (size - y) * size * 4))
  const colours = Buffer.concat(rows)
  for (let i = 0; i < colours.length; i += 4) colours.subarray(i, i + 3).reverse()
  return Buffer.concat([header, colours, Buffer.alloc(Math.ceil(size / 32) * 4 * size)])
}

// Windows shows small sizes in the taskbar and the file list; an .ico holds a picture of its own for each. Only the
// 256-pixel one may be a PNG for every program that reads it, the NSIS installer included.
const entries = []
for (const size of [16, 20, 24, 32, 40, 48, 64, 128]) entries.push({ size, data: await bitmap(size) })
entries.push({ size: 256, data: await (await large(256)).png({ compressionLevel: 9 }).toBuffer() })
const directory = Buffer.alloc(6 + 16 * entries.length)
directory.writeUInt16LE(1, 2)
directory.writeUInt16LE(entries.length, 4)
let offset = directory.length
entries.forEach(({ size, data }, i) => {
  const at = 6 + 16 * i
  directory.writeUInt8(size % 256, at)
  directory.writeUInt8(size % 256, at + 1)
  directory.writeUInt16LE(1, at + 4)
  directory.writeUInt16LE(32, at + 6)
  directory.writeUInt32LE(data.length, at + 8)
  directory.writeUInt32LE(offset, at + 12)
  offset += data.length
})
await writeFile(app('build/icon.ico'), Buffer.concat([directory, ...entries.map(({ data }) => data)]))
