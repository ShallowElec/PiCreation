/**
 * How 获取模型, the 模型库's tab for getting models, finds a model: the sites of the plugins turned on, which the desktop app
 * opens in their own windows, where a model page offers its files, and a browser in new tabs, where the browser
 * extension sends a model to the app; and a model page's address, pasted, listing the files the page offers, the one
 * clicked queued into the library. The address is the way in where there is no site window, as in a browser. The
 * browser extension pairs with this kernel in the same tab, or on a server with the person's account there.
 */
import type { Principal } from '@picreation/kernel/shared/auth'
import type { DeviceInfo } from '@picreation/kernel/shared/gateway'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { SiteOffer, SiteShellRule } from '@picreation/kernel/shared/sites'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { LocalPort, Shell } from '../../../shared/shell'
import * as act from '../../actions'
import type { Choice, Found } from '../../actions/sites'
import { api } from '../../bridge'
import { gateway, onGateway, onGatewayOpen } from '../../gateway'
import { ArrowForward, Check, Copy, Download, Folder, IconButton, PluginImage } from '../../icons'
import { Chip, Status, Unavailable } from '../../ui/labels'
import { Said } from '../../said'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { PortTaken, useLocalPort } from './LocalConnection'
import { Join } from './Devices'
import { bytes, Group, timeLeft } from './primitives'
import { PairCode, usePairingCode } from './Remote'

/**
 * The sites to open, and the field a model page's address is pasted into with the files the page offers; opened at
 * `page`, as a missing model's source leads here, the field holds it and its files are read at once. With `asks`, a
 * file picked is asked for, as a member of a server asks its owner, and `askedOf` says how their request of it stands
 * (`OfferFiles`).
 */
export function SiteFinder({
  sites,
  page,
  asks = false,
  askedOf,
}: {
  sites: readonly SiteShellRule[]
  page?: string | undefined
  asks?: boolean
  askedOf?: (offered: string | undefined) => Asked
}) {
  const [found, setFound] = useState<Found | 'looking' | null>(null)
  const [refused, setRefused] = useState<Worded>()
  // An answer for an address pasted before the last one would show files of a page the field no longer names.
  const asked = useRef('')
  const field = useRef<HTMLInputElement>(null)
  const look = useCallback((text: string) => {
    const url = text.trim()
    if (!url) return
    asked.current = url
    setFound('looking')
    setRefused(undefined)
    void act.sites.look(url).then((answer) => asked.current === url && setFound(answer))
  }, [])
  useEffect(() => {
    if (page !== undefined) look(page)
  }, [page, look])
  return (
    <Group title="模型网站">
      <div className="site-finder">
        <SiteIcons sites={sites} />
        <span className="site-address-row">
          <input
            key={page}
            ref={field}
            defaultValue={page}
            className="site-address"
            spellCheck={false}
            placeholder="粘贴模型页面地址"
            aria-label="粘贴模型页面地址"
            onPaste={(e) => look(e.clipboardData.getData('text'))}
            onKeyDown={(e) => e.key === 'Enter' && look(e.currentTarget.value)}
          />
          {/* Typed rather than pasted, an address is read on Enter, which nothing on the field says. */}
          <IconButton label="读取模型页" small onClick={() => look(field.current?.value ?? '')}>
            <ArrowForward />
          </IconButton>
        </span>
        {found === 'looking' && <p className="quiet">正在读取模型信息…</p>}
        {found && found !== 'looking' && 'problem' in found && (
          <>
            <p className="bad">{found.problem.message}</p>
            <Said text={found.problem.detail} />
          </>
        )}
        {found && found !== 'looking' && 'offer' in found && (
          <OfferFiles
            offer={found.offer}
            asks={asks}
            {...(askedOf && { askedOf })}
            onPick={(choice) => void act.sites.download(found.offer, choice).then(setRefused)}
          />
        )}
        {refused && <p className="bad">{refused.message}</p>}
        <Said text={refused?.detail} />
      </div>
    </Group>
  )
}

/**
 * One chip per site, its icon and its name: a site's window in the desktop app, a new tab in a browser, where one line
 * below says the extension sends a model from there.
 */
