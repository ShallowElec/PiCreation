import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import type { DeviceInfo } from '@picreation/kernel/shared/gateway'
import type { SiteOffer, SiteShellRule, SiteStep } from '@picreation/kernel/shared/sites'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { gateway } from '../../gateway'
import { Store } from '../../store'
import { toast } from '../../toast'
import type { Choice } from '../../actions/sites'
import type { LocalPort, Shell } from '../../../shared/shell'
import { ExtensionPairing, KernelAddress, OfferFiles, ServerExtensionPairing, SiteFinder, SiteIcons } from './SiteFinder'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. A page on a server
// follows its gateway's stream, which tells nothing here.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:7860' })
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      removeEventListener() {}
    },
  )
})

vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

beforeEach(() => vi.mocked(toast).mockClear())

const rule = (id: string, name: string, home: string): SiteShellRule => ({
  id,
  name,
  home,
  hosts: [new URL(home).hostname],
  signIn: [],
  downloads: [],
})
const SITES = [rule('huggingface', 'Hugging Face', 'https://huggingface.co/'), rule('civitai', 'Civitai', 'https://civitai.com/')]

const OFFER: SiteOffer = {
  id: 'offer-1',
  site: 'civitai',
  page: 'https://civitai.com/models/4201',
  card: { name: 'Realistic Vision' },
  files: [
    { id: 'f1', name: 'realisticVision_v60.safetensors', size: 2_132_000_000 },
    { id: 'f2', name: 'realisticVision_v60-inpainting.safetensors', size: 2_132_000_000, have: 'model-7' },
  ],
  groups: [{ id: 'g1', name: 'realistic-vision', files: ['model_index.json', 'unet/model.safetensors'], size: 3_400_000_000 }],
}

/** The host elements in `node` that take a click, each with its text, as a user finds them by what they say. */
function clickable(node: ReactNode): { text: string; click: () => void }[] {
  const textOf = (n: ReactNode): string =>
    typeof n === 'string' || typeof n === 'number'
      ? String(n)
      : Array.isArray(n)
        ? n.map(textOf).join('')
        : isValidElement<{ children?: ReactNode }>(n)
          ? textOf(n.props.children)
          : ''
  if (Array.isArray(node)) return node.flatMap(clickable)
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return []
  const { children, onClick } = node.props
  return [...(onClick ? [{ text: textOf(children), click: onClick }] : []), ...clickable(children)]
}

it('lists the enabled sites, in a browser each a link to its home in a new tab', () => {
  const html = renderToStaticMarkup(<SiteIcons sites={SITES} />)
  expect(html).toContain('href="https://huggingface.co/"')
  expect(html).toContain('href="https://civitai.com/"')
  expect(html.match(/target="_blank"/g)).toHaveLength(2)
  expect(html).toContain('用扩展把模型发送到 PiCreation')
  // Nothing to press that would ask a shell to open a window.
  expect(html).not.toContain('<button')
})

it('names each site beside its icon, not only in a tooltip', () => {
  const html = renderToStaticMarkup(<SiteIcons sites={SITES} />)
  // The words of each link, its icon's aria-hidden letter left out.
  const names = [...html.matchAll(/<a class="site-link"[^>]*>(.*?)<\/a>/g)].map((m) =>
    m[1]!.replace(/<span[^>]*aria-hidden[^>]*>.*?<\/span>/g, '').replace(/<[^>]+>/g, ''),
  )
  expect(names).toEqual(SITES.map((s) => s.name))
})

it.each<[string, string | undefined, string, string]>([
  ['its icon', '/plugins/acme.hub/icons/hub.svg', '<img class="plugin-image" src="/plugins/acme.hub/icons/hub.svg"', 'site-glyph'],
  ['the first letter of its name', undefined, '<span class="site-glyph" aria-hidden="true">H</span>', '<img'],
])('shows a site by %s', (_, icon, shown, absent) => {
  const html = renderToStaticMarkup(<SiteIcons sites={[{ ...rule('hub', 'hub', 'https://hub.example/'), ...(icon && { icon }) }]} />)
  expect(html).toContain(shown)
  expect(html).not.toContain(absent)
})

