import { describe, expect, it } from 'vitest'
import { groundFor, laidOn } from './keyGround'

/** 10 pixels by 10: the first half see-through, the rest `colour`. */
const cutOut = (colour: number[]) => ({
  width: 10,
  height: 10,
  data: Uint8Array.from(Array.from({ length: 100 }, (_, i) => (i < 50 ? [0, 255, 0, 0] : [...colour, 255])).flat()),
})
const [GREEN, BLUE, GRAY] = [[0, 177, 64], [30, 90, 210], [128, 128, 128]] // prettier-ignore

describe('the ground a cut-out is laid on', () => {
  it.each([
    ['a red one', [200, 40, 40], '戴一顶帽子', GREEN],
    ['one with green in it', [40, 170, 60], '戴一顶帽子', BLUE],
    ['a green thing asked for', [200, 40, 40], '戴一顶绿色的帽子', BLUE],
    ['a green thing asked for in English', [200, 40, 40], 'a Green hat', BLUE],
    ['a word that only holds a colour’s name', [200, 40, 40], 'a greenhouse', GREEN],
    ['a green thing for a blue one', [40, 80, 200], '戴一顶绿色的帽子', GRAY],
  ])('is a colour that is in neither the picture nor the request: %s', async (_, colour, words, ground) => {
    expect(await groundFor(cutOut(colour), words)).toEqual(ground)
  })

  it('is none for an opaque picture', async () => {
    const { data, ...size } = cutOut([200, 40, 40])
    expect(await groundFor({ ...size, data: data.map((v, i) => (i % 4 === 3 ? 255 : v)) }, '')).toBeNull()
  })

  it('shows through by as much as the picture does', async () => {
    const laid = await laidOn({ width: 3, height: 1, data: Uint8Array.of(9, 9, 9, 0, 200, 40, 40, 255, 200, 77, 64, 51) }, [0, 177, 64])
    expect([...laid.data]).toEqual([0, 177, 64, 255, 200, 40, 40, 255, 40, 157, 64, 255])
  })
})
