/**
 * The first run's three ways to start, each a card under its star: a platform with a key pasted, a plan that
 * downloads an engine and a model fitted to this GPU, and what other tools left on this machine, shared in place.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { BackendInfo, BackendSummary, CredentialInfo, PluginInfo } from '@picreation/kernel/shared/api'
import type { FirstRunInfo, StarterPlan } from '@picreation/kernel/shared/firstRun'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { api } from '../bridge'
import { GetKey, PLATFORM_LOOK, platformState } from '../chrome/settings/Engine'
import { bytes, timeLeft } from '../chrome/settings/primitives'
import { pasteText } from '../labels'
import { placeAt } from '../places/places'
import { useStore, type Store } from '../store'
import { Chip, CountBadge, Stat, Status } from '../ui/labels'
import { Meter } from '../ui/meters'
import { licenceLink } from './licence'
import { runnableBy } from './stage'

/** The first run's facts about this machine: undefined while they are being looked up, or why they could not be. */
export type Lookup = FirstRunInfo | Error | undefined

/** How many platforms show before 「更多平台」. */
const FIRST_PLATFORMS = 3

/** A way's card: its star, lit once the way can make a picture, its name and its one line, then what it offers. */
function Path({ name, tag, lit, line, children }: { name: string; tag?: string; lit: boolean; line: string; children: ReactNode }) {
  return (
    <section className={`first-run-path${lit ? ' lit' : ''}`} aria-label={name}>
      <svg className="first-run-star" width={44} height={44} viewBox="-22 -22 44 44" aria-hidden="true">
        <circle className="halo" r={20} />
        <path transform="scale(1.4)" d="M0 -9 C1 -2 2 -1 9 0 C2 1 1 2 0 9 C-1 2 -2 1 -9 0 C-2 -1 -1 -2 0 -9 Z" />
      </svg>
      <h3>
        {name}
        {tag && <span className="first-run-tag">{tag}</span>}
      </h3>
      <p className="first-run-line">{line}</p>
      {children}
    </section>
  )
}

/** The platform backends that make pictures; one whose models are not listed yet may, and is kept. */
function imagePlatforms(info: BackendInfo): BackendInfo['backends'] {
  return info.backends.filter((b) => {
    if (!b.cloud) return false
    const own = info.models.filter((m) => m.backend === b.id)
    return own.length === 0 || own.some((m) => m.capabilities.includes('text-to-image'))
  })
}

/** A field for a platform's key: pasting one saves it, as does Enter, and `saved` then asks the platform about it. */
function KeyField({ platform, credential, saved }: { platform: string; credential: CredentialInfo; saved(): Promise<unknown> }) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const save = (value: string) => {
    if (!value.trim() || saving) return
    setSaving(true)
    void api
      .saveCredential(credential.plugin, credential.key, value.trim())
      .then(() => {
        setDraft('')
        return saved()
      })
      .catch(act.failed)
      .finally(() => setSaving(false))
  }
  return (
    <span className="first-run-key">
      <input
        type={credential.type === 'secret' ? 'password' : 'text'}
        value={draft}
        aria-label={`${platform}的${credential.title}`}
        placeholder={pasteText(credential.title)}
        title={credential.description}
        autoComplete="off"
        spellCheck={false}
        disabled={saving}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData('text')
          if (!pasted.trim()) return
          e.preventDefault()
          setDraft(pasted)
          save(pasted)
        }}
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && save(draft)}
      />
      {draft.trim() && !saving && (
        <button className="link" onClick={() => save(draft)}>
          保存
        </button>
      )}
    </span>
  )
}

/**
 * A platform: its key field while it has none or the platform refused it, and what the platform said of the key, as
 * the 引擎与平台 place says it. A key the platform could not be asked about counts, as nothing says it is wrong.
 */
function PlatformRow({ b, plugin }: { b: BackendSummary; plugin?: PluginInfo }) {
  const [checking, setChecking] = useState(false)
  const state = platformState(b)
  const look = checking ? { tone: 'info' as const, label: '正在检查' } : PLATFORM_LOOK[state]
  // The key asked for is the one the kernel names as missing; a platform may also take optional fields.
  const credential = plugin?.credentials.find((c) => c.title === b.missing) ?? plugin?.credentials.find((c) => c.type === 'secret')
  const check = () => {
    setChecking(true)
    return api.checkKey(b.id).finally(() => setChecking(false))
  }
  const asking = state === 'none' || state === 'invalid'
  const reason = b.key && 'reason' in b.key ? b.key.reason : undefined
  return (
    <li className="first-run-platform">
      <span className="first-run-row">
        <span className="first-run-name">{b.name}</span>
        {asking && credential && <KeyField platform={b.name} credential={credential} saved={check} />}
        {asking && credential?.getKeyUrl && <GetKey href={credential.getKeyUrl} />}
        {(state !== 'none' || checking) && <Status tone={look.tone}>{look.label}</Status>}
        {!asking && !checking && !b.ready && <Status tone="warn">暂时不可用</Status>}
        {b.key?.state === 'valid' && (
          <Stat label="余额" mono>
            {money(b.key.balance)}
          </Stat>
        )}
      </span>
      {reason && <p className={b.key?.state === 'invalid' ? 'first-run-note error' : 'first-run-note'}>{reason}</p>}
    </li>
  )
}

