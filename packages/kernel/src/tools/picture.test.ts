import type { ProjectDocument } from '@picreation/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lies, photo, UPRIGHT } from '../fakePhoto'
import { IMAGE, type ImageParams } from '../shared/image'
import { TEXT } from '../shared/text'
import type { ClientView } from '../shared/view'
import { composeView, downscale } from './picture'

const RED = `${'a'.repeat(64)}.png`

const picture = (results: ImageParams['results']): ImageParams => ({
  name: '灯塔',
  recipe: null,
  results,
  current: 0,
  size: 800,
  steps: [],
  outputs: {},
})

/** One picture, 800×400 in the world, at (1000, 500). */
const doc: ProjectDocument = {
  nodes: {
    a: { id: 'a', type: IMAGE, position: { x: 1000, y: 500 }, params: picture([{ asset: RED, width: 800, height: 400 }]) },
  },
  edges: {},
}

/** A page looking at 4000×2000 of the world from (500, 250), at zoom 1. */
const view: ClientView = { viewport: { x: 500, y: 250, width: 4000, height: 2000, zoom: 1 }, selection: [], focused: true }

const solid = (width: number, height: number, background: string) => sharp({ create: { width, height, channels: 3, background } })

/** Every thumbnail is a red picture of the width asked for, 2:1 like the picture. */
const redThumbnail = async (_asset: string, width: number) =>
  new Uint8Array(
    await solid(width, width / 2, '#ff0000')
      .webp()
      .toBuffer(),
  )

async function pixels(data: string) {
  const { data: raw, info } = await sharp(Buffer.from(data, 'base64')).raw().toBuffer({ resolveWithObject: true })
  return {
    info,
    at: (x: number, y: number) => [...raw.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)],
  }
}

describe('composeView', () => {
  it('draws the view as a WebP of at most 1568 pixels on its longest side, in the shape of the view', async () => {
    const made = await composeView(doc, view, redThumbnail, () => 'p1')
    const { format, width, height } = await sharp(Buffer.from(made.data, 'base64')).metadata()
    expect({ mime: made.mime, format, width, height }).toEqual({ mime: 'image/webp', format: 'webp', width: 1568, height: 784 })
  })

  it('puts a picture where it is relative to the view', async () => {
    const made = await composeView(doc, view, redThumbnail, () => 'p1')
    // At 1568 / 4000 to the world, the picture covers 196–510 across and 98–255 down.
    const { at } = await pixels(made.data)
    const [r, g, b] = at(352, 176) as [number, number, number]
    expect(r).toBeGreaterThan(200)
    expect(g + b).toBeLessThan(80)
    const [r2] = at(153, 176) as [number]
    expect(r2).toBeLessThan(60)
  })

  it('draws a text as a card where it is, labelled with its handle', async () => {
    const labelled: string[] = []
    const withText: ProjectDocument = {
      ...doc,
      nodes: { ...doc.nodes, t: { id: 't', type: TEXT, position: { x: 2500, y: 1500 }, params: { name: '文本 1', text: '雪' } } },
    }
    const made = await composeView(withText, view, redThumbnail, (id) => {
      labelled.push(id)
      return id === 't' ? 'x1' : 'p1'
    })
    // At 1568 / 4000 to the world, the text's 320×76 card, two lines tall, covers 784–909 across and 490–520 down.
    const { at } = await pixels(made.data)
    const card = at(895, 513)
    const ground = at(1072, 513)
    expect([card.some((c, i) => Math.abs(c - (ground[i] ?? 0)) > 12), labelled.sort()]).toEqual([true, ['a', 't']])
  })
})

describe('downscale', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-picture-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it.each([
    [3000, 1500, 1568, 784],
    [1000, 2400, 653, 1568],
    [200, 100, 200, 100],
  ])('makes %i×%i a WebP of %i×%i, never enlarged', async (width, height, outWidth, outHeight) => {
    const file = join(dir, 'in.png')
    await solid(width, height, '#336699').png().toFile(file)
    const made = await downscale(file)
    const meta = await sharp(Buffer.from(made.data, 'base64')).metadata()
    expect({ mime: made.mime, format: meta.format, width: meta.width, height: meta.height }).toEqual({
      mime: 'image/webp',
      format: 'webp',
      width: outWidth,
      height: outHeight,
    })
  })

  it('shows a photo as the page does, not as the camera stored it', async () => {
    const file = join(dir, 'photo.jpg')
    await photo(6).jpeg().toFile(file)
    expect(await lies(Buffer.from((await downscale(file)).data, 'base64'))).toEqual(UPRIGHT)
  })
})
