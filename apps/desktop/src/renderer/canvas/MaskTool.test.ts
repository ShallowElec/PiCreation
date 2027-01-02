import { act, createElement } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { dropFile, endsInEdit } from '../unsaved'
import { cancelGesture } from './gesture'
import {
  BRUSH,
  chooseMaskMode,
  eraseMask,
  MaskTint,
  MaskTool,
  mergeObject,
  objectFound,
  polygonMask,
  resizeBrush,
  sizeBrush,
  useMaskTool,
} from './MaskTool'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const path = (...xy: number[]) => Array.from({ length: xy.length / 2 }, (_, i) => ({ x: xy[2 * i]!, y: xy[2 * i + 1]! }))

/** A mask of `width` pixels a row as rows of `#` (taken in) and `.`. */
const rows = (mask: Uint8Array, width: number) =>
  Array.from({ length: mask.length / width }, (_, y) => [...mask.subarray(y * width, (y + 1) * width)].map((v) => (v ? '#' : '.')).join(''))

it.each([
  ['a square', path(1, 1, 4, 1, 4, 3, 1, 3), ['.....', '.###.', '.###.', '.....']],
  ['the same square drawn the other way round', path(1, 3, 4, 3, 4, 1, 1, 1), ['.....', '.###.', '.###.', '.....']],
  ['a triangle, by the middles of its pixels', path(0, 0, 4, 0, 0, 4), ['###..', '##...', '#....', '.....']],
  ['an L, whose notch stays out', path(0, 0, 5, 0, 5, 2, 2, 2, 2, 4, 0, 4), ['#####', '#####', '##...', '##...']],
  [
    'a loop drawn over itself, which stays filled',
    path(0, 0, 5, 0, 5, 4, 1, 4, 1, 1, 4, 1, 4, 3, 0, 3),
    ['#####', '#####', '#####', '.####'],
  ],
  ['a path past the edges, cut at them', path(-3, -3, 9, -3, 9, 9, -3, 9), ['#####', '#####', '#####', '#####']],
  ['a line, which takes in nothing', path(0, 0, 5, 4), ['.....', '.....', '.....', '.....']],
])('a lasso fills the inside of its path and nothing outside: %s', (_, lasso, filled) => {
  expect(rows(polygonMask(lasso, 5, 4), 5)).toEqual(filled)
})

it.each([
  ['adds to the mask', false, [255, 255, 255, 0]],
  ['with its first click an exclude, takes away from it', true, [0, 255, 0, 0]],
])("an object's mask %s", (_, subtract, values) => {
  // Pixels: in the mask and the object; in the mask only; in the object only; in neither.
  const rgba = (...v: number[]) => Uint8ClampedArray.from(v.flatMap((x) => [x, x, x, 255]))
  const merged = mergeObject(rgba(255, 255, 0, 0), rgba(255, 0, 255, 0), subtract)
  expect([0, 1, 2, 3].map((i) => merged[i * 4])).toEqual(values)
})

const none = () => undefined
/** Resolves once the mask of the last stroke is packed and on its way into the project. */
const packed = () => vi.waitFor(() => expect(api.storePicture).toHaveBeenCalled())

it('reports a pending mask store and publishes its resulting asset only after that store finishes', async () => {
  const mask = `${'b'.repeat(64)}.png`
  let finish: (asset: string) => void = () => undefined
  vi.spyOn(api, 'storePicture').mockReturnValue(new Promise((resolve) => (finish = resolve)))
  const onMask = vi.fn()
  const onStoring = vi.fn()
  const { page, pointer } = brush(onMask, onStoring)
  await pointer('pointerdown', 1, 2)
  await pointer('pointerup', 1, 2)
  await packed()
  expect({ pending: onStoring.mock.calls.length, published: onMask.mock.calls }).toEqual({ pending: 1, published: [] })
  await page.settle(() => finish(mask))
  expect(onMask).toHaveBeenCalledExactlyOnceWith(mask, null, 'a')
})

