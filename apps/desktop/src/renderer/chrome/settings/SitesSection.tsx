/**
 * The model sites the plugins turned on, one group each: the API token the kernel signs in to the site with, and
 * signing out of it, in the kernel and in the desktop app's window for the site.
 */
import { useEffect, useState } from 'react'
import type { CredentialInfo } from '@picreation/kernel/shared/api'
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import * as act from '../../actions'
import { api } from '../../bridge'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { CredentialRow } from './pluginFields'
import { Group, Row } from './primitives'

/** One site: its token, when its rule signs in with one, and 清除登录. */
export function SiteLogin({ site, token }: { site: SiteShellRule; token: CredentialInfo | undefined }) {
  const help = site.token?.help
  return (
    <Group title={site.name}>
      {token && (
        <CredentialRow
          c={{ ...token, title: 'API 令牌' }}
          detail={
            help && (
              <a className="link" href={help} target="_blank" rel="noreferrer">
                在哪里创建
              </a>
            )
          }
        />
      )}
      <Row label="登录" note={shell ? '清除保存的 API 令牌，以及网站窗口中的登录状态、存储与缓存。' : '清除保存的 API 令牌。'}>
        <button className="link quiet-link" onClick={() => void act.sites.clearLogin(site)}>
          清除登录
        </button>
      </Row>
    </Group>
  )
}

export function SitesSection({ store }: { store: Store }) {
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const { entries } = useStore(store, (s) => s.contributions)
  const [sites, setSites] = useState<SiteShellRule[] | null>(null)
  // The sites are those of the plugins turned on, so they are read again whenever the contributions change.
  useEffect(() => {
    let current = true
    void api.siteRules().then((rules) => current && setSites(rules), act.failed)
    return () => {
      current = false
    }
  }, [entries])
  if (!sites) return null
  const tokenOf = ({ token }: SiteShellRule) =>
    token && plugins.find((p) => p.id === token.plugin)?.credentials.find((c) => c.key === token.credential)
  // In a browser a site with no token keeps no login the app could clear.
  const shown = sites.filter((site) => shell || tokenOf(site))
  if (shown.length === 0)
    return (
      <Group>
        <Row label="没有可登录的网站" note="启用提供模型网站的插件后，可在这里填写网站的 API 令牌。" />
      </Group>
    )
  return shown.map((site) => <SiteLogin key={site.id} site={site} token={tokenOf(site)} />)
}