it('shows the files of a pasted model page and queues the one clicked', async () => {
  const siteOffer = vi.spyOn(api, 'siteOffer').mockResolvedValue({ offer: OFFER })
  const downloadModel = vi.spyOn(api, 'downloadModel').mockResolvedValue({ queued: ['d1'], already: [] })
  const found = await act.sites.look('https://civitai.com/models/4201')
  expect(siteOffer).toHaveBeenCalledWith('https://civitai.com/models/4201')
  if (!('offer' in found)) throw new Error(found.problem.message)
  const onPick = (choice: Choice) => void act.sites.download(found.offer, choice)
  const html = renderToStaticMarkup(<OfferFiles offer={found.offer} onPick={onPick} />)
  for (const part of ['Realistic Vision', 'realistic-vision', '整个文件夹', '2 个文件', '3.4 GB', '2.1 GB', '已入库'])
    expect(html).toContain(part)
  // Each fact is a control of its own, not words strung together.
  expect(html).not.toContain('·')
  clickable(OfferFiles({ offer: found.offer, onPick }))
    .find((row) => row.text.includes('realisticVision_v60.safetensors'))
    ?.click()
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('已加入下载队列'))
  expect(downloadModel).toHaveBeenCalledWith({ offer: 'offer-1', files: ['f1'] })
})

it('for a member of a server asks for the file clicked, as each file it lacks says, and offers no folder, which a server takes no request for', async () => {
  vi.spyOn(api, 'downloadModel').mockResolvedValue({ queued: [], already: [], requested: ['r1'] })
  const onPick = (choice: Choice) => void act.sites.download(OFFER, choice)
  const html = renderToStaticMarkup(<OfferFiles offer={OFFER} onPick={onPick} asks />)
  expect([html.match(/请求下载<\/span>/g)?.length, html.includes('整个文件夹')]).toEqual([1, false])
  clickable(OfferFiles({ offer: OFFER, onPick, asks: true }))
    .find((row) => row.text.includes('realisticVision_v60.safetensors'))
    ?.click()
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('已请求，等待所有者批准'))
})

it.each([
  ['waits for the owner reads 等待批准 and asks nothing more', 'waiting', '等待批准', 0],
  ['the owner declined reads 已拒绝 and may be asked again', 'declined', '已拒绝', 1],
] as const)('a file a member asked for that %s, by their requests as they change', (_, state, says, asking) => {
  const files = OFFER.files.map((f) => ({ ...f, request: `key-${f.id}` }))
  const asked = (offered: string | undefined) => (offered === 'key-f1' ? state : undefined)
  const html = renderToStaticMarkup(<OfferFiles offer={{ ...OFFER, files }} onPick={() => undefined} asks askedOf={asked} />)
  expect([html.includes(says), html.match(/请求下载<\/span>/g)?.length ?? 0]).toEqual([true, asking])
})

it('opened at a model page, as a missing model’s source leads here, lists that page’s files at once', async () => {
  const siteOffer = vi.spyOn(api, 'siteOffer').mockResolvedValue({ offer: OFFER })
  const page = mount(<SiteFinder sites={SITES} page="https://civitai.com/models/4201" />)
  await page.settle()
  expect(siteOffer).toHaveBeenCalledWith('https://civitai.com/models/4201')
  expect(page.text()).toContain('realisticVision_v60.safetensors')
})

it.each<[string, () => Promise<SiteStep>, string]>([
  ['an address of no known site’s model page', () => Promise.resolve({ none: true }), '这个地址不是已知网站的模型页'],
  [
    'a page of a site whose files only its own downloads hand over',
    () => Promise.resolve({ capture: { page: 'p' } }),
    '在该网站的模型页下载',
  ],
  ['a site that refused', () => Promise.reject(new KernelError('unavailable', 'Civitai 回答 503')), 'Civitai 回答 503'],
])('says when a pasted address is not a model page it can list: %s', async (_, answer, said) => {
  vi.spyOn(api, 'siteOffer').mockImplementation(answer)
  vi.spyOn(api, 'siteRules').mockResolvedValue(SITES)
  const found = await act.sites.look('https://example.com/models/1')
  expect('problem' in found && found.problem.message).toContain(said)
})