it('hands a mask on with the picture its strokes were drawn on, though another took its place since the first', async () => {
  const mask = `${'b'.repeat(64)}.png`
  const first = Promise.withResolvers<string>()
  vi.spyOn(api, 'storePicture').mockReturnValueOnce(first.promise).mockResolvedValue(mask)
  const onMask = vi.fn()
  const { page, pointer, show } = brush(onMask)
  await pointer('pointerdown', 1, 2)
  show(null, 'b')
  await pointer('pointerup', 1, 2)
  await packed()
  for (const type of ['pointerdown', 'pointerup']) await pointer(type, 2, 3)
  await vi.waitFor(() => expect(onMask).toHaveBeenCalled())
  await page.settle(() => first.resolve(mask))
  expect(onMask.mock.calls).toEqual([[mask, null, 'a']])
})

it('says that a mask is too large where the memory left does not hold it', async () => {
  vi.spyOn(api, 'storePicture').mockRejectedValue(new RangeError('Array buffer allocation failed'))
  const onStoring = vi.fn()
  const { pointer } = brush(none, onStoring)
  await pointer('pointerdown', 1, 2)
  await pointer('pointerup', 1, 2)
  await expect(onStoring.mock.calls[0]![0]).rejects.toThrow('选区太大，内存不足')
})

/** The pictures the page loads from now on, in order, whose test says when each is there or failed. */
function loads() {
  const images: { src: string; onload(): void; onerror(): void }[] = []
  const add = (img: (typeof images)[number]) => images.push(img)
  vi.stubGlobal(
    'Image',
    class {
      constructor() {
        add(this as unknown as (typeof images)[number])
      }
    },
  )
  return images
}

it('does not bring back a mask cleared while its last stroke is being stored', async () => {
  const images = loads()
  const last = Promise.withResolvers<string>()
  vi.spyOn(api, 'storePicture').mockReturnValue(last.promise)
  const onMask = vi.fn()
  const { page, pointer, show } = brush(onMask)
  show(`${'b'.repeat(64)}.png`)
  await page.settle(() => images[0]!.onload())
  await pointer('pointerdown', 1, 2)
  await pointer('pointerup', 1, 2)
  await packed()
  show(null)
  await page.settle(() => last.resolve(`${'c'.repeat(64)}.png`))
  expect(onMask).not.toHaveBeenCalled()
})

it('takes no stroke before the mask of the step is drawn, which would be stored without it', async () => {
  const images = loads()
  const onStoring = vi.fn<(work: Promise<unknown>) => void>()
  const { page, pointer, show, pictures } = brush(none, onStoring)
  const press = async () => {
    await pointer('pointerdown', 1, 2)
    await pointer('pointerup', 1, 2)
    return onStoring.mock.calls.length
  }
  show(`${'b'.repeat(64)}.png`)
  const strip = mount(createElement(() => useMaskTool().status?.text))
  const before = [await press(), strip.text()]
  await page.settle(() => images[0]!.onload())
  expect([before, strip.text(), pictures, await press()]).toEqual([[0, '正在加载选区…'], '', images, 1])
  // Finishing this stroke later would clear the next tool's pending painting for the same file.
  await onStoring.mock.calls[0]![0]
})

it('ends the stroke under way as a mask from elsewhere comes, which it would be stored without', async () => {
  loads()
  const onStoring = vi.fn()
  const { pointer, show } = brush(none, onStoring)
  await pointer('pointerdown', 1, 2)
  show(`${'b'.repeat(64)}.png`)
  await pointer('pointermove', 1, 3)
  await pointer('pointerup', 1, 3)
  expect(onStoring).not.toHaveBeenCalled()
})

it.each([
  ['is still being stored', () => new Promise<string>(none)],
  ['could not be stored', () => Promise.reject(new Error('磁盘已满'))],
])('shows a mask that %s once its tool is there again, to go on from it', async (_, store) => {
  onTestFinished(() => dropFile('p/s/mask', true))
  vi.spyOn(api, 'storePicture').mockImplementation(store)
  const file = { name: '', card: 'p', place: 'p/s/mask', store: none as never }
  const { page, pointer, show, pictures } = brush(none, (work) => void endsInEdit(file, work))
  await pointer('pointerdown', 1, 2)
  await pointer('pointerup', 1, 2)
  await act(packed)
  page.show(null)
  show(null)
  expect(pictures).toEqual([expect.objectContaining({ nodeName: 'CANVAS' })])
})

