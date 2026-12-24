import { describe, expect, it } from 'vitest'
import type { Bitmap } from './edits'
import { putBack, widened } from './putBack'

type Pixel = readonly number[]
type Painter = (x: number, y: number) => Pixel

const size = { width: 240, height: 160 }
const paint = (at: Painter, { width, height } = size): Bitmap => {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const [r = 0, g = 0, b = 0, a = 255] = at(i % width, Math.floor(i / width))
    data.set([r, g, b, a], i * 4)
  }
  return { width, height, data }
}
const at = (b: Bitmap, x: number, y: number) => [...b.data.subarray((y * b.width + x) * 4, (y * b.width + x) * 4 + 4)]
/** By how much two colours differ, the most of the three. */
const apart = (a: Pixel, b: Pixel) => Math.max(...[0, 1, 2].map((n) => Math.abs((a[n] ?? 0) - (b[n] ?? 0))))

const disc = (cx: number, cy: number, r: number) => (x: number, y: number) => (x - cx) ** 2 + (y - cy) ** 2 < r ** 2
const white = (holds: (x: number, y: number) => boolean) => paint((x, y) => (holds(x, y) ? [255, 255, 255] : [0, 0, 0]))

/** A room: light from one side, a pattern on its wall. */
const room: Painter = (x, y) => [90 + x / 4 + ((x >> 3) % 2) * 12, 110 + y / 4, 150 - x / 5]
/** The same as a model draws it again: a little paler, in another tone. */
const drifted =
  (of: Painter): Painter =>
  (x, y) => {
    const [r = 0, g = 0, b = 0, a = 255] = of(x, y)
    return [r * 0.96 + 8, g * 0.97 + 2, b * 0.96 + 1, a]
  }
const RED: Pixel = [200, 40, 40]
const withDisc =
  (ground: Painter, ...discs: ((x: number, y: number) => boolean)[]): Painter =>
  (x, y) =>
    discs.some((d) => d(x, y)) ? RED : ground(x, y)

const kept = paint(room)
const left = disc(70, 80, 24)
const right = disc(190, 80, 18)

