/**
 * 获取模型, the 模型库's tab for getting models: the models the engines recommend (可下载), then the model sites the
 * plugins turned on: the sites and the field a model page's address is pasted into (SiteFinder), pairing the browser
 * extension, then one group per site: opening it, the API token the kernel signs in to it with, and signing out of it,
 * in the kernel and in the desktop app's window for it.
 */
import { useState } from 'react'
import type { CredentialInfo } from '@picreation/kernel/shared/api'
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import * as act from '../../actions'
import { PluginImage } from '../../icons'
import { jump, placeAt } from '../../places/places'
import { useSiteRules } from '../../registry'
import { Said } from '../../said'
import { shell } from '../../shell'
import { holds, useStore, type Store } from '../../store'
import { Empty } from '../../ui/labels'
import { OfferedModels } from './Models'
import { CredentialRow } from './pluginFields'
import { Group, Row } from './primitives'
import { ExtensionPairing, OpenSite, ServerExtensionPairing, SiteFinder, useAsked } from './SiteFinder'

/** One site: 打开网站, its token when its rule signs in with one, and 清除登录. */
export function SiteLogin({ site, token }: { site: SiteShellRule; token: CredentialInfo | undefined }) {
  const [clearing, setClearing] = useState(false)
  const help = site.token?.help
  return (
    <Group
      title={
        <span className="icon-title">
          {site.icon && <PluginImage src={site.icon} />}
          {site.name}
        </span>
      }
    >
      <Row
        label="网站"
        note={shell ? '在网站窗口中打开，模型页上可以直接下载到模型库。' : '在新标签页中打开，用浏览器扩展把模型发送到 PiCreation。'}
      >
        <OpenSite site={site} className="link">
          打开网站
        </OpenSite>
      </Row>
      {token && (
        <CredentialRow
          c={{ ...token, title: '访问令牌' }}
          detail={
            help && (
              <a className="link" href={help} target="_blank" rel="noreferrer">
                获取令牌
              </a>
            )
          }
        />
      )}
      {/* In a browser a site with no token keeps no login the app could clear. */}
      {(shell || token) && (
        <Row label="登录" note={shell ? '清除访问令牌，以及网站窗口的登录状态与缓存。' : '清除保存的访问令牌。'}>
          {clearing ? (
            <span className="links">
              <button className="link bad" onClick={() => void act.sites.clearLogin(site).then(() => setClearing(false))}>
                确认清除
              </button>
              <button className="link quiet-link" onClick={() => setClearing(false)}>
                取消
              </button>
            </span>
          ) : (
            // The window's login is the shell's, which does not say whether it holds one: only a token is known unsaved.
            <button className="link quiet-link" disabled={!shell && !token?.saved} onClick={() => setClearing(true)}>
              清除登录
            </button>
          )}
        </Row>
      )}
    </Group>
  )
}

export function SitesSection({ store }: { store: Store }) {
  return (
    <>
      <OfferedModels store={store} />
      <Sites store={store} />
    </>
  )
}

function Sites({ store }: { store: Store }) {
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const page = useStore(store, (s) => s.place.page)
  const onServer = useStore(store, (s) => s.server !== undefined)
  // A member's download on a server waits for its owner, unless the owner lets anyone download at once.
  const asks = useStore(store, (s) => !holds(s, 'admin') && s.serverState !== undefined && s.serverState.view?.anyone !== true)
  const askedOf = useAsked(store)
  const { rules: sites, problem } = useSiteRules(store)
  if (problem)
    return (
      <Group>
        <Row label="无法读取网站列表" note={problem.message} detail={problem.detail && <Said text={problem.detail} />} />
      </Group>
    )
  if (!sites) return null
  const tokenOf = ({ token }: SiteShellRule) =>
    token && plugins.find((p) => p.id === token.plugin)?.credentials.find((c) => c.key === token.credential)
  if (sites.length === 0)
    return (
      <Empty title="还没有模型网站" text="模型网站由插件提供，安装后可在这里打开。">
        <button className="pill primary" onClick={() => jump(store, placeAt('plugins'))}>
          安装插件
        </button>
      </Empty>
    )
  return (
    <>
      <SiteFinder sites={sites} page={page} asks={asks} askedOf={askedOf} />
      <Group title="浏览器扩展">
        {/* On a server everyone pairs their own, with their account there, as the gateway keeps the extension's device. */}
        {onServer ? <ServerExtensionPairing store={store} /> : <ExtensionPairing security={shell?.security} />}
      </Group>
      {sites.map((site) => (
        <SiteLogin key={site.id} site={site} token={tokenOf(site)} />
      ))}
    </>
  )
}
