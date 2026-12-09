import type { SiteOffer } from '@picreation/kernel/shared/sites'
import { expect, it } from 'vitest'
import { menuOf, navKey, pickOf, typedAddress, windowTitle, type KeyInput } from './siteControls'

const example = (index: number, prompt: string) => ({ index, picture: `https://x.example/${index}.png`, fields: { prompt }, resources: [] })

const OFFER: SiteOffer = {
  id: 'o1',
  site: 'hub',
  page: 'https://hub.example/m/1',
  card: { name: 'black-forest-labs/FLUX.1-schnell' },
  files: [
    { id: 'ae', name: 'ae.safetensors', size: 335_304_388, have: 'm1' },
    { id: 'flux', name: 'flux1-schnell.safetensors', size: 23_782_506_688 },
  ],
  groups: [{ id: 'all', name: 'black-forest-labs/FLUX.1-schnell', files: ['model_index.json', 'vae/x.safetensors'], size: 33_700_000_000 }],
  examples: Array.from({ length: 8 }, (_, i) => example(i, i === 0 ? `a  cat\n${'x'.repeat(50)}` : `picture ${i}`)),
}

it('lists an offer’s groups, files and first six examples under their headings, sizes in the units 下载 uses', () => {
  const { title, sections } = menuOf(OFFER)
  expect(title).toBe('black-forest-labs/FLUX.1-schnell')
  expect(sections.map((s) => [s.heading, s.items.length])).toEqual([
    ['整个文件夹', 1],
    ['单个文件', 2],
    ['示例图', 6],
  ])
  expect(sections[0]?.items[0]?.facts).toEqual(['2 个文件', '33.7 GB'])
  expect(sections[1]?.items.map((i) => [i.label, i.facts, i.have])).toEqual([
    ['ae.safetensors', ['335 MB'], true],
    ['flux1-schnell.safetensors', ['23.8 GB'], undefined],
  ])
  expect(sections[2]?.items[0]?.label).toBe(`复现：a cat ${'x'.repeat(34)}…`)
})

it('leaves out a heading with nothing under it', () => {
  expect(menuOf({ ...OFFER, groups: [], examples: [] }).sections.map((s) => s.heading)).toEqual(['单个文件'])
})

it.each<[string, unknown, ReturnType<typeof pickOf>]>([
  ['a group it lists', 'g:all', { group: 'all' }],
  ['a file it lists', 'f:flux', { file: 'flux' }],
  ['an example it lists', 'e:5', { example: 5 }],
  ['an example past the six it lists', 'e:6', undefined],
  ['a file it does not list', 'f:other', undefined],
  ['a group id given as a file', 'f:all', undefined],
  ['no string', 7, undefined],
])('takes from the menu only an item it lists: %s', (_, id, pick) => {
  expect(pickOf(OFFER, id)).toEqual(pick)
})

const key = (key: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  type: 'keyDown',
  key,
  alt: false,
  control: false,
  meta: false,
  shift: false,
  ...mods,
})

it.each<[string, KeyInput, boolean, ReturnType<typeof navKey>]>([
  ['Alt+←', key('ArrowLeft', { alt: true }), false, 'back'],
  ['Alt+→', key('ArrowRight', { alt: true }), false, 'forward'],
  ['⌘[', key('[', { meta: true }), true, 'back'],
  ['⌘]', key(']', { meta: true }), true, 'forward'],
  ['F5', key('F5'), false, 'reload'],
  ['Ctrl+R', key('r', { control: true }), false, 'reload'],
  ['⌘R', key('r', { meta: true }), true, 'reload'],
  ['Ctrl+L', key('l', { control: true }), false, 'address'],
  ['F6', key('F6'), false, 'address'],
  ['Ctrl+W', key('w', { control: true }), false, 'close'],
  ['← alone, which the page scrolls by', key('ArrowLeft'), false, undefined],
  ['Ctrl+Shift+R', key('R', { control: true, shift: true }), false, undefined],
  ['Ctrl+R on macOS, which is no command there', key('r', { control: true }), true, undefined],
  ['⌘← on macOS, which moves to the start of a line in a field', key('ArrowLeft', { meta: true }), true, undefined],
  ['a key let go', { ...key('F5'), type: 'keyUp' }, false, undefined],
])('%s does what it does in a browser', (_, input, mac, action) => {
  expect(navKey(input, mac)).toBe(action)
})

it.each<[string, string | undefined]>([
  ['huggingface.co/black-forest-labs', 'https://huggingface.co/black-forest-labs'],
  ['  https://civitai.com/models/1  ', 'https://civitai.com/models/1'],
  ['http://huggingface.co/', 'http://huggingface.co/'],
  ['flux', undefined],
  ['flux schnell', undefined],
  ['javascript:alert(1)', undefined],
  ['file:///etc/passwd', undefined],
  ['', undefined],
])('reads the typed address %j as %s', (typed, url) => {
  expect(typedAddress(typed)).toBe(url)
})

it.each([
  [
    'a page that names the site, as its own title alone',
    'Hugging Face – The AI community building the future.',
    'Hugging Face – The AI community building the future.',
  ],
  ['a page titled with the site’s name only, as the name once', 'Hugging Face', 'Hugging Face'],
  [
    'a page that does not name the site, with the site after it',
    'black-forest-labs/FLUX.1-dev',
    'black-forest-labs/FLUX.1-dev — Hugging Face',
  ],
  ['a page with no title yet, as the site', '', 'Hugging Face'],
])('titles the window of %s', (_, page, title) => {
  expect(windowTitle(page, 'Hugging Face')).toBe(title)
})
