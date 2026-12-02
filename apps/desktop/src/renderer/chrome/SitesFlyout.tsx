/**
 * The ✦ row's 模型网站 panel. It shows the sites of the plugins turned on: the desktop app opens one in its own window,
 * where a model page offers its files; a browser opens it in a new tab, where the browser extension sends a model to
 * the app. Below them, a model page's address pasted into the field lists the files the page offers, and the one
 * clicked is queued into the library. This is the way in where there is no site window, as in a browser. The icon by
 * the title pairs the browser extension with this kernel.
 */
import type { RemoteState } from '@picreation/kernel/shared/admin'
import type { Principal } from '@picreation/kernel/shared/auth'
import type { SiteOffer, SiteShellRule } from '@picreation/kernel/shared/sites'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Shell } from '../../shared/shell'
import * as act from '../actions'
import type { Choice, Found } from '../actions/sites'
import { api } from '../bridge'
import { IconButton, Plugin } from '../icons'
import { useSiteRules } from '../registry'
import { shell } from '../shell'
import type { Store } from '../store'
import { bytes } from './settings/primitives'
import { PairCode, usePairingCode } from './settings/Remote'

export function SitesFlyout({ store }: { store: Store }) {
  const { rules, problem } = useSiteRules(store)
  const [found, setFound] = useState<Found | 'looking' | null>(null)
  const [refused, setRefused] = useState<string>()
  const [pairing, setPairing] = useState(false)
  // An answer for an address pasted before the last one would show files of a page the field no longer names.
  const asked = useRef('')
  const look = (text: string) => {
    const url = text.trim()
    if (!url) return
    asked.current = url
    setFound('looking')
    setRefused(undefined)
    void act.sites.look(url).then((answer) => asked.current === url && setFound(answer))
  }
  return (
    <>
      <div className="sites-head">
        <h3>模型网站</h3>
        <IconButton label="连接浏览器扩展" small onClick={() => setPairing(!pairing)}>
          <Plugin />
        </IconButton>
      </div>
      {pairing && <ExtensionPairing security={shell?.security} />}
      {problem && <p className="bad">{problem}</p>}
      {rules && <SiteIcons sites={rules} />}
      <input
        className="site-address"
        // Opening the panel is the step before pasting, so the paste goes straight in.
        autoFocus
        spellCheck={false}
        placeholder="粘贴模型页面地址"
        aria-label="粘贴模型页面地址"
        onPaste={(e) => look(e.clipboardData.getData('text'))}
        onKeyDown={(e) => e.key === 'Enter' && look(e.currentTarget.value)}
      />
      {found === 'looking' && <p className="quiet">正在读取模型信息…</p>}
      {found && found !== 'looking' && 'problem' in found && <p className="bad">{found.problem}</p>}
      {found && found !== 'looking' && 'offer' in found && (
        <OfferFiles offer={found.offer} onPick={(choice) => void act.sites.download(found.offer, choice).then(setRefused)} />
      )}
      {refused && <p className="bad">{refused}</p>}
    </>
  )
}

/**
 * One icon per site, named in its tooltip: a site's window in the desktop app, a new tab in a browser, where one line
 * below says the extension sends a model from there.
 */
export function SiteIcons({ sites }: { sites: readonly SiteShellRule[] }) {
  if (sites.length === 0) return <p className="quiet">启用提供模型网站的插件后，网站会列在这里</p>
  return (
    <>
      <div className="sites">
        {sites.map((site) => (
          <OpenSite key={site.id} site={site} className="icon-button" label={site.name}>
            <Glyph site={site} />
          </OpenSite>
        ))}
      </div>
      {!shell && <p className="quiet">在浏览器中打开网站，用扩展把模型发送到 PiCreation</p>}
    </>
  )
}

/**
 * What opens `site`: in the desktop app a button for its window, where a model page offers its files; in a browser a
 * link to its home in a new tab, where the extension sends a model to the app.
 */
export function OpenSite({
  site,
  className,
  label,
  children,
}: {
  site: SiteShellRule
  className: string
  label?: string
  children: ReactNode
}) {
  const named = label === undefined ? {} : { 'aria-label': label, 'data-tip': label }
  return shell ? (
    <button className={className} {...named} onClick={() => act.sites.open(site)}>
      {children}
    </button>
  ) : (
    <a className={className} href={site.home} target="_blank" rel="noreferrer" {...named}>
      {children}
    </a>
  )
}

