import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { KernelParts } from '../parts'
import { Project } from '../project'
import { importImage, importMedia } from '../routes/assets'
import { type Principal, ROLES } from '../shared/auth'
import { catalogue } from '../shared/catalogue'
import { importAction, importArgs } from './actionImports'

const entries = catalogue({})
const image = entries.find((entry) => entry.id === 'upload.assets')!
const media = entries.find((entry) => entry.id === 'upload.media')!
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const mp4 = 'AAAAEGZ0eXBpc29tAAAAAA=='
const principal: Principal = { id: 'a', name: 'Agent', kind: 'agent', scopes: [...ROLES.owner], createdAt: 0, expiresAt: null }
const local = { principal, local: true, signal: new AbortController().signal }
const editor = { ...local, local: false, principal: { ...principal, scopes: [...ROLES.editor] } }

async function projectUploads() {
  const temp = await mkdtemp(join(tmpdir(), 'picreation-import-'))
  onTestFinished(() => rm(temp, { recursive: true, force: true }))
  const project = await Project.open(join(temp, 'project'), 'Uploads', '1.0')
  const session = { project }
  const parts = { current: () => session, temp } as unknown as KernelParts
  return { temp, project, uploads: { image: importImage(parts), media: importMedia(parts) } }
}

it.each([
  { entry: image, base64: png, extension: 'png' },
  { entry: media, base64: mp4, extension: 'mp4' },
])('stores $extension from either source as the same project asset and returns only its id', async ({ entry, base64, extension }) => {
  const { temp, project, uploads } = await projectUploads()
  const bytes = Buffer.from(base64, 'base64')
  const path = join(temp, 'private-file')
  await writeFile(path, bytes)
  const result = await importAction(entry, { base64 }, editor, uploads)
  expect(result).toEqual({ id: expect.stringMatching(new RegExp(`^[a-f0-9]{64}\\.${extension}$`)) })
  expect(await readFile(project.assetPath(result.id)!)).toEqual(bytes)
  await expect(importAction(entry, { path }, local, uploads)).resolves.toEqual(result)
})

it.each([
  { who: 'remote', ctx: { ...local, local: false } },
  { who: 'gateway account', ctx: { ...local, principal: { ...local.principal, account: 'owner', root: tmpdir() } } },
  { who: 'editor', ctx: { ...editor, local: true } },
  { who: 'other device', ctx: { ...local, principal: { ...local.principal, kind: 'device' as const } } },
  { who: 'unknown', ctx: { signal: local.signal, local: true } },
])('denies a path to $who before opening the file', async ({ ctx }) => {
  const { temp, uploads } = await projectUploads()
  const path = join(temp, 'not-there')
  await expect(importAction(media, { path }, ctx, uploads)).rejects.toMatchObject({ code: 'forbidden' })
})

it('does not grant upload rights to a viewer even for inline bytes', async () => {
  const { uploads } = await projectUploads()
  const ctx = { ...editor, principal: { ...principal, scopes: [...ROLES.viewer] } }
  await expect(importAction(image, { base64: png }, ctx, uploads)).rejects.toMatchObject({ code: 'forbidden' })
})

it('does not accept a directory as a media file', async () => {
  const { temp, uploads } = await projectUploads()
  await expect(importAction(media, { path: temp }, local, uploads)).rejects.toMatchObject({ code: 'invalid' })
})

it('does not store a file or quote the reason when a call is cancelled', async () => {
  const { temp, project, uploads } = await projectUploads()
  const path = join(temp, 'private-file')
  await writeFile(path, Buffer.from(mp4, 'base64'))
  const controller = new AbortController()
  const ctx = { ...local, signal: controller.signal }
  const importing = importAction(media, { path }, ctx, {
    ...uploads,
    media: (body) => {
      controller.abort(path)
      return uploads.media(body)
    },
  })
  await expect(importing).rejects.toMatchObject({ code: 'refused', message: expect.not.stringContaining(path) })
  expect(await Project.assetsIn(project.dir)).toEqual(new Map())
})

it('never returns a failed import’s path, system error detail or input text', async () => {
  const { temp, uploads } = await projectUploads()
  const path = join(temp, 'private-file')
  const text = 'private-file-contents'
  for (const entry of [image, media]) {
    await expect(importAction(entry, { path }, local, uploads)).rejects.toMatchObject({
      message: expect.not.stringContaining('private-file'),
      detail: undefined,
    })
  }
  await writeFile(path, text)
  await expect(importAction(media, { path }, local, uploads)).rejects.toMatchObject({
    code: 'invalid',
    message: expect.not.stringContaining(text),
    detail: undefined,
  })
})

it('checks the decoded size, including one byte over the limit with the same encoded length', () => {
  const prefix = 'A'.repeat(Math.ceil((20 * 1024 * 1024) / 3) * 4 - 1)
  expect(importArgs.safeParse({ base64: prefix + '=' }).success).toBe(true)
  expect(importArgs.safeParse({ base64: prefix + 'A' }).success).toBe(false)
})

it.each([{ base64: png + '!!!!' }, { base64: 'A===' }, { base64: '' }, { path: 'relative' }, { path: tmpdir(), base64: png }])(
  'refuses malformed or ambiguous input %j',
  async (args) => {
    const { uploads } = await projectUploads()
    await expect(importAction(image, args, local, uploads)).rejects.toMatchObject({ code: 'invalid' })
  },
)