it('draws a mask from elsewhere though something else is stored while it loads', async () => {
  const images = loads()
  const { page, show, pictures } = brush()
  show(`${'b'.repeat(64)}.png`)
  await page.settle(() => void endsInEdit({ name: '', card: 'p', place: 'p/s/mask', store: none as never }, Promise.resolve()))
  await page.settle(() => images[0]!.onload())
  expect(pictures).toEqual(images)
})

it('says that a mask did not load, and loads it again on a press on the picture', async () => {
  const images = loads()
  const { page, pointer, show, pictures } = brush()
  const strip = mount(createElement(() => useMaskTool().status?.text))
  show(`${'b'.repeat(64)}.png`)
  await page.settle(() => images[0]!.onerror())
  expect(strip.text()).toBe('选区加载失败')
  await pointer('pointerdown', 1, 2)
  await page.settle(() => images[1]!.onerror())
  expect(strip.text()).toBe('选区加载失败，清除后可重新选择')
  await pointer('pointerdown', 1, 2)
  await page.settle(() => images[2]!.onload())
  expect([strip.text(), pictures, images[2]!.src]).toEqual(['', [images[2]], images[0]!.src])
})

it.each<[string, (tool: ReturnType<typeof brush>) => unknown]>([
  ['another way to mark is chosen', ({ page }) => page.settle(() => chooseMaskMode('brush'))],
  ['the mask is turned round', ({ show }) => show(`${'d'.repeat(64)}.png`)],
  ['the tool is left', ({ page }) => page.show(null)],
])('an object being looked for counts as nothing to be saved, and is no longer waited for once %s', async (_, givesUp) => {
  vi.stubGlobal('Image', class {})
  vi.spyOn(api, 'selectObject').mockReturnValue(new Promise(none))
  chooseMaskMode('object')
  const onStoring = vi.fn()
  const tool = brush(none, onStoring)
  await tool.pointer('pointerdown', 1, 2)
  const found = objectFound()
  await givesUp(tool)
  await expect(found).resolves.toBe('dropped')
  expect([objectFound(), onStoring.mock.calls]).toEqual([undefined, []])
})

afterEach(() => {
  act(() => {
    chooseMaskMode('brush')
    eraseMask(false)
    sizeBrush(0.06)
  })
  vi.restoreAllMocks()
})

/**
 * A mask tool on a 4×4 picture drawn 4 px wide at the page's corner, beside its panel, and the brush strokes its canvas
 * is told to draw: each from where to where, in which colour. The fake DOM's elements have no size and its canvases
 * draw nothing, so this one box has a size and this one canvas tells.
 */
function brush(onMask: (mask: string) => void = none, onStoring: (file: Promise<unknown>) => void = none) {
  const page = mount(null)
  vi.spyOn(Object.getPrototypeOf(document.body), 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 4, height: 4 })
  const strokes: { from: number[]; to: number[]; colour: string; radius?: number }[] = []
  /** What the canvas is told to hold again, by `putImageData`: the pixels it gave back, named by when it gave them. */
  const restored: string[] = []
  /** The pictures drawn on it. */
  const pictures: unknown[] = []
  let reads = 0
  const context = {
    strokeStyle: '',
    fillStyle: '',
    fillRect: none,
    beginPath: none,
    arc: (x: number, y: number, radius: number) => strokes.push({ from: [x, y], to: [x, y], colour: context.fillStyle, radius }),
    fill: none,
    stroke: none,
    getImageData: () => ({ name: `read ${++reads}`, data: new Uint8ClampedArray(64), width: 4, height: 4 }),
    putImageData: ({ name }: { name: string }) => void restored.push(name),
    drawImage: (picture: unknown) => void pictures.push(picture),
    moveTo: (x: number, y: number) => strokes.push({ from: [x, y], to: [], colour: context.strokeStyle }),
    lineTo: (x: number, y: number) => void (strokes.at(-1)!.to = [x, y]),
  }
  const make = document.createElement
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    Object.assign(make(tag), tag === 'canvas' ? { getContext: () => context } : {}),
  )
  if (!vi.isMockFunction(api.storePicture)) vi.spyOn(api, 'storePicture').mockResolvedValue(`${'c'.repeat(64)}.png`)
  const show = (mask: string | null, source = 'a') =>
    page.show(
      createElement(MaskTool, {
        ...{ style: {}, width: 4, height: 4, source, waits: false, onPlatform: none },
        ...{ mask, file: 'p/s/mask', onMask, onStoring },
      }),
    )
  show(null)
  const pointer = (type: string, id: number, at: number, altKey = false) =>
    page.fire(type, 'mask-tool', { button: 0, buttons: 1, pointerId: id, clientX: at, clientY: at, altKey })
  const erase = (on: boolean) => eraseMask(on)
  return { page, strokes, restored, pictures, pointer, erase, show }
}