describe('what goes back into a picture drawn anew', () => {
  it.each<[name: string, made: Painter, hole: Bitmap | null, taken: [number, number][], untouched: [number, number][]]>([
    ['the one thing that changed, and nothing of the ground', withDisc(drifted(room), left), null, [[70, 80], [70, 60]], [[70, 20], [150, 80], [5, 5]]],
    ['every thing that changed when no place was marked', withDisc(drifted(room), left, right), null, [[70, 80], [190, 80]], [[130, 80], [5, 5]]],
    ['a thing that grew out of the marked place, whole', withDisc(drifted(room), left), white(disc(70, 80, 10)), [[70, 80], [70, 60], [90, 80]], [[70, 20], [150, 80]]],
    ['what hangs together with the marked place, and no other change', withDisc(drifted(room), left, right), white(disc(70, 80, 10)), [[70, 80], [90, 80]], [[190, 80], [130, 80]]],
    ['a thing put before a plain sky', withDisc(drifted(() => [120, 150, 200]), left), null, [[70, 80]], [[150, 80], [5, 5]]],
  ])('takes %s', async (name, made, hole, taken, untouched) => {
    const before = name.includes('sky') ? paint(() => [120, 150, 200]) : kept
    const { bitmap: picture } = await putBack(before, paint(made), hole)
    // In the colour the model gave it but for the light of the ground, which a drift moves by up to 6 levels.
    for (const [x, y] of taken) expect(apart(at(picture, x, y), RED)).toBeLessThanOrEqual(8)
    for (const [x, y] of untouched) expect(at(picture, x, y)).toEqual(at(before, x, y))
  }) // prettier-ignore

  it.each<[name: string, made: Painter]>([
    ['every place changed', (x, y) => room(x, y).map((v) => v / 4)],
    ['only the tone moved, by a little', drifted(room)],
    ['nothing changed', room],
  ])('leaves a picture as it came when %s and no place was marked', async (_, made) => {
    expect(await putBack(kept, paint(made), null)).toEqual({ bitmap: paint(made) })
  })

  it('fills a marked place with the ground so that no edge shows', async () => {
    const { bitmap: picture } = await putBack(paint(withDisc(room, left)), paint(drifted(room)), white(disc(70, 80, 30)))
    for (let x = 30; x < 110; x++) expect(apart(at(picture, x, 80), at(kept, x, 80))).toBeLessThanOrEqual(3)
  })

  it('holds what is taken to the marked place when asked to', async () => {
    const hole = white(disc(70, 80, 14))
    const { bitmap: picture } = await putBack(kept, paint(withDisc(drifted(room), left)), hole, { within: true })
    expect(apart(at(picture, 70, 80), RED)).toBeLessThanOrEqual(8)
    for (const [x, y] of [[70, 65], [86, 80]] as const) expect(at(picture, x, y)).toEqual(at(kept, x, y)) // prettier-ignore
  })

  it('keeps a picture spoilt all over out of everything but the marked place, and says so', async () => {
    const stained: Painter = (x, y) => (y < 100 ? [255, 0, 255] : room(x, y))
    const { bitmap: picture, astray } = await putBack(kept, paint(stained), white(disc(70, 60, 20)))
    expect(astray).toBe(true)
    for (const [x, y] of [[70, 38], [92, 60], [150, 60]] as const) expect(at(picture, x, y)).toEqual(at(kept, x, y)) // prettier-ignore
  })

  it('keeps the ground of a cut-out clear, whatever the model drew there', async () => {
    // A figure whose clear ground hides pure green, which the model shows as black.
    const figure = disc(120, 80, 60)
    const cutOut = paint((x, y) => (figure(x, y) ? room(x, y) : [0, 255, 0, 0]))
    const made = paint((x, y) => (left(x, y) || !figure(x, y) ? (left(x, y) ? RED : [0, 0, 0]) : room(x, y)))
    const { bitmap: picture } = await putBack(cutOut, made, white(disc(80, 80, 8)))
    expect(at(picture, 80, 80)).toEqual([...at(made, 80, 80).slice(0, 3), 255])
    // The thing reaches past the figure's edge at 60, where nothing showed.
    expect(at(picture, 50, 80)[3]).toBe(0)
    expect(at(picture, 150, 80)).toEqual(at(cutOut, 150, 80))
  })

  // A figure whose outline is at 60, and a small one that is all in what is marked.
  const [figure, small] = [disc(120, 80, 60), disc(120, 80, 20)]
  it.each([
    ['what is drawn anew across its outline', figure, disc(60, 80, 20), false, [72, 48], [255, 0]],
    ['what is taken out across its outline', figure, disc(60, 80, 20), true, [72, 48], [255, 0]],
    ['a figure drawn anew whole', small, disc(120, 80, 35), false, [120, 90], [255, 0]],
    ['a figure taken out whole', small, disc(120, 80, 35), true, [120, 90], [0, 0]],
  ])('shows all or nothing of a cut-out for %s', async (_, holds, marked, erased, places, alphas) => {
    const cutOut = paint((x, y) => (holds(x, y) ? room(x, y) : [0, 0, 0, 0]))
    const made = paint((x, y) => (holds(x, y) ? room(x, y) : [255, 255, 255]))
    const { bitmap: picture } = await putBack(cutOut, made, white(marked), { erased })
    expect(places.map((x) => at(picture, x, 80)[3])).toEqual(alphas)
  })

  /** A figure at the bottom of clear ground, a mark over its head, and a hat with a white band drawn there. */
  const body = (_: number, y: number) => y > 100
  const over = white((x, y) => x > 60 && x < 180 && y > 40 && y < 115)
  const hat = (x: number, y: number) => x > 90 && x < 150 && y > 60 && y < 106
  const band = (x: number, y: number) => x > 100 && x < 140 && y > 75 && y < 85
  const bare = paint((x, y) => (body(x, y) ? room(x, y) : [0, 0, 0, 0]))
  const withHat =
    (ground: Painter): Painter =>
    (x, y) =>
      band(x, y) ? ground(x, y) : hat(x, y) ? RED : body(x, y) ? room(x, y) : ground(x, y)

  it.each<[string, Painter, number[]]>([
    ['on white, as one without transparency does', () => [255, 255, 255], [255, 255, 0, 0]],
    ['on a ground a little off white', () => [246, 248, 243], [255, 255, 0, 0]],
    ['on black', () => [0, 0, 0], [255, 255, 0, 0]],
    ['on clear ground of its own', () => [0, 0, 0, 0], [255, 0, 0, 0]],
  ])('shows a hat a model drew over the head of a cut-out %s, and no ground with it', async (_, ground, alphas) => {
    const { bitmap: picture } = await putBack(bare, paint(withHat(ground)), over, { within: true })
    expect(apart(at(picture, 95, 80), RED)).toBeLessThanOrEqual(8)
    // The hat, its band, beside it in the mark and past the mark.
    const places = [[95, 80], [120, 80], [70, 60], [20, 20]] as const // prettier-ignore
    expect(places.map(([x, y]) => at(picture, x, y)[3])).toEqual(alphas)
  })

  it.each<[string, Painter]>([
    ['a scene on it', (x, y) => [x, y, 255 - x]],
    ['a ground of its own in what was marked', (x, y) => (over.data[(y * size.width + x) * 4] ? [120, 150, 200] : [255, 255, 255])],
  ])('leaves the ground of a cut-out clear where the model drew %s', async (_, ground) => {
    const { bitmap: picture } = await putBack(bare, paint(withHat(ground)), over, { within: true })
    expect(at(picture, 70, 60)[3]).toBe(0)
  })

  const wide = { width: 512, height: 512 }
  /** From 1 inside `r` of the middle to 0 over `soft` pixels past it. */
  const fade = (cx: number, cy: number, r: number, soft: number) => (x: number, y: number) =>
    Math.max(0, Math.min(1, 1 - (Math.hypot(x - cx, y - cy) - r) / soft))
  const mix = (a: Pixel, b: Pixel, t: number) => [0, 1, 2].map((n) => (a[n] ?? 0) * (1 - t) + (b[n] ?? 0) * t)
  const WHITE: Pixel = [255, 255, 255]
  it.each<[string, Painter]>([
    ['a soft shadow beside it', (x, y) => mix(WHITE, [90, 90, 95], fade(150, 300, 10, 90)(x, y))],
    ['a contact shadow, steep but soft', (x, y) => mix(WHITE, [70, 70, 75], fade(150, 330, 8, 26)(x, y))],
    ['a light behind it', (x, y) => mix(WHITE, [255, 200, 90], fade(256, 170, 0, 160)(x, y))],
    ['a vignette', (x, y) => mix([120, 120, 125], WHITE, fade(256, 256, 120, 260)(x, y))],
    ['the noise of a JPEG on the ground', (x, y) => [0, 0, 0].map((_, n) => 249 + (((x * 7 + y * 13 + n * 5) * 31) % 13) - 6)],
  ])('shows a hat whose edge is four pixels soft, and not %s', async (_, ground) => {
    const figure = (x: number, y: number) => x > 190 && x < 322 && y > 300
    const cutOut = paint((x, y) => (figure(x, y) ? RED : [0, 0, 0, 0]), wide)
    const soft = fade(256, 230, 48, 4)
    const made = paint((x, y) => (figure(x, y) ? RED : mix(ground(x, y), [40, 60, 160], soft(x, y))), wide)
    const mark = paint((x, y) => (x > 90 && x < 420 && y > 120 && y < 400 ? [255, 255, 255] : [0, 0, 0]), wide)
    const { bitmap: picture } = await putBack(cutOut, made, mark, { within: true })
    const alphas = (places: [number, number][]) => places.map(([x, y]) => at(picture, x, y)[3])
    expect(alphas([[256, 230], [256, 190], [220, 230], [298, 230]])).toEqual([255, 255, 255, 255]) // prettier-ignore
    expect(alphas([[150, 300], [120, 330], [256, 150], [400, 140], [100, 390]])).toEqual([0, 0, 0, 0, 0]) // prettier-ignore
  })

  it('shows a hat, and not the dark soft shadow between its brim and the head', async () => {
    const page = { width: 640, height: 480 }
    const head = (x: number, y: number) => Math.hypot(x - 320, y - 300) < 81
    const hat = (x: number, y: number) => y > 163 && y < 250 && Math.abs(x - 320) < (y > 234 ? 119 : 69)
    const shade: Painter = (x, y) => [0, 0, 0].map(() => 255 - 150 * Math.max(0, 1 - Math.hypot((x - 400) / 44, (y - 262) / 31)))
    const cutOut = paint((x, y) => (head(x, y) ? [90, 60, 50] : [0, 0, 0, 0]), page)
    const made = paint((x, y) => (hat(x, y) ? RED : head(x, y) ? [90, 60, 50] : shade(x, y)), page)
    const mark = paint((x, y) => (x > 187 && x < 453 && y > 125 && y < 291 ? WHITE : [0, 0, 0]), page)
    const { bitmap: picture } = await putBack(cutOut, made, mark)
    expect([at(picture, 400, 243)[3], at(picture, 400, 257)[3], at(picture, 406, 265)[3]]).toEqual([255, 0, 0])
  })

  it('shows a hat whose edge fades into the ground at a gleam', async () => {
    const cutOut = paint((_, y) => (y > 300 ? RED : [0, 0, 0, 0]), wide)
    const gleam = fade(200, 200, 2, 30)
    const made = paint((x, y) => {
      const hat = x > 200 && x < 320 && y > 140 && y < 300
      const ribbon = y > 260 && y < 280 && x > 206 && x < 314
      return y > 300 ? RED : hat ? (ribbon ? WHITE : mix([40, 60, 160], WHITE, gleam(x, y))) : WHITE
    }, wide)
    const mark = paint((x, y) => (x > 100 && x < 420 && y > 80 && y < 320 ? WHITE : [0, 0, 0]), wide)
    const { bitmap: picture } = await putBack(cutOut, made, mark, { within: true })
    expect([at(picture, 260, 220)[3], at(picture, 260, 270)[3], at(picture, 150, 200)[3]]).toEqual([255, 255, 0])
  })

  it.each([false, true])('shows a thing larger than its mark on clear ground, not on the figure (held: %s)', async (within) => {
    const small = white(disc(120, 80, 12))
    const { bitmap: picture } = await putBack(
      bare,
      paint((x, y) => (hat(x, y) ? RED : [255, 255, 255])),
      small,
      { within },
    )
    expect([at(picture, 120, 80)[3], at(picture, 95, 80)[3], at(picture, 70, 80)[3]]).toEqual([255, 255, 0])
    expect(at(picture, 100, 104)).toEqual(at(bare, 100, 104))
  })

  const cream: Painter = (x, y) => (x > 150 && x < 362 && y > 200 ? [120, 60, 30] : [0, 0, 0, 0])
  const folds = (x: number, y: number): Pixel => [0, 1, 2].map(() => 247 + 8 * Math.sin(x / 9) * Math.sin(y / 11))
  it.each<[string, Painter, number]>([
    ['clear where hair was made shorter', (x, y) => (y > 300 ? cream(x, y) : WHITE), 0],
    ['whole where a shirt was made white', (x, y) => (cream(x, y)[3] === 0 ? WHITE : folds(x, y)), 255],
  ])('comes back on white ground %s', async (_, made, alpha) => {
    const mark = paint((x, y) => (y > 150 && y < 400 ? WHITE : [0, 0, 0]), wide)
    const { bitmap: picture } = await putBack(
      paint(cream, wide),
      paint(
        (x, y) =>
          made(x, y)
            .slice(0, 3)
            .concat(made(x, y)[3] === 0 ? [255] : []),
        wide,
      ),
      mark,
    )
    expect([at(picture, 256, 240)[3], at(picture, 200, 260)[3], at(picture, 256, 350)[3]]).toEqual([alpha, alpha, 255])
  })

  it('holds a scene drawn on the clear ground of a cut-out to what was marked', async () => {
    const grass: Painter = (x, y) => (y > 330 ? [60 + ((x * 7 + y * 3) % 40), 140, 50] : WHITE)
    const cutOut = paint((x, y) => (disc(256, 200, 50)(x, y) ? RED : [0, 0, 0, 0]), wide)
    const mark = paint((x, y) => (disc(256, 350, 60)(x, y) ? WHITE : [0, 0, 0]), wide)
    const { bitmap: picture, astray } = await putBack(
      cutOut,
      paint((x, y) => (disc(256, 200, 50)(x, y) ? RED : grass(x, y)), wide),
      mark,
    )
    expect([at(picture, 256, 360)[3], at(picture, 60, 450)[3], astray]).toEqual([255, 0, true])
  })

  it('shows the white eye of a thing drawn on white ground past the mark', async () => {
    const drawn: Painter = (x, y) => (disc(256, 200, 100)(x, y) && !disc(256, 170, 8)(x, y) ? RED : WHITE)
    const mark = paint((x, y) => (disc(256, 260, 50)(x, y) ? WHITE : [0, 0, 0]), wide)
    const cutOut = paint((x, y) => (y > 400 ? [40, 60, 160] : [0, 0, 0, 0]), wide)
    const { bitmap: picture } = await putBack(
      cutOut,
      paint((x, y) => (y > 400 ? [40, 60, 160] : drawn(x, y)), wide),
      mark,
    )
    expect([at(picture, 256, 170)[3], at(picture, 256, 130)[3], at(picture, 60, 60)[3]]).toEqual([255, 255, 0])
  })

  it('keeps the colour of a thing drawn on clear ground, and the figure beside it that the model took away', async () => {
    const figure = (x: number, y: number) => x > 300 && y > 100
    const dog = disc(250, 256, 60)
    const cutOut = paint((x, y) => (figure(x, y) ? [60, 100, 170] : [0, 0, 0, 0]), wide)
    // In another tone, and with only ground where the figure's upper half was.
    const made = paint((x, y) => (dog(x, y) ? [150, 100, 60] : figure(x, y) && y > 256 ? [40, 120, 170] : [0, 0, 0]), wide)
    const mark = paint((x, y) => (disc(250, 256, 40)(x, y) ? WHITE : [0, 0, 0]), wide)
    const { bitmap: picture } = await putBack(cutOut, made, mark)
    expect(apart(at(picture, 240, 256), [150, 100, 60])).toBeLessThanOrEqual(3)
    expect(at(picture, 312, 215)).toEqual([60, 100, 170, 255])
  })

  const [mark, reaching] = [disc(200, 256, 60), disc(240, 256, 100)]
  const wall: Painter = (x, y) => [120 + 30 * Math.sin(x / 6), 130 + 30 * Math.sin(y / 7), 140]
  const straw: Painter = (x, y) => [200 + 40 * Math.sin((x + y) / 3), 170 + 40 * Math.sin((x - y) / 3), 60]
  const saucer =
    (blue: number): Painter =>
    (x, y) =>
      reaching(x, y) ? wall(x, y).map((v, n) => v + (n === 2 ? blue : -blue)) : wall(x, y)
  it.each<[string, Painter, true | undefined, Painter?]>([
    ['a thing reaches out of the mark', (x, y) => (reaching(x, y) ? straw : wall)(x, y), true],
    ['all of the picture got another light', (x, y) => wall(x, y).map((v, n) => v + [70, 10, -60][n]!), true],
    ['a thing fits into the mark', (x, y) => (disc(200, 256, 50)(x, y) ? straw : wall)(x, y), undefined],
    ['only its colour ran into the thing beside it', saucer(60), undefined, saucer(-60)],
  ])('says whether something was cut at the mark when %s', async (_, made, cut, before = wall) => {
    const hole = paint((x, y) => (mark(x, y) ? WHITE : [0, 0, 0]), wide)
    expect((await putBack(paint(before, wide), paint(made, wide), hole, { within: true })).astray).toBe(cut)
  })

  it('leaves what a model made see-through in an opaque picture see-through', async () => {
    const made = paint((x, y) => (left(x, y) ? [0, 0, 0, 0] : room(x, y)))
    const { bitmap: picture } = await putBack(kept, made, white(disc(70, 80, 40)), { within: true })
    expect([at(picture, 70, 80)[3], at(picture, 70, 45)[3]]).toEqual([0, 255])
    expect(apart(at(picture, 70, 45), room(70, 45))).toBeLessThanOrEqual(1)
  })

  it('leaves a veil as thin as it is where something was taken out of it', async () => {
    const veil = paint((x, y) => [...room(x, y), 100])
    const { bitmap: picture } = await putBack(veil, paint(room), white(left), { erased: true })
    expect(at(picture, 70, 80)[3]).toBe(100)
  })

  // A picture past a megapixel takes a second here, nearly all of it in what is tested, and five on a busy runner.
  const LARGE = { timeout: 20_000 }
  it('compares a large photo at a megapixel and leaves every pixel beside the thing exact', LARGE, async () => {
    const large = { width: 1500, height: 800 }
    const thing = disc(500, 400, 100)
    const photo = paint(room, large)
    const { bitmap: picture } = await putBack(photo, paint(withDisc(drifted(room), thing), large), null)
    expect(apart(at(picture, 500, 400), RED)).toBeLessThanOrEqual(8)
    expect(at(picture, 700, 400)).toEqual(at(photo, 700, 400))
  })

  it('takes what was made of a line in a large photo that is thinner than a pixel it is compared by', LARGE, async () => {
    const large = { width: 1500, height: 800 }
    // Rows 400 and 401 are one there.
    const line = paint((_, y) => (y === 400 ? [255] : [0]), large)
    const made = paint(
      withDisc(drifted(room), (_, y) => Math.abs(y - 400) < 12),
      large,
    )
    const { bitmap: picture } = await putBack(paint(room, large), made, line)
    expect(apart(at(picture, 750, 400), RED)).toBeLessThanOrEqual(8)
  })
})

describe('a picture made wider', () => {
  // The room in the middle, with margins of 60 to its left and right that are marked in magenta.
  const marginal = (x: number) => x < 60 || x >= 180
  const margin = white(marginal)

  it('keeps the old picture and goes on from it in its own light, with nothing left of the colour that marked the margin', async () => {
    const page = paint((x, y) => (marginal(x) ? [255, 0, 255] : room(x, y)))
    const picture = await widened(page, paint(drifted(room)), margin)
    for (const x of [90, 120, 150]) expect(at(picture, x, 80)).toEqual(at(kept, x, 80))
    for (const y of [5, 80, 155])
      for (let x = 0; x < size.width; x++) expect(apart(at(picture, x, y), at(kept, x, y))).toBeLessThanOrEqual(4)
  })

  it('goes on see-through where the old picture is see-through at its edge', async () => {
    const page = paint((x, y) => (marginal(x) ? [255, 0, 255] : disc(120, 80, 40)(x, y) ? room(x, y) : [0, 255, 0, 0]))
    const picture = await widened(page, paint(drifted(room)), margin)
    expect([10, 230].map((x) => at(picture, x, 80)[3])).toEqual([0, 0])
    expect(at(picture, 120, 80)).toEqual(at(kept, 120, 80))
  })
})
