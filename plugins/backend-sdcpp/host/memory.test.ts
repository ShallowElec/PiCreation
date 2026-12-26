import { describe, expect, it } from 'vitest'
import type { GpuDevice } from '@picreation/plugin-api'
import { GIB, holds, kleinFree, roomOn } from './memory.ts'

const card = (total: number, used?: number): GpuDevice => ({
  index: 0,
  name: 'card',
  vendor: 'nvidia',
  totalBytes: total * GIB,
  ...(used === undefined ? {} : { usedBytes: used * GIB }),
})

/** The files of FLUX.2 klein 4B and of Qwen-Image-Edit-2511 as sd.cpp runs them, each with its parts. */
const KLEIN = 5_207_178_964
const QWEN = 20_278_621_086

describe('the room a model gets on a card', () => {
  it.each([
    [KLEIN, 48, undefined],
    [KLEIN, 10, undefined],
    [KLEIN, 9.8, 7],
    [KLEIN, 7.4, 5],
    [KLEIN, 5.5, 5],
    [KLEIN, 5.4, 4],
    [KLEIN, 5, 4],
    [QWEN, 24, undefined],
    [QWEN, 7.4, 5],
  ])('limits a model of %i bytes with %f GB free to %s', (bytes, free, limit) => {
    expect(roomOn([card(64, 64 - free)], bytes)?.limit).toBe(limit)
  })

  it('restarts for the higher reference budget even when the change in free memory alone would not warrant it', () => {
    const room = { ...roomOn([card(8, 2.625)], KLEIN)!, used: 3 * GIB }
    const used = 2.5 * GIB
    expect(holds(room, used, kleinFree(2))).toBe(true)
    expect(holds(room, used, kleinFree(3))).toBe(false)
  })

  it('takes a tenth of the card as in use when its driver does not say', () => {
    expect(roomOn([card(8)], KLEIN)).toMatchObject({ free: 7.2 * GIB, limit: 5 })
  })

  it('is that of the card with the most free, which sd.cpp draws on', () => {
    expect(roomOn([card(8, 1), card(24, 1)], KLEIN)).toMatchObject({ free: 23 * GIB })
  })

  it('is not known where the GPU shares the computer’s memory', () => {
    expect(roomOn([{ ...card(16), vendor: 'apple', unified: true }], KLEIN)).toBeUndefined()
  })
})

it.each([
  ['others took a little', 5.5, 0.9, true],
  ['others took so much that its limit is lower', 7.4, 2, false],
  ['others gave back so much that its limit is higher', 5.4, -1.5, false],
  ['others took much of a card with room for all of it still', 24, 5, true],
])('a server keeps its room when %s: with %f GB free and %f GB more in use, %s', (_, free, more, kept) => {
  const room = roomOn([card(64, 64 - free)], KLEIN)!
  expect(holds({ ...room, used: 20 * GIB }, (20 + more) * GIB)).toBe(kept)
})
