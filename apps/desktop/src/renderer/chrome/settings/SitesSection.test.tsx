import type { CredentialInfo } from '@picreation/kernel/shared/api'
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { toast } from '../../toast'
import { SiteLogin } from './SitesSection'

// The page in the desktop app, whose preload set the shell before the page's modules read it at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
const { clearSiteSession, openSite } = vi.hoisted(() => {
  const clear = vi.fn((_site: string) => Promise.resolve())
  const open = vi.fn((_site: string) => Promise.resolve())
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { clearSiteSession: clear, openSite: open } })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return { clearSiteSession: clear, openSite: open }
})

vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

const SITE: SiteShellRule = {
  id: 'huggingface',
  name: 'Hugging Face',
  home: 'https://huggingface.co/',
  hosts: ['huggingface.co'],
  signIn: [],
  downloads: [],
  token: { plugin: 'picreation.site-huggingface', credential: 'token', help: 'https://huggingface.co/settings/tokens' },
}

const TOKEN: CredentialInfo = { plugin: 'picreation.site-huggingface', key: 'token', type: 'secret', title: '令牌', saved: true }

it('shows the site’s token as its API token, with a link to where the site makes one', () => {
  const html = renderToStaticMarkup(<SiteLogin site={SITE} token={TOKEN} />)
  expect(html).toContain('访问令牌')
  expect(html).toContain('href="https://huggingface.co/settings/tokens"')
  expect(html).toContain('获取令牌')
})

it.each([
  ['with its icon before its name', { icon: '/plugins/acme.hub/icons/hub.svg' }, true],
  ['by its name alone without one', {}, false],
])('titles a site %s', (_, patch, drawn) => {
  const html = renderToStaticMarkup(<SiteLogin site={{ ...SITE, ...patch }} token={undefined} />)
  expect(html).toContain('Hugging Face')
  expect(html.includes('<img class="plugin-image" src="/plugins/acme.hub/icons/hub.svg"')).toBe(drawn)
})

it('opens the site’s window from its card in the 网站 tab', async () => {
  const page = mount(<SiteLogin site={SITE} token={undefined} />)
  await page.click('打开网站')
  expect(openSite).toHaveBeenCalledWith('huggingface')
})

it('清除登录 asks first, and 取消 leaves the login as it was', async () => {
  const clearSiteLogin = vi.spyOn(api, 'clearSiteLogin').mockResolvedValue(undefined)
  const page = mount(<SiteLogin site={SITE} token={TOKEN} />)
  await page.click('清除登录')
  await page.click('取消')
  expect(clearSiteLogin).not.toHaveBeenCalled()
  await page.click('清除登录')
  await page.click('确认清除')
  expect(clearSiteLogin).toHaveBeenCalledWith('huggingface')
})

it('clears the login in the kernel and the shell', async () => {
  const clearSiteLogin = vi.spyOn(api, 'clearSiteLogin').mockResolvedValue(undefined)
  await act.sites.clearLogin(SITE)
  expect(clearSiteLogin).toHaveBeenCalledWith('huggingface')
  expect(clearSiteSession).toHaveBeenCalledWith('huggingface')
  expect(toast).toHaveBeenCalledWith('已清除 Hugging Face 的登录')
})
