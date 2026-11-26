import type { CredentialInfo } from '@picreation/kernel/shared/api'
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { toast } from '../../toast'
import { SiteLogin } from './SitesSection'

// The page in the desktop app, whose preload set the shell before the page's modules read it at import.
const clearSiteSession = vi.hoisted(() => {
  const clear = vi.fn((_site: string) => Promise.resolve())
  vi.stubGlobal('window', { picreationShell: { clearSiteSession: clear } })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  return clear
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
  expect(html).toContain('API 令牌')
  expect(html).toContain('href="https://huggingface.co/settings/tokens"')
  expect(html).toContain('在哪里创建')
})

it('clears the login in the kernel and the shell', async () => {
  const clearSiteLogin = vi.spyOn(api, 'clearSiteLogin').mockResolvedValue(undefined)
  await act.sites.clearLogin(SITE)
  expect(clearSiteLogin).toHaveBeenCalledWith('huggingface')
  expect(clearSiteSession).toHaveBeenCalledWith('huggingface')
  expect(toast).toHaveBeenCalledWith('已清除 Hugging Face 的登录')
})