/**
 * 连接浏览器扩展: the kernel's address for the extension and a pairing code of scope `sites` for the extension to be
 * given, and the extensions paired, each to 断开. Only the shell makes a code, after asking natively; a browser has no
 * button for it and shows the command that makes one on the kernel's machine.
 */
export function ExtensionPairing({ security }: { security: Shell['security'] | undefined }) {
  const [devices, setDevices] = useState<Principal[]>([])
  const [remote, setRemote] = useState<RemoteState | null>(null)
  const refresh = useCallback(() => void api.devices().then(setDevices, act.failed), [])
  useEffect(refresh, [refresh])
  useEffect(() => void security?.remote().then(setRemote, act.failed), [security])
  const { code, clock, joined, start, clear } = usePairingCode(devices, refresh)
  const paired = devices.filter((d) => d.scopes.includes('sites'))
  return (
    <div className="extension">
      <p className="quiet">在扩展中填入内核地址和配对码</p>
      <KernelAddress shell={!!security} remote={remote} />
      {!security ? (
        <p className="quiet">
          在运行内核的电脑上运行 <code>picreation-kernel pair --data &lt;数据文件夹&gt; --scopes sites --expires never</code> 生成配对码
        </p>
      ) : !code ? (
        // The extension's token works until it is disconnected here: it can only send a site's model to the library.
        <button className="link" onClick={() => void start(() => security.pair({ scopes: ['sites'], ttlDays: null })).catch(act.failed)}>
          生成配对码
        </button>
      ) : joined ? (
        <p>{`${joined.name} 已连接`}</p>
      ) : (
        <>
          {clock && <PairCode code={code} />}
          <p className="quiet">{clock ? `五分钟内有效，只能使用一次，${clock} 后失效` : '已过期'}</p>
          <button className="link" onClick={clear}>
            重新生成
          </button>
        </>
      )}
      {paired.map((d) => (
        <p key={d.id} className="paired">
          <span>{d.name}</span>
          <button className="link" onClick={() => void api.revokeDevice(d.id).then(refresh, act.failed)}>
            断开
          </button>
        </p>
      ))}
    </div>
  )
}

/**
 * The address the extension keeps with its token. The app's kernel listens on a port picked at each launch, so the page's
 * own address stops working at the next one; the network listener's port is the one fixed, and it is reached on
 * loopback when it listens on every address. A browser's page already uses the address it was given.
 */
export function KernelAddress({ shell, remote }: { shell: boolean; remote: RemoteState | null }) {
  if (!shell || !remote) return <p className="path">{location.origin}</p>
  if (!remote.enabled)
    return (
      <>
        <p className="path">{location.origin}</p>
        <p className="quiet">这个地址在应用每次启动后都会改变。开启「远程访问」后，改用它的固定端口</p>
      </>
    )
  const host = remote.host === '0.0.0.0' || remote.host === '::' ? '127.0.0.1' : remote.host
  const name = host.includes(':') ? `[${host}]` : host
  return <p className="path">{`${remote.tls ? 'https' : 'http'}://${name}:${remote.port}`}</p>
}

/** A site rule carries no icon, so a site shows as the first letter of its name. */
const Glyph = ({ site }: { site: SiteShellRule }) => (
  <span className="site-glyph" aria-hidden="true">
    {[...site.name][0]?.toUpperCase()}
  </span>
)

/**
 * The files of an offer to pick one from: its groups first, each a whole folder or set of parts downloaded as one
 * model, then its files.
 */
export function OfferFiles({ offer, onPick }: { offer: SiteOffer; onPick: (choice: Choice) => void }) {
  return (
    <div className="offer">
      <p className="offer-name">{offer.card.name}</p>
      {offer.groups.map((group) => (
        <button key={group.id} className="item" onClick={() => onPick({ group: group.id })}>
          <span>{`整个文件夹 · ${group.name}`}</span>
          <kbd>{[`${group.files.length} 个文件`, bytes(group.size)].filter(Boolean).join(' · ')}</kbd>
        </button>
      ))}
      {offer.files.map((file) => (
        <button key={file.id} className="item" onClick={() => onPick({ file: file.id })}>
          <span>{file.name}</span>
          <kbd>{[bytes(file.size), file.have ? '已在模型库中' : ''].filter(Boolean).join(' · ')}</kbd>
        </button>
      ))}
      {offer.groups.length === 0 && offer.files.length === 0 && <p className="quiet">这个模型页没有可下载的文件</p>}
    </div>
  )
}