it('a press without a drag paints a disc as wide as the brush', async () => {
  const { pointer, strokes } = brush()
  const diameter = 0.06 * 4
  await pointer('pointerdown', 1, 2)
  await pointer('pointerup', 1, 2)
  expect(strokes).toMatchObject([{ from: [2, 2], radius: diameter / 2 }])
})

it('a stroke Escape cancels is rubbed out and never stored', async () => {
  const onStoring = vi.fn()
  const { page, restored, pointer } = brush(none, onStoring)
  await pointer('pointerdown', 1, 1)
  await pointer('pointermove', 1, 2)
  await page.settle(() => void cancelGesture())
  await pointer('pointerup', 1, 2)
  expect({ restored, stored: onStoring.mock.calls }).toEqual({ restored: ['read 1'], stored: [] })
})

it('a stroke whose tool goes is not stored, nor is it there for Escape to cancel', async () => {
  const onStoring = vi.fn()
  const { page, pointer } = brush(none, onStoring)
  await pointer('pointerdown', 1, 1)
  page.show(null)
  expect([cancelGesture(), onStoring.mock.calls]).toEqual([false, []])
})

it('a stroke the pointer was taken from leaves no point behind: the next press paints only where it is', async () => {
  const { strokes, pointer } = brush()
  await pointer('pointerdown', 1, 1)
  await pointer('pointermove', 1, 2)
  await pointer('pointercancel', 1, 2)
  await pointer('pointerdown', 2, 3)
  expect(strokes.at(-1)).toMatchObject({ from: [3, 3], to: [3, 3] })
})

it.each([
  ['paints', false, false, '#fff'],
  ['takes away with 减去 on', true, false, '#000'],
  ['rubs out with Alt held', false, true, '#000'],
  ['paints with 减去 on and Alt held, which turns it the other way', true, true, '#fff'],
])('the brush %s', async (_, on, alt, colour) => {
  const { strokes, pointer, erase, page } = brush()
  await page.settle(() => erase(on))
  await pointer('pointerdown', 1, 1, alt)
  expect(strokes.at(-1)?.colour).toBe(colour)
})

it('[ and ] size the brush a step at a time, within its sizes', async () => {
  const { page, pointer, strokes } = brush()
  const sizes = []
  for (const [by, times] of [
    [-1, 30],
    [1, 1],
    [1, 30],
  ] as const) {
    await page.settle(() => Array.from({ length: times }, () => resizeBrush(by)))
    await pointer('pointerdown', 1, 2)
    await pointer('pointerup', 1, 2)
    sizes.push(strokes.at(-1)?.radius)
  }
  expect(sizes).toEqual([(BRUSH.min * 4) / 2, ((BRUSH.min + BRUSH.step) * 4) / 2, (BRUSH.max * 4) / 2])
})

it('a mask put down still shows its tint and offers nothing to draw with', () => {
  const mask = `${'b'.repeat(64)}.png`
  const page = mount(createElement(MaskTint, { style: {}, mask }))
  expect({
    tint: page
      .tagged('img')
      .find((i) => i.class === 'edit-tool mask-tint')
      ?.src?.includes(mask),
    tool: page.tagged('div').some((d) => d.class?.includes('mask-tool')),
  }).toEqual({ tint: true, tool: false })
})
