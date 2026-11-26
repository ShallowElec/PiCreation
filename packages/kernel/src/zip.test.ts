import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { extract } from './extract'
import { ZipWriter } from './zip'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-zip-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A writer that keeps every piece it is given. */
function collect() {
  const pieces: Uint8Array[] = []
  return { pieces, zip: new ZipWriter(async (piece) => void pieces.push(Buffer.from(piece))) }
}

it('writes a file entry streamed from disk that extract reads back', async () => {
  const video = randomBytes(300_000)
  await writeFile(join(dir, 'video.mp4'), video)
  await writeFile(join(dir, 'empty'), '')
  const { pieces, zip } = collect()
  await zip.add('notes.json', Buffer.from('{"a":1}'), true)
  await zip.addFile('assets/video.mp4', join(dir, 'video.mp4'))
  await zip.addFile('assets/empty', join(dir, 'empty'))
  await zip.finish()
  await writeFile(join(dir, 'out.zip'), Buffer.concat(pieces))

  await extract(join(dir, 'out.zip'), join(dir, 'out'))
  expect(await readFile(join(dir, 'out/assets/video.mp4'))).toEqual(video)
  expect(await readFile(join(dir, 'out/assets/empty'))).toEqual(Buffer.alloc(0))
  expect(await readFile(join(dir, 'out/notes.json'), 'utf8')).toBe('{"a":1}')
})

it('copies a file from disk in pieces, never holding it whole', async () => {
  await writeFile(join(dir, 'video.mp4'), randomBytes(1_000_000))
  const { pieces, zip } = collect()
  await zip.addFile('video.mp4', join(dir, 'video.mp4'))
  expect(Math.max(...pieces.map((p) => p.length))).toBeLessThanOrEqual(64 * 1024)
})

it('refuses a file that would take the archive past 4 GB before writing any of it', async () => {
  // Sparse: no space is taken, and nothing of it is read before the refusal.
  await writeFile(join(dir, 'huge'), '')
  await truncate(join(dir, 'huge'), 2 ** 32)
  const { pieces, zip } = collect()
  await expect(zip.addFile('huge', join(dir, 'huge'))).rejects.toThrow('压缩包超过 4 GB，请分批导出')
  expect(pieces).toEqual([])
})
