import { expect, it, vi } from 'vitest'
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
  const upload = importMedia({ current: () => current } as unknown as KernelParts)

  await expect(upload(chunks())).rejects.toMatchObject({ code: 'conflict', message: '项目已切换' })
  expect(first.project.putFile).not.toHaveBeenCalled()
  expect(unrelated.project.putFile).not.toHaveBeenCalled()
})