export function CloudPath({ store }: { store: Store }) {
  const info = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const [more, setMore] = useState(false)
  const platforms = imagePlatforms(info)
  const shown = more ? platforms : platforms.slice(0, FIRST_PLATFORMS)
  return (
    <Path name="用云端" lit={runnableBy(info, 'cloud').length > 0} line="贴一个 API 密钥，马上就能出图。按次付费，不占本机显卡。">
      {platforms.length === 0 ? (
        <p className="first-run-note">
          还没有可以出图的云端平台。
          <button className="link" onClick={() => store.set({ place: placeAt('plugins') })}>
            安装平台插件
          </button>
        </p>
      ) : (
        <ul className="first-run-rows">
          {shown.map((b) => (
            <PlatformRow key={b.id} b={b} plugin={plugins.find((p) => p.id === b.plugin)} />
          ))}
        </ul>
      )}
      {!more && platforms.length > FIRST_PLATFORMS && (
        <button className="link first-run-more" onClick={() => setMore(true)}>
          更多平台 <CountBadge count={platforms.length - FIRST_PLATFORMS} />
        </button>
      )}
    </Path>
  )
}

/**
 * What a plan's model site said of its files: undefined while it is being asked, the bytes (absent while the site does
 * not give every file's) or why the files could not be read, which keeps the plan from starting.
 */
type Size = { bytes?: number } | Error | undefined

/**
 * Asks the model sites for the size of each of `plans`, each filled in when its site answers, so that a slow or
 * unreachable site holds up only its own plan's figures.
 */
function useSizes(plans: readonly StarterPlan[] | undefined): ReadonlyMap<string, Size> {
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(new Map())
  useEffect(() => {
    if (!plans) return
    let live = true
    const set = (id: string, size: Size) => live && setSizes((s) => new Map(s).set(id, size))
    for (const plan of plans)
      api.starterSize(plan.id).then(
        (size) => set(plan.id, size),
        (error: unknown) => set(plan.id, error instanceof Error ? error : new Error(String(error))),
      )
    return () => {
      live = false
    }
  }, [plans])
  return sizes
}

interface Part {
  key: string
  name: string
  note: string
  /** Undefined while the site is being asked; null when the size is not known. */
  bytes: number | null | undefined
}

/** The plan as the page shows it: what is left to download of it, the engine left out once its environment is built. */
function partsOf(plan: StarterPlan, size: Size, engineReady: boolean): Part[] {
  const model = size === undefined ? undefined : size instanceof Error ? null : (size.bytes ?? null)
  return [
    ...(engineReady ? [] : [{ key: 'engine', name: plan.engine.name, note: '引擎', bytes: plan.engine.bytes ?? null }]),
    { key: 'model', name: plan.model.name, note: '含全部配件', bytes: model },
  ]
}

/** The bytes of every part, undefined while one is being asked, or null while the size of one is not known. */
function totalOf(parts: Part[]): number | null | undefined {
  if (parts.some((p) => p.bytes === undefined)) return undefined
  if (parts.some((p) => p.bytes === null)) return null
  return parts.reduce((sum, p) => sum + (p.bytes ?? 0), 0)
}

const sizeText = (size: number | null | undefined) => (size === undefined ? '正在读取' : size === null ? '大小未知' : bytes(size))

/**
 * Why `size` bytes do not fit on the models' disk with `free` bytes left; undefined while they fit, or while the size or
 * the space is not known, as nothing then says they do not.
 */
const noRoom = (size: number | null | undefined, free: number | undefined): string | undefined =>
  typeof size === 'number' && free !== undefined && size > free ? `需要 ${bytes(size)}，磁盘只剩 ${bytes(free)}` : undefined

const GiB = 2 ** 30