it('names the site whose window downloads the model of a capture page', async () => {
  vi.spyOn(api, 'siteOffer').mockResolvedValue({ capture: { page: 'https://civitai.com/models/9' } })
  vi.spyOn(api, 'siteRules').mockResolvedValue(SITES)
  expect(await act.sites.look('https://civitai.com/models/9')).toMatchObject({
    capture: { site: { id: 'civitai' }, page: 'https://civitai.com/models/9' },
  })
})

it.each<[string, Shell['security'] | undefined, boolean]>([
  ['in a browser, which has no shell, the button greyed as needing the desktop app', undefined, false],
  [
    'in the desktop app, a button that makes a code through the shell',
    { pair: vi.fn() } as Partial<Shell['security']> as Shell['security'],
    true,
  ],
])('shows the kernel’s address to pair the browser extension with, and %s', (_, security, usable) => {
  const html = renderToStaticMarkup(<ExtensionPairing security={security} />)
  expect(html).toContain('http://127.0.0.1:7860')
  expect(html).toContain('生成配对码')
  expect(html.includes('需桌面版')).toBe(!usable)
  expect(html).not.toContain('picreation-kernel pair')
})

it('重新生成 makes a new pairing code in one click', async () => {
  let made = 0
  const pair = vi.fn(() => Promise.resolve({ code: String(123450 + ++made), expiresAt: Date.now() + 300_000, urls: [] }))
  vi.spyOn(api, 'devices').mockResolvedValue([])
  const page = mount(<ExtensionPairing security={{ pair } as Partial<Shell['security']> as Shell['security']} />)
  await page.click('生成配对码')
  await page.click('重新生成')
  expect(pair).toHaveBeenCalledTimes(2)
  expect(page.text()).toContain('123 452')
})

it('on a server pairs a member’s own extension with a code of their account, and disconnects it there', async () => {
  const device = (id: string, name: string, kind: DeviceInfo['kind']): DeviceInfo => ({
    id,
    name,
    kind,
    createdAt: 1,
    lastSeen: 2,
    lastAddress: '10.0.0.2',
  })
  vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', 'browser'), device('e1', 'Chrome 扩展', 'extension')])
  const start = vi.spyOn(gateway, 'devices.pairStart').mockResolvedValue({ code: '123456', expiresAt: Date.now() + 300_000 })
  const remove = vi.spyOn(gateway, 'devices.remove').mockResolvedValue(undefined)
  const store = new Store(
    {
      runs: [],
      asks: [],
      questions: [],
      principal: { scopes: [...ROLES.member] },
      server: { name: '机房', role: 'member' },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<ServerExtensionPairing store={store} />)
  await page.settle()
  await page.click('生成配对码')
  expect([start.mock.calls.length, page.text().includes('123 456'), page.text().includes('笔记本')]).toEqual([1, true, false])
  await page.click('断开')
  await page.click('确认断开')
  expect(remove).toHaveBeenCalledWith('e1')
})

it.each<[string, LocalPort | null, string, boolean]>([
  ['a browser, the address its page uses', null, 'http://127.0.0.1:7860', false],
  ['the app, its fixed port on loopback', { port: 47620, asked: 47620, listening: 47620 }, 'http://127.0.0.1:47620', false],
  [
    'the app whose port was taken, the next free one, said to need pairing again',
    { port: 47620, asked: 47620, listening: 47621 },
    'http://127.0.0.1:47621',
    true,
  ],
])('gives the extension, in %s', (_, local, address, moved) => {
  const html = renderToStaticMarkup(<KernelAddress local={local} />)
  expect(html).toContain(address)
  expect(html.includes('端口 47620 被占用')).toBe(moved)
})
