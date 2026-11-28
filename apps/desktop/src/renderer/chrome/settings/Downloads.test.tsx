import type { DownloadInfo } from '@picreation/plugin-api'
import type { NetSettings, UpstreamStatus } from '@picreation/kernel/shared/models'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { Choice } from '../../canvas/controls'
import { DownloadRow, Mirrors } from './Downloads'

// The section reads the page's window and location at import, which unit tests do not have: this is the page in a
// browser on the kernel's machine.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

// The real choice renders; the spy hands the tests what a click on one of its options would call.
vi.mock(import('../../canvas/controls'), async (original) => {
  const controls = await original()
  return { ...controls, Choice: vi.fn(controls.Choice) }
})

const NET: NetSettings = { proxy: '', bandwidth: 0, parallel: 2, mirrors: 'auto', picks: {} }

const ORIGIN = { id: 'origin', name: '官方', bytesPerSecond: 3e6 }

const HUGGING_FACE: UpstreamStatus = {
  id: 'huggingface',
  name: 'Hugging Face',
  current: 'origin',
  sources: [ORIGIN, { id: 'hf-mirror', name: 'hf-mirror', bytesPerSecond: 12e6 }],
}

const save = vi.fn<(patch: Partial<NetSettings>) => void>()

beforeEach(() => {
  save.mockClear()
  vi.mocked(Choice).mockClear()
})

const render = (net: Partial<NetSettings>, upstreams = [HUGGING_FACE]) =>
  renderToStaticMarkup(<Mirrors net={{ ...NET, ...net }} upstreams={upstreams} save={save} />)

/** What picking `value` in the rendered choice that offers it saves. */
function choose(value: string, offeredWith: string): void {
  const offers = (o: { value: string }[], v: string) => o.some((option) => option.value === v)
  const props = vi
    .mocked(Choice)
    .mock.calls.map(([p]) => p)
    .find((p) => offers(p.options, offeredWith) && offers(p.options, value))
  props?.onChange(value)
}

it.each([
  ['auto', true],
  ['off', false],
] as const)('the upstream rows show only while mirrors are auto (%s: %s)', (mirrors, shown) => {
  expect(render({ mirrors }).includes('Hugging Face')).toBe(shown)
})

it('switching mirrors off saves off', () => {
  render({})
  choose('off', 'auto')
  expect(save).toHaveBeenCalledWith({ mirrors: 'off' })
})

it.each([
  ['origin', { pypi: 'tuna' }, { pypi: 'tuna', huggingface: 'origin' }],
  ['hf-mirror', { huggingface: 'origin' }, { huggingface: 'hf-mirror' }],
  ['auto', { huggingface: 'hf-mirror', pypi: 'tuna' }, { pypi: 'tuna' }],
])('picking %s for Hugging Face saves the picks', (value, picks, saved) => {
  render({ picks })
  choose(value, 'hf-mirror')
  expect(save).toHaveBeenCalledWith({ picks: saved })
})

/** The words of each option the rendered choices offer. */
const offered = (markup: string) =>
  [...markup.matchAll(/<button[^>]*role="radio"[^>]*>(.*?)<\/button>/g)].map((m) => m[1]?.replace(/<[^>]+>/g, ''))

it('each source is offered with its measured speed', () => {
  expect(offered(render({}))).toContain('hf-mirror 12 MB/s')
})

it('a source cooling down says why in its row', () => {
  const cooling = { ...HUGGING_FACE, sources: [ORIGIN, { id: 'hf-mirror', name: 'hf-mirror', down: '连接超时' }] }
  expect(render({}, [cooling])).toContain('hf-mirror 暂不可用：连接超时')
})

it('a row on 自动 names the source a pick on the upstream around it chose', () => {
  const ghProxy = { id: 'gh-proxy', name: 'gh-proxy' }
  const github: UpstreamStatus = { id: 'github', name: 'GitHub', current: 'gh-proxy', sources: [ORIGIN, ghProxy] }
  const python: UpstreamStatus = {
    id: 'python-build-standalone',
    name: 'Python',
    current: 'gh-proxy',
    sources: [ORIGIN, { id: 'npmmirror', name: 'npmmirror' }, ghProxy],
  }
  render({ picks: { github: 'gh-proxy' } }, [github, python])
  const row = vi
    .mocked(Choice)
    .mock.calls.map(([p]) => p)
    .find((p) => p.options.some((o) => o.value === 'npmmirror'))
  expect(row?.value).toBe('auto')
  expect(row?.options[0]?.label).toBe('自动（当前：gh-proxy）')
})

it('a download a mirror serves names the mirror', () => {
  const d: DownloadInfo = {
    id: 'd',
    name: 'flux.safetensors',
    owner: 'picreation.diffusers',
    file: '/models/flux.safetensors',
    state: 'running',
    priority: 0,
    bytes: 1e9,
    size: 4e9,
    bytesPerSecond: 2e7,
    via: 'hf-mirror',
  }
  expect(renderToStaticMarkup(<DownloadRow d={d} />)).toMatch(/>经由<\/span><span[^>]*>hf-mirror</)
})