/** `recheck` reads the free space again, so a plan that did not fit can start once space is made. */
export function LocalPath({ store, lookup, recheck }: { store: Store; lookup: Lookup; recheck(): void }) {
  const info = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const net = useStore(store, (s) => s.downloads)
  const [chosen, setChosen] = useState<string | null>(null)
  const [others, setOthers] = useState(false)
  const [starting, setStarting] = useState(false)
  const ready = runnableBy(info, 'local').length
  const known = lookup instanceof Error ? undefined : lookup
  const gpu = known?.gpu
  const sizes = useSizes(known?.plans)
  const plans = known?.plans ?? []
  const envOf = (p: StarterPlan) => envs.find((e) => e.plugin === p.engine.plugin && e.id === p.engine.env)
  // An alternative leaves out an engine already built, as the plan shown does, so one that fits is never greyed out.
  const totalFor = (p: StarterPlan) => totalOf(partsOf(p, sizes.get(p.id), envOf(p)?.state === 'ready'))
  const free = known?.disk.freeBytes
  // Until the user picks one, the first plan that fits: the recommended one may not, where another does.
  const plan = plans.find((p) => p.id === chosen) ?? plans.find((p) => noRoom(totalFor(p), free) === undefined) ?? plans[0]
  const size = plan && sizes.get(plan.id)
  const env = plan && envOf(plan)
  const downloading = net.downloads.some((d) => d.state === 'running' || d.state === 'queued') || env?.state === 'installing'
  const parts = plan ? partsOf(plan, size, env?.state === 'ready') : []
  const total = totalOf(parts)
  const full = noRoom(total, free)
  // The model's files come from the upstream that owns its page, through the source the download service picks now.
  const upstream = plan?.upstream === undefined ? undefined : net.upstreams.find((u) => u.id === plan.upstream)
  const source = upstream?.sources.find((s) => s.id === upstream.current)
  const start = (id: string) => {
    setStarting(true)
    void api
      .startStarter(id)
      .catch(act.failed)
      .finally(() => setStarting(false))
  }

  let body: ReactNode
  if (ready > 0) body = <Status tone="ok">{ready} 个模型可用</Status>
  else if (lookup === undefined) body = <p className="first-run-note">正在查看这台电脑…</p>
  else if (lookup instanceof Error) body = <p className="first-run-note error">{lookup.message}</p>
  else if (!plan)
    body = (
      <p className="first-run-note">
        {gpu ? '这台电脑的显存或内存不够运行推荐的方案，可以用云端。' : '没有找到 NVIDIA 显卡，可以用云端。'}
      </p>
    )
  else
    body = (
      <>
        <ul className="first-run-parts">
          {parts.map((p) => (
            <li key={p.key}>
              <span className="first-run-name">{p.name}</span>
              <Chip>{p.note}</Chip>
              <span className="ui-mono">{sizeText(p.bytes)}</span>
            </li>
          ))}
        </ul>
        <span className="first-run-chips">
          <Chip tone={plan.licence.commercial ? 'neutral' : 'warn'}>{plan.licence.commercial ? '可以商用' : '仅限非商业用途'}</Chip>
          <a className="link quiet-link" href={licenceLink(plan)} target="_blank" rel="noreferrer">
            <Chip>{plan.licence.name}</Chip>
          </a>
        </span>
        <div className="first-run-stats">
          {typeof total === 'number' && (
            <Stat label="共" mono>
              {bytes(total)}
            </Stat>
          )}
          {typeof total === 'number' && source?.bytesPerSecond ? (
            <Stat label="约" mono>
              {timeLeft(total / source.bytesPerSecond)}
            </Stat>
          ) : null}
          {source && (
            <Stat label="来源">
              <Chip tone="ok">{source.name}</Chip>
            </Stat>
          )}
        </div>
        {full && (
          <span className="first-run-actions">
            <Status tone="warn">{full}</Status>
            <button className="link" onClick={recheck}>
              重新检查
            </button>
          </span>
        )}
        {plan.signIn && <Status tone="warn">需要先在 {upstream?.name ?? '模型网站'} 登录，并同意这个模型的协议</Status>}
        {size instanceof Error && <p className="first-run-note error">{size.message}</p>}
        {env?.state === 'failed' && (
          <span className="first-run-actions">
            <Status tone="danger">引擎没有装好</Status>
            <button className="link" onClick={() => store.set({ place: placeAt('engine', plan.engine.plugin) })}>
              查看原因
            </button>
          </span>
        )}
        {downloading ? (
          <span className="first-run-actions">
            <Status tone="info">下载中</Status>
            <button className="link" onClick={() => store.set({ place: placeAt('downloads') })}>
              查看下载
            </button>
          </span>
        ) : (
          <button
            className="pill primary first-run-go"
            disabled={starting || size instanceof Error || full !== undefined}
            onClick={() => start(plan.id)}
          >
            开始下载
          </button>
        )}
        {plans.length > 1 && (
          <button className="link" aria-expanded={others} onClick={() => setOthers(!others)}>
            换一个方案
          </button>
        )}
        {others && (
          <ul className="first-run-rows" role="radiogroup" aria-label="方案">
            {plans.map((p) => {
              const need = totalFor(p)
              const reason = noRoom(need, free)
              return (
                <li key={p.id}>
                  <button
                    className="first-run-row first-run-plan"
                    role="radio"
                    aria-checked={p.id === plan.id}
                    disabled={reason !== undefined}
                    onClick={() => setChosen(p.id)}
                  >
                    <span className="first-run-name">{p.model.name}</span>
                    <Chip>{p.vramGb} GB 显存起</Chip>
                    {!p.licence.commercial && <Chip tone="warn">非商用</Chip>}
                    {reason ? <Status tone="warn">{reason}</Status> : <span className="ui-mono">{sizeText(need)}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </>
    )

  return (
    <Path name="在本机运行" tag="推荐" lit={ready > 0} line="下载引擎和一个适合这块显卡的模型，之后不用联网。">
      {gpu && (
        <span className="first-run-chips">
          <Chip>{gpu.name}</Chip>
          <Chip>{Math.round(gpu.vramBytes / GiB)} GB 显存</Chip>
        </span>
      )}
      {body}
    </Path>
  )
}

export function FoundPath({ store, lookup }: { store: Store; lookup: Lookup }) {
  const left = useStore(store, (s) => s.models.found)
  const info = useStore(store, (s) => s.backend)
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set())
  const [using, setUsing] = useState(false)
  if (!lookup || lookup instanceof Error) return null
  // A local tool's server that its backend reaches is in use already; the backend says what it offers.
  const servers = info.backends.filter((b) => !b.cloud && b.ready)
  if (lookup.found.length === 0 && servers.length === 0) return null
  // A folder shared leaves the library's list of finds, and stays here as used, so the star lights where it was chosen.
  const shared = (path: string) => !left.some((l) => l.path === path)
  const open = lookup.found.filter((f) => !shared(f.path))
  const picked = open.filter((f) => !unchecked.has(f.path)).map((f) => f.path)
  const toggle = (path: string) => {
    const next = new Set(unchecked)
    if (!next.delete(path)) next.add(path)
    setUnchecked(next)
  }
  const use = () => {
    setUsing(true)
    void act.models.import(picked).finally(() => setUsing(false))
  }
  const local = runnableBy(info, 'local').length > 0
  return (
    <Path name="用已有的" lit={local && lookup.found.some((f) => shared(f.path))} line="在这台电脑上找到了这些，原地使用，不复制文件。">
      <ul className="first-run-rows">
        {lookup.found.map((f) => (
          <li key={f.path}>
            <label className="first-run-row">
              {shared(f.path) ? (
                <Status tone="ok">已使用</Status>
              ) : (
                <input type="checkbox" aria-label={`使用 ${f.path}`} checked={!unchecked.has(f.path)} onChange={() => toggle(f.path)} />
              )}
              <span className="first-run-find">
                <span className="first-run-name">{f.tool}</span>
                <span className="ui-mono first-run-path-text">{f.path}</span>
              </span>
              {f.count > 0 ? <CountBadge count={f.count} /> : <Chip>空</Chip>}
            </label>
          </li>
        ))}
        {servers.map((b) => (
          <li key={b.id} className="first-run-row">
            <Status tone="ok">已连接</Status>
            <span className="first-run-name">{b.name}</span>
            {b.modelCount !== undefined && <CountBadge count={b.modelCount} />}
          </li>
        ))}
      </ul>
      {open.length > 0 && (
        <button className="pill first-run-go" disabled={picked.length === 0 || using} onClick={use}>
          使用选中的
        </button>
      )}
    </Path>
  )
}

/**
 * Where pictures and models go, with the space left there, asked once before anything is downloaded; `movedModels`
 * hears where new models go once the user moved them.
 */
export function Folders({ store, lookup, movedModels }: { store: Store; lookup: Lookup; movedModels(dir: string): void }) {
  const app = useStore(store, (s) => s.app)
  const disk = lookup && !(lookup instanceof Error) ? lookup.disk : undefined
  return (
    <div className="first-run-folders">
      <Stat label="图片和项目放在" mono>
        {app.projects}
      </Stat>
      <button
        className="link"
        onClick={() => void act.moveProjects().then((dir) => dir && store.set({ app: { ...app, projects: dir } }), act.failed)}
      >
        改位置
      </button>
      {disk && (
        <>
          <Stat label="模型放在" mono>
            {disk.path}
          </Stat>
          <button
            className="link"
            aria-label="改模型的位置"
            onClick={() => void act.models.downloadInto().then((dir) => dir && movedModels(dir))}
          >
            改位置
          </button>
          <span className="first-run-space">
            <Meter value={disk.totalBytes - disk.freeBytes} max={disk.totalBytes} label="剩余空间" valueText={bytes(disk.freeBytes)} />
          </span>
        </>
      )}
    </div>
  )
}
