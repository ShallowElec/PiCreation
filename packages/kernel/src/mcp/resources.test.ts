import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ASSET_ID } from '../shared/mediaId'
import { downscale } from '../tools/picture'
import { ToolRegistry, type ToolResult } from '../tools/registry'
import { agent, modern, testServer } from './testing'

let dir = ''
/** A picture larger than an agent is shown, in the open project, and one in another project. */
let open = { id: '', bytes: Buffer.alloc(0) }
let other = ''

async function picture(folder: string, width: number, height: number) {
  const bytes = await sharp({ create: { width, height, channels: 3, background: '#406080' } })
    .png()
    .toBuffer()
  const id = `${createHash('sha256').update(bytes).digest('hex')}.png`
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, id), bytes)
  return { id, bytes }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-mcp-assets-'))
  open = await picture(join(dir, 'open', 'assets'), 2048, 1024)
  other = (await picture(join(dir, 'other', 'assets'), 64, 32)).id
})
afterAll(() => rm(dir, { recursive: true, force: true }))

/** A server whose one tool shows the open project's large picture as tools do, its files read as the kernel names them. */
function setup() {
  const registry = new ToolRegistry()
  registry.register({
    name: 'look',
    title: '看',
    description: 'Shows a picture.',
    effect: 'read',
    input: z.object({}),
    source: 'builtin',
    does: [],
    run: () => Promise.reject(new Error('the fake dispatcher runs no tool')),
  })
  const path = (id: string) => join(dir, 'open', 'assets', id)
  return testServer({
    registry,
    dispatcher: {
      call: async (): Promise<ToolResult> => ({ text: 'p1', images: [{ asset: open.id, ...(await downscale(path(open.id))) }] }),
      taskTurn: () => 'turn',
      turnedAway: () => undefined,
    },
    assetPath: async (id) => (ASSET_ID.test(id) ? path(id) : null),
  })
}

describe('project files over MCP', () => {
  it('shows a picture as a WebP of at most 1568 pixels, linked to the full file that resources/read gives back', async () => {
    const mcp = setup()
    const reader = agent(['view'])
    const called = await modern(mcp, reader, 'tools/call', { name: 'look', arguments: {} })
    const [, image, link] = called.body.result?.['content'] as [unknown, { data: string }, { uri: string }]
    const shown = await sharp(Buffer.from(image.data, 'base64')).metadata()
    expect([shown.format, shown.width, shown.height]).toEqual(['webp', 1568, 784])

    const read = await modern(mcp, reader, 'resources/read', { uri: link.uri })
    const [file] = read.body.result?.['contents'] as [{ uri: string; mimeType: string; blob: string }]
    expect([file.uri, file.mimeType]).toEqual([`picreation://asset/${open.id}`, 'image/png'])
    expect(Buffer.from(file.blob, 'base64').equals(open.bytes)).toBe(true)
  })

  it('gives an agent what was done in the project, without a way to change it', async () => {
    const reader = agent(['view'])
    const entry = { id: 'a', at: 1, kind: 'edit', actor: 'user', title: '移动', outcome: 'done' } as const
    const mcp = testServer({ activity: () => ({ entries: [entry], more: false, turns: {}, unsaved: false }) })
    const read = await modern(mcp, reader, 'resources/read', { uri: 'picreation://activity' })
    const [file] = read.body.result?.['contents'] as [{ text: string }]
    expect(JSON.parse(file.text)).toEqual([entry])
  })

  it('gives an agent long texts cut short there', async () => {
    const changes = [{ field: 'recipe.prompt', after: { text: '海'.repeat(1990) } }]
    const entry = { id: 'a', at: 1, kind: 'edit', actor: 'user', title: '修改', outcome: 'done', changes } as const
    const mcp = testServer({ activity: () => ({ entries: [entry], more: false, turns: {}, unsaved: false }) })
    const read = await modern(mcp, agent(['view']), 'resources/read', { uri: 'picreation://activity' })
    const [file] = read.body.result?.['contents'] as [{ text: string }]
    expect(JSON.parse(file.text)).toEqual([
      { ...entry, changes: [{ field: 'recipe.prompt', after: { text: `${'海'.repeat(160)}…`, length: 1990 } }] },
    ])
  })

  it.each<[string, () => string]>([
    ['an asset of another project', () => other],
    ['an id that is no asset', () => '..%2Ftokens.json'],
  ])('does not find %s', async (_, id) => {
    const { body } = await modern(setup(), agent(['view']), 'resources/read', { uri: `picreation://asset/${id()}` })
    expect([body.result, body.error?.message]).toEqual([undefined, expect.stringContaining('no file of the open project')])
  })
})
