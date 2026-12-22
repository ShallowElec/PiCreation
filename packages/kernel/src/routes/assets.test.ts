import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { KernelParts } from '../parts'
import { importMedia } from './assets'

const MP4 = Uint8Array.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])

it('refuses a streamed media upload if another project becomes current before it is kept', async () => {
  const first = { project: { putFile: vi.fn() } }
  const unrelated = { project: { putFile: vi.fn() } }
  let current = first
  async function* chunks() {
    yield MP4.slice(0, 6)
    current = unrelated
    yield MP4.slice(6)
  }
  const upload = importMedia({ current: () => current, temp: tmpdir() } as unknown as KernelParts)

  await expect(upload(chunks())).rejects.toMatchObject({ code: 'conflict', message: '项目已切换' })
  expect(first.project.putFile).not.toHaveBeenCalled()
  expect(unrelated.project.putFile).not.toHaveBeenCalled()
})

it('holds an upload in the folder for large files, and only until it is kept', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'uploads-'))
  onTestFinished(() => rm(temp, { recursive: true, force: true }))
  const putFile = vi.fn(async (_file: string) => 'kept.mp4')
  const session = { project: { putFile } }
  const upload = importMedia({ current: () => session, temp } as unknown as KernelParts)
  async function* chunks() {
    yield MP4
  }

  expect(await upload(chunks())).toBe('kept.mp4')
  expect(putFile.mock.lastCall?.[0].startsWith(join(temp, 'picreation-media-'))).toBe(true)
  expect(await readdir(temp)).toEqual([])
})
