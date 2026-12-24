/**
 * A platform for the first run's test: a cloud backend that needs its key and, once it has one, paints each picture
 * one flat colour, at US$0.20 each, so a picture on the canvas shows the key was taken.
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import type { Backend, PluginContext } from '@picreation/plugin-api'

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/** A PNG of `width` × `height` opaque pixels of one colour. */
function flat(width: number, height: number): Buffer {
  const row = Buffer.alloc(1 + width * 4)
  for (let x = 0; x < width; x++) row.set([90, 120, 160, 255], 1 + x * 4)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const price = { amount: 0.2, currency: 'USD' }

export function activate(context: PluginContext): void {
  const backend: Backend = {
    id: 'sketch-cloud',
    catalog: () => ({
      ready: true,
      cloud: true,
      models: [{ id: 'sketch', name: '速写', tiers: ['high'], prices: [{ ...price, tier: 'high', per: 'run' }] }],
      capabilities: ['text-to-image'],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }),
    onCatalog: () => () => undefined,
    check: async () => ({ ok: true, cost: price }),
    async generate(r) {
      const file = join(r.dir, 'sketch.png')
      await writeFile(file, flat(r.width, r.height))
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: r.width, height: r.height }], cost: price }
    },
  }
  context.backends.register(backend)
}
