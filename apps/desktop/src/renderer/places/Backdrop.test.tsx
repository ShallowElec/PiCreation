import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { BackgroundPreview } from './Backdrop'

const urls = vi.hoisted(() => ({ create: vi.fn(() => 'blob:preview'), revoke: vi.fn() }))
const fields = vi.hoisted(() => ({ options: [] as object[], destroyed: 0 }))
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  class TestUrl extends URL {}
  TestUrl.createObjectURL = urls.create
  TestUrl.revokeObjectURL = urls.revoke
  vi.stubGlobal('URL', TestUrl)
})
vi.mock('@picreation/starry', () => ({
  StarField: class {
    constructor(_: HTMLCanvasElement, options: object) {
      fields.options.push(options)
    }
    destroy() {
      fields.destroyed++
    }
  },
}))

afterEach(() => {
  fields.options = []
  fields.destroyed = 0
  urls.create.mockClear()
  urls.revoke.mockClear()
})

it('replaces an image preview URL when its background stops using that image', async () => {
  const image = new Blob(['picture'], { type: 'image/png' })
  const page = mount(<BackgroundPreview background={{ kind: 'image', color: '#110e0b', brightness: 100, image }} />)
  await page.settle()
  expect(page.styleOf('backdrop-preview')?.backgroundImage).toBe('url("blob:preview")')

  page.show(<BackgroundPreview background={{ kind: 'solid', color: '#ffffff', brightness: 100, image }} />)
  await page.settle()
  expect({ image: page.styleOf('backdrop-preview')?.backgroundImage, revoked: urls.revoke.mock.calls }).toEqual({
    image: '',
    revoked: [['blob:preview']],
  })
})

it('does not mount stars for a fully dark 星空 preview', async () => {
  const page = mount(<BackgroundPreview background={{ kind: 'sky', color: '#ffffff', brightness: 0, image: null }} />)
  await page.settle()
  expect(page.tagged('canvas')).toEqual([])
})

it('paints a still, dense 星空 preview and releases its field', async () => {
  const page = mount(<BackgroundPreview background={{ kind: 'sky', color: '#ffffff', brightness: 100, image: null }} />)
  await page.settle()
  expect(fields.options).toEqual([{ density: 3, band: true, parallax: 0.045, drift: 1.3, grain: 0.12, still: true }])

  page.show(null)
  await page.settle()
  expect(fields.destroyed).toBe(1)
})