export function SiteIcons({ sites }: { sites: readonly SiteShellRule[] }) {
  if (sites.length === 0) return <p className="quiet">启用提供模型网站的插件后，网站会列在这里</p>
  return (
    <>
      <div className="sites">
        {sites.map((site) => (
          <OpenSite key={site.id} site={site} className="site-link">
            <SiteGlyph site={site} />
            {site.name}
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
 * given, each with a button that copies it, and the extensions paired, each to 断开 after asking. Only the shell makes
 * a code, after asking natively; in a browser the button stays where it would be, unavailable.
 */
export function ExtensionPairing({ security }: { security: Shell['security'] | undefined }) {
  const [devices, setDevices] = useState<Principal[]>([])
  const [local] = useLocalPort()
  const refresh = useCallback(() => void api.devices().then(setDevices, act.failed), [])
  useEffect(refresh, [refresh])
  const { code, clock, joined, start } = usePairingCode(devices, refresh)
  const paired = devices.filter((d) => d.scopes.includes('sites'))
  // The extension's token works until it is disconnected here: it can only send a site's model to the library. A new
  // code takes the place of the one shown, which then lets no one in, so it takes one click.
  const pair = security && (() => void start(() => security.pair({ scopes: ['sites'], ttlDays: null })).catch(act.failed))
  return (
    <div className="extension">
      <p className="quiet">在扩展中填入 PiCreation 地址和配对码</p>
      <KernelAddress local={local} />
      {!pair ? (
        <Unavailable look="link" why="在桌面应用里配对">
          生成配对码
        </Unavailable>
      ) : !code ? (
        <button className="link" onClick={pair}>
          生成配对码
        </button>
      ) : joined ? (
        <p className="paired">
          <span>{`${joined.name} 已连接`}</span>
          <button className="link" onClick={pair}>
            再连接一个
          </button>
        </p>
      ) : (
        <>
          {clock && (
            <span className="extension-line">
              <PairCode code={code} />
              <CopyButton label="复制配对码" text={code} />
            </span>
          )}
          <p className="quiet">{clock ? `仅限一次，${clock}后失效` : '已过期'}</p>
          <button className="link" onClick={pair}>
            重新生成
          </button>
        </>
      )}
      <Paired list={paired} revoke={(id) => api.revokeDevice(id).then(refresh)} />
    </div>
  )
}

/**
 * 连接浏览器扩展 on a server: its address, and a pairing code of the person's own, as for a new device of theirs
 * (`devices.pairStart`), which the extension types and a page of theirs then lets in, here beside the code while it
 * waits; and their extensions paired, each to 断开 after asking. Each person pairs their own, whose downloads are
 * theirs, a member's waiting for the owner's approval; stopping or deleting the person signs it out with their devices.
 */
export function ServerExtensionPairing({ store }: { store: Store }) {
  const [devices, setDevices] = useState<DeviceInfo[]>([])
  const [code, setCode] = useState<{ code: string; expiresAt: number; before: ReadonlySet<string> } | null>(null)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const read = () => void gateway['devices.list']().then(setDevices, act.failed)
    // A change told while the stream was down is lost, so the list is read again when it is back.
    const stops = [onGateway('devices', setDevices), onGatewayOpen(read)]
    read()
    return () => stops.forEach((stop) => stop())
  }, [])
  const paired = devices.filter((d) => d.kind === 'extension')
  // By the extensions there before the code, as the server's clock, which dates a device, need not be the page's.
  const joined = code ? paired.find((d) => !code.before.has(d.id)) : undefined
  const left = code ? Math.max(0, code.expiresAt - now) : 0
  const waiting = left > 0 && !joined
  useEffect(() => {
    if (!waiting) return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [waiting])
  const pair = () => {
    const before = new Set(paired.map((d) => d.id))
    void gateway['devices.pairStart']().then((made) => {
      setNow(Date.now())
      setCode({ ...made, before })
    }, act.failed)
  }
  return (
    <div className="extension">
      <p className="quiet">在扩展中填入 PiCreation 地址和配对码</p>
      <KernelAddress local={null} />
      {!code ? (
        <button className="link" onClick={pair}>
          生成配对码
        </button>
      ) : joined ? (
        <p className="paired">
          <span>{`${joined.name} 已连接`}</span>
          <button className="link" onClick={pair}>
            再连接一个
          </button>
        </p>
      ) : (
        <>
          {waiting && (
            <span className="extension-line">
              <PairCode code={code.code} />
              <CopyButton label="复制配对码" text={code.code} />
            </span>
          )}
          <p className="quiet">{waiting ? `仅限一次，${timeLeft(Math.ceil(left / 1000))}后失效` : '已过期'}</p>
          <button className="link" onClick={pair}>
            重新生成
          </button>
          {waiting && <Join store={store} />}
        </>
      )}
      <Paired list={paired} revoke={(id) => gateway['devices.remove'](id)} />
    </div>
  )
}

/** The extensions paired, each to 断开 after asking, which `revoke` does. */
function Paired({ list, revoke }: { list: readonly { id: string; name: string }[]; revoke(id: string): Promise<unknown> }) {
  const [revoking, setRevoking] = useState<string | null>(null)
  return list.map((d) => (
    <p key={d.id} className="paired">
      <span>{d.name}</span>
      {revoking === d.id ? (
        <span className="links">
          <button className="link bad" onClick={() => void revoke(d.id).then(() => setRevoking(null), act.failed)}>
            确认断开
          </button>
          <button className="link quiet-link" onClick={() => setRevoking(null)}>
            取消
          </button>
        </span>
      ) : (
        <button className="link" onClick={() => setRevoking(d.id)}>
          断开
        </button>
      )}
    </p>
  ))
}

/** An icon button that copies `text`, saying so in a toast. */
function CopyButton({ label, text }: { label: string; text: string }) {
  return (
    <IconButton label={label} small onClick={() => void navigator.clipboard.writeText(text).then(() => toast(`已${label}`), act.failed)}>
      <Copy />
    </IconButton>
  )
}

/**
 * The address the extension keeps with its token: with the shell, the kernel's fixed loopback port, which lasts across
 * launches unless it was taken at this one; in a browser, the address the page was given.
 */
export function KernelAddress({ local }: { local: LocalPort | null }) {
  const address = local ? `http://127.0.0.1:${local.listening}` : location.origin
  const line = (
    <span className="extension-line">
      <span className="path">{address}</span>
      <CopyButton label="复制地址" text={address} />
    </span>
  )
  if (!local) return line
  return (
    <>
      {line}
      {local.listening !== local.asked && (
        <>
          <PortTaken local={local} />
          <p className="quiet">{`应用下次打开时会回到 ${local.asked}，扩展需要再配对一次`}</p>
        </>
      )}
    </>
  )
}

/** A site's icon, or the first letter of its name for a site whose rule names none. */
const SiteGlyph = ({ site }: { site: SiteShellRule }) =>
  site.icon ? (
    <PluginImage src={site.icon} />
  ) : (
    <span className="site-glyph" aria-hidden="true">
      {[...site.name][0]?.toUpperCase()}
    </span>
  )

/** What picking a file of an offer does when it is asked for, as its tip says. */
export const ASKED = '请求下载：服务器所有者批准后开始下载'

/** How a person's newest request stands: waiting for the owner, or declined, which may be asked again. */
export type Asked = 'waiting' | 'declined' | undefined

/**
 * How the person's newest request of what `offered` names stands, from their server's requests as they change
 * (`ServerRequest.offered`); undefined for none, and anywhere but a server.
 */
export function useAsked(store: Store): (offered: string | undefined) => Asked {
  const account = useStore(store, (s) => s.principal.account)
  const requests = useStore(store, (s) => s.serverState?.view?.requests)
  return (offered) => {
    if (offered === undefined) return undefined
    const mine = (requests ?? []).filter((r) => r.account.id === account && r.offered === offered).sort((a, b) => b.at - a.at)[0]
    return mine && (mine.declinedAt === undefined ? 'waiting' : 'declined')
  }
}

/**
 * The files of an offer to pick one from: its groups first, each a whole folder or set of parts downloaded as one
 * model, then its files. With `asks`, picking one asks for its download, which each file says, and a group, which a
 * server takes no request for, cannot be picked. A file the person asked for reads 等待批准, with nothing to do until
 * the owner decides, or 已拒绝, which may be asked again: by `askedOf` as their requests change, else as the offer said.
 */
export function OfferFiles({
  offer,
  onPick,
  asks = false,
  askedOf,
}: {
  offer: SiteOffer
  onPick: (choice: Choice) => void
  asks?: boolean
  askedOf?: (offered: string | undefined) => Asked
}) {
  return (
    <div className="offer">
      <p className="offer-name">{offer.card.name}</p>
      {!asks &&
        offer.groups.map((group) => (
          <button key={group.id} className="item group" onClick={() => onPick({ group: group.id })}>
            <span className="offer-file">{group.name}</span>
            <span className="offer-facts">
              <Chip icon={<Folder />}>整个文件夹</Chip>
              <Chip>{group.files.length} 个文件</Chip>
              {group.size !== undefined && <kbd>{bytes(group.size)}</kbd>}
            </span>
          </button>
        ))}
      {offer.files.map((file) => {
        const state = file.have ? undefined : askedOf ? askedOf(file.request) : file.asked
        return (
          <button
            key={file.id}
            className="item"
            disabled={state === 'waiting'}
            {...(asks && !file.have && state !== 'waiting' ? { 'data-tip': ASKED, 'aria-description': ASKED } : {})}
            onClick={() => onPick({ file: file.id })}
          >
            <span className="offer-file">{file.name}</span>
            <span className="offer-facts">
              {state === 'waiting' && <Status tone="warn">等待批准</Status>}
              {state === 'declined' && <Status tone="danger">已拒绝</Status>}
              {asks && !file.have && state !== 'waiting' && <Chip icon={<Download />}>请求下载</Chip>}
              {file.have && (
                <Chip tone="ok" icon={<Check />}>
                  已入库
                </Chip>
              )}
              {file.size !== undefined && <kbd>{bytes(file.size)}</kbd>}
            </span>
          </button>
        )
      })}
      {offer.groups.length === 0 && offer.files.length === 0 && <p className="quiet">这个模型页没有可下载的文件</p>}
    </div>
  )
}
