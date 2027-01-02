/**
 * The ways to start where nothing can make a picture yet (StartWays): this computer, with the model it is offered and
 * what is left to download of it, beside the cloud, with what a picture costs there. The platforms, or the other models,
 * take their place while one is chosen.
 */
import { useEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react'
import type { BackendInfo, BackendSummary, CredentialInfo, PluginInfo } from '@picreation/kernel/shared/api'
import type { Price } from '@picreation/plugin-api'
import type { FirstRunInfo, StarterPlan } from '@picreation/kernel/shared/firstRun'
import type { Worded } from '@picreation/kernel/shared/reason'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { money } from '@picreation/kernel/shared/image'
import { readsNoChinese } from '@picreation/kernel/shared/promptLanguage'
import { engineState, type LocalStart } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { api } from '../bridge'
import { useOwnStart } from '../chrome/settings/Components'
import { GetKey, PLATFORM_LOOK, platformState, useSteadyOrder } from '../chrome/settings/Engine'
import { EngineForImported } from '../chrome/settings/Models'
import { bytes, timeLeft } from '../chrome/settings/primitives'
import { Back, ChevronDown, Close, Download, Folder, Globe, IconButton, Key, Machine, Monitor, Trash } from '../icons'
import { pasteText } from '../labels'
import { jump, placeAt } from '../places/places'
import { Said } from '../said'
import { useStore, type AwaitedStart, type Store } from '../store'
import { SecretInput } from '../ui/inputs'
import { BLOCKED, Chip, CountBadge, Stat, Status } from '../ui/labels'
import { localTransfer, mayDownload, planTransfer, startupProblem, type Transfer } from './downloads'
import { licenceLink } from './licence'

/** What is known of the machine: undefined while it is looked at, or why it could not be. */
type Lookup = FirstRunInfo | Error | undefined

/** A start asked for: the kernel's call, which fails when nothing was queued, and what of the start a card follows. */
export type StartAsk = Pick<AwaitedStart, 'plan' | 'env' | 'backend' | 'unreadBy'> & { call: Promise<unknown> }

/**
 * What is known of the machine, asked once, and once more by `again`, for when that failed; `recheck` reads its
 * models' disk again, moved to `dir` when given.
 */
function useLookup() {
  const [lookup, setLookup] = useState<Lookup>()
  const [asked, setAsked] = useState(0)
  useEffect(() => {
    let live = true
    api.firstRun().then(
      (info) => live && setLookup(info),
      (error: unknown) => live && setLookup(error instanceof Error ? error : new Error(String(error))),
    )
    return () => {
      live = false
    }
  }, [asked])
  const again = () => {
    setLookup(undefined)
    setAsked((n) => n + 1)
  }
  const recheck = (dir?: string) => {
    const set = (disk: Partial<FirstRunInfo['disk']>) =>
      setLookup((l) => (l && !(l instanceof Error) ? { ...l, disk: { ...l.disk, ...disk } } : l))
    if (dir !== undefined) set({ path: dir })
    void api.libraryDisk().then(({ free, total }) => set({ freeBytes: free, totalBytes: total }), act.failed)
  }
  return { lookup, again, recheck }
}

/* ---- the cloud ---- */

/** How many platforms show before 其他平台. */
const FIRST_PLATFORMS = 3

/**
 * What one picture costs on platform `b` as a new picture starts there: of its models that make one from words, the
 * cheapest at the tier a new picture takes (高 where offered, else the first, as `defaultRecipe` picks), a price by the
 * megapixel counted once, as a picture of 1024 × 1024, a new picture's size, is one. Undefined while none says.
 */
function picturePrice(info: BackendInfo, b: BackendSummary): { price: Price; several: boolean } | undefined {
  const prices = info.models.flatMap((m) => {
    if (m.backend !== b.id || !m.capabilities.includes('text-to-image')) return []
    const at = m.prices?.find((p) => p.tier === 'high') ?? m.prices?.[0]
    return at && (at.per === 'run' || at.per === 'megapixel') ? [at] : []
  })
  const [first, ...rest] = prices
  if (!first) return undefined
  const price = rest.reduce((low, p) => (p.amount < low.amount ? p : low), first)
  return { price, several: rest.some((p) => p.amount !== first.amount) }
}

/**
 * What a picture costs on the cheapest of `platforms`: of their prices in the currency most of them name, as the app
 * converts none. Undefined while none says.
 */
function cheapest(info: BackendInfo, platforms: readonly BackendSummary[]): Price | undefined {
  const prices = platforms.flatMap((b) => picturePrice(info, b)?.price ?? [])
  const named = ({ currency }: Price) => prices.filter((p) => p.currency === currency).length
  return [...prices].sort((a, b) => named(b) - named(a) || a.amount - b.amount)[0]
}

/** The platform backends that make pictures; one whose models are not listed yet may, and is kept. */
function imagePlatforms(info: BackendInfo): BackendInfo['backends'] {
  return info.backends.filter((b) => {
    if (!b.cloud) return false
    const own = info.models.filter((m) => m.backend === b.id)
    return own.length === 0 || own.some((m) => m.capabilities.includes('text-to-image'))
  })
}

/**
 * A field for a platform's key: pasting one saves it, as does Enter, then `saved` is called; the kernel asks the
 * platform about a key once it is saved. `field` is the input, which the row focuses as it opens; `stored` says a key
 * is saved already, which the field then asks to replace.
 */
function KeyField({
  platform,
  credential,
  stored,
  saved,
  field,
}: {
  platform: string
  credential: CredentialInfo
  stored: boolean
  saved(): void
  field: Ref<HTMLInputElement>
}) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const save = (value: string) => {
    if (!value.trim() || saving) return
    setSaving(true)
    void api
      .saveCredential(credential.plugin, credential.key, value.trim())
      .then(() => {
        setDraft('')
        saved()
      })
      .catch(act.failed)
      .finally(() => setSaving(false))
  }
  return (
    <span className="start-key">
      <SecretInput
        ref={field}
        masked={credential.type === 'secret'}
        value={draft}
        aria-label={`${platform}的${credential.title}`}
        placeholder={stored ? '粘贴新的密钥' : pasteText(credential.title)}
        aria-description={credential.description}
        disabled={saving}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData('text')
          if (!pasted.trim()) return
          e.preventDefault()
          setDraft(pasted)
          save(pasted)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) save(draft)
        }}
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
 * A platform: what a picture costs there and 使用, which asks for its key, with where to get one and how. One with a key
 * says what the platform said of it, as the 引擎与平台 place does, and has the ways to replace or clear it, clearing once
 * it is confirmed. The field is open while `shown` says, and by itself for a key the platform refused, whose reason is on
 * its 密钥无效; 取消 or Escape closes it. A key the platform could not be asked about counts, as nothing says it is
 * wrong; one whose check never reached it can be asked again.
 */
function PlatformRow({
  b,
  plugin,
  price,
  shown,
  show,
}: {
  b: BackendSummary
  plugin: PluginInfo | undefined
  price: { price: Price; several: boolean } | undefined
  /** Whether the person opened its key field, or closed it; undefined until either. */
  shown: boolean | undefined
  show(shown: boolean | undefined): void
}) {
  const [checking, setChecking] = useState(false)
  const [clearing, setClearing] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const keep = useRef<HTMLButtonElement>(null)
  const state = platformState(b)
  const stored = state !== 'none'
  // The kernel asks about a saved key on its own, one saved in an earlier run or just now, and the row shows that check.
  const asked = checking || b.checking === true
  const look = asked ? { tone: 'info' as const, label: '检查中' } : PLATFORM_LOOK[state]
  // The key asked for is the one the kernel names as missing; a platform may also take optional fields.
  const credential = plugin?.credentials.find((c) => c.title === b.missing) ?? plugin?.credentials.find((c) => c.type === 'secret')
  const open = !!credential && (shown ?? state === 'invalid')
  const check = () => {
    setChecking(true)
    void api
      .checkKey(b.id)
      .catch(act.failed)
      .finally(() => setChecking(false))
  }
  useEffect(() => {
    if (shown) field.current?.focus()
  }, [shown])
  // 清除密钥 and the field's 取消 are gone once pressed: the keys go to what takes their place, so Escape still reaches
  // the row.
  const back = useRef(false)
  useEffect(() => {
    if (clearing) keep.current?.focus()
    else if (back.current) toggle.current?.focus()
    back.current = false
  }, [clearing, open])
  const close = () => {
    back.current = true
    setClearing(false)
    show(false)
  }
  const reason = b.key && 'reason' in b.key ? b.key.reason : undefined
  const refused = b.key?.state === 'invalid'
  const steps = !stored && credential?.steps
  return (
    <li
      // Escape anywhere in the row, as on its 取消, closes what it opened, before the place hears it.
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !(open || clearing)) return
        e.stopPropagation()
        close()
      }}
    >
      <div className={`start-item${open ? ' used' : ''}`}>
        <span className="start-name">{b.name}</span>
        <span className="start-price">
          {price && (
            <>
              <span className="ui-mono">{money(price.price)}</span>/张{price.several && '起'}
            </>
          )}
        </span>
        {open && <KeyField platform={b.name} credential={credential} stored={stored} saved={() => show(undefined)} field={field} />}
        {!shown && (stored || asked || !credential) && (
          <Status tone={look.tone} tip={refused && !asked ? reason : undefined}>
            {look.label}
          </Status>
        )}
        {state === 'offline' && !asked && !open && (
          <button className="link" onClick={check}>
            重试
          </button>
        )}
        {stored && !open && !asked && !b.ready && <Status tone="warn">{BLOCKED.stopped}</Status>}
        {b.key?.state === 'valid' && b.key.balance && (
          <Stat label="余额" mono>
            {money(b.key.balance)}
          </Stat>
        )}
        <span className="start-end">
          {!credential ? null : clearing ? (
            <>
              <button
                className="link bad"
                onClick={() => {
                  setClearing(false)
                  void api.saveCredential(credential.plugin, credential.key, '').catch(act.failed)
                }}
              >
                确认清除
              </button>
              <button ref={keep} className="link quiet-link" onClick={close}>
                取消
              </button>
            </>
          ) : open ? (
            <>
              {credential.getKeyUrl && <GetKey href={credential.getKeyUrl} />}
              <IconButton ref={toggle} label="取消" onClick={close}>
                <Close size={16} />
              </IconButton>
            </>
          ) : stored ? (
            <>
              <IconButton ref={toggle} label="更换密钥" onClick={() => show(true)}>
                <Key />
              </IconButton>
              <IconButton label="清除密钥" onClick={() => setClearing(true)}>
                <Trash />
              </IconButton>
            </>
          ) : (
            <button ref={toggle} className="btn small" aria-label={`使用 ${b.name}`} onClick={() => show(true)}>
              使用
            </button>
          )}
        </span>
      </div>
      {reason && !shown && !refused && <p className="start-note">{reason}</p>}
      {open && !steps && credential.description && <p className="start-note">{credential.description}</p>}
      {open && steps && (
        <ol className="start-steps" aria-label={`获取${b.name}的${credential.title}`}>
          {steps.map((step) => (
            <li key={step.text}>
              {step.url ? (
                <a className="link" href={step.url} target="_blank" rel="noreferrer">
                  {step.text}
                </a>
              ) : (
                step.text
              )}
            </li>
          ))}
        </ol>
      )}
    </li>
  )
}

/** The platforms to choose from: a few, then the rest under 其他平台. One key field is open at a time. */
function Platforms({ store }: { store: Store }) {
  const info = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const [more, setMore] = useState(false)
  // The platform whose key field the person opened; null once they closed one, undefined until either.
  const [used, setUsed] = useState<string | null>()
  const platforms = useSteadyOrder(imagePlatforms(info))
  const rest = platforms.length - FIRST_PLATFORMS
  return (
    <>
      <ul className="start-list">
        {(more ? platforms : platforms.slice(0, FIRST_PLATFORMS)).map((b) => (
          <PlatformRow
            key={b.id}
            b={b}
            plugin={plugins.find((p) => p.id === b.plugin)}
            price={picturePrice(info, b)}
            shown={used === undefined ? undefined : used === b.id}
            show={(shown) => setUsed(shown === undefined ? undefined : shown ? b.id : null)}
          />
        ))}
      </ul>
      {rest > 0 && (
        <button className="start-more" aria-expanded={more} onClick={() => setMore(!more)}>
          其他平台 <CountBadge count={rest} />
          <ChevronDown />
        </button>
      )}
    </>
  )
}

/* ---- this computer ---- */

/**
 * What a plan's model site said of its files: undefined while it is being asked, the bytes (absent while the site does
 * not give every file's) or why the files could not be read, which keeps the plan from starting.
 */
type Size = { bytes?: number } | Error | undefined

/**
 * Asks the model sites for the size of each of `plans`, each filled in when its site answers, so that a slow or
 * unreachable site holds up only its own plan's figures.
 */
function useSizes(plans: readonly StarterPlan[] | undefined): { sizes: ReadonlyMap<string, Size>; reread(): void } {
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(new Map())
  const [asked, setAsked] = useState(0)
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
  }, [plans, asked])
  const reread = () => {
    setSizes(new Map())
    setAsked(asked + 1)
  }
  return { sizes, reread }
}

/** Something left to download. */
interface Part {
  key: string
  kind: '引擎' | '模型'
  name: string
  /** Undefined while the site is being asked; null when the size is not known. */
  bytes: number | null | undefined
}

/** What is left to download of `plan`: its engine unless its environment is built, and its model. */
function planParts({ engine, model }: StarterPlan, size: Size, built: boolean): Part[] {
  const bytes = size === undefined ? undefined : size instanceof Error ? null : (size.bytes ?? null)
  return [
    ...(built ? [] : [{ key: 'engine', kind: '引擎' as const, name: engine.name, bytes: engine.bytes ?? null }]),
    { key: 'model', kind: '模型', name: model.name, bytes },
  ]
}

/**
 * What is left to download of `start`, each part keyed by its library item's id: the engine's build unless one is
 * installed, and the model unless it is.
 */
function startParts({ backend, engine, model }: LocalStart): Part[] {
  const left = [engine, ...(model ? [model] : [])].filter(
    (i) => !(i === engine && backend.ready) && i.state !== 'installed' && i.state !== 'update',
  )
  return left.map((i) => ({
    key: i.id,
    ...(i === engine ? { kind: '引擎', name: backend.ownName ?? backend.name } : { kind: '模型', name: i.name }),
    bytes: i.size ?? null,
  }))
}

/** Has the engine of the recommended start `own` fetch what is not there yet of it. */
export const fetchStart = (own: LocalStart): Promise<unknown> =>
  Promise.all(startParts(own).map(({ key }) => api.libraryCall('download', [key], own.backend.id)))

/** The bytes of every part, undefined while one is being asked, or null while the size of one is not known. */
function totalOf(parts: Part[]): number | null | undefined {
  if (parts.some((p) => p.bytes === undefined)) return undefined
  if (parts.some((p) => p.bytes === null)) return null
  return parts.reduce((sum, p) => sum + (p.bytes ?? 0), 0)
}

const sizeText = (size: number | null | undefined) => (size === undefined ? '读取中' : size === null ? '大小未知' : bytes(size))

/**
 * Why `size` bytes do not fit on the models' disk with `free` bytes left; undefined while they fit, or while the size is
 * not known, as nothing then says they do not.
 */
const noRoom = (size: number | null | undefined, free: number): string | undefined =>
  typeof size === 'number' && size > free ? `需要 ${bytes(size)}，只剩 ${bytes(free)}` : undefined

const GiB = 2 ** 30

/**
 * About how long the machine takes for one picture with a model it is offered: the seconds the backend declares for the
 * model where it does, else a class by the GPU's memory, or a processor's where there is no NVIDIA GPU; with what it was
 * told from, for its tip.
 */
function perPicture(info: BackendInfo, backend: string, model: string, gpu: FirstRunInfo['gpu'], machine: string) {
  const declared = info.models.find((m) => m.backend === backend && m.name === model)?.seconds
  const seconds = declared ?? (!gpu ? 180 : gpu.vramBytes >= 12 * GiB ? 15 : gpu.vramBytes >= 8 * GiB ? 30 : 60)
  return {
    text: seconds < 60 ? `约 ${Math.max(1, Math.round(seconds))} 秒一张` : `约 ${Math.round(seconds / 60)} 分钟一张`,
    tip: declared !== undefined ? '按引擎给出的时间估算' : `按${machine}的${gpu ? '显卡' : '处理器'}估算`,
  }
}

/** A model the machine can be started with, what is left to download of it and its engine, and how that stands. */
interface Offer {
  id: string
  model: string
  unreadBy?: string
  engine: string
  backend: string
  /** The plugin of its engine, whose card says what became of it. */
  plugin: string
  /** `text` is where the licence is read. */
  licence?: { name: string; commercial: boolean; text?: string } | undefined
  vramGb?: number
  parts: Part[]
  total: number | null | undefined
  /** Why what is left does not fit on the disk. */
  full: string | undefined
  estimate: { text: string; tip: string }
  /** The source its files come from now, with the speed last seen there. */
  source?: { name: string; bytesPerSecond?: number | undefined } | undefined
  transfer: Transfer | undefined
  /** This plan still needs its own download even if another plan failed to build their shared environment. */
  unbuilt?: { problem?: string } | undefined
  /** Why its files could not be read, which keeps it from starting until they are, read `again`. */
  unread?: { why: Worded; again(): void } | undefined
  /** The site that gives the files only to a person signed in there who accepted the model's terms. */
  signIn?: { site: string; page: string } | undefined
  start(): StartAsk
}

/**
 * What the machine can be started with: the start recommended on it, as 引擎与平台 and the 模型库 name the same, where
 * its engine recommends a model too, then the plans that fit. None until the machine is `known`.
 */
function useOffers(store: Store, known: FirstRunInfo | undefined): Offer[] {
  const info = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const { downloads, upstreams } = useStore(store, (s) => s.downloads)
  const models = useStore(store, (s) => s.models.models)
  const machine = useStore(store, (s) => (s.server ? '服务器' : '这台电脑'))
  const own = useOwnStart(store)
  const { sizes, reread } = useSizes(known?.plans)
  if (!known) return []
  const { gpu, plans, disk } = known
  const offer = (o: Omit<Offer, 'total' | 'full' | 'estimate' | 'backend'>, backend: string): Offer => {
    const total = totalOf(o.parts)
    const needed = o.transfer?.state === 'failed' ? o.transfer.size : o.unbuilt ? o.parts.find((p) => p.kind === '模型')?.bytes : total
    return { ...o, backend, total, full: noRoom(needed, disk.freeBytes), estimate: perPicture(info, backend, o.model, gpu, machine) }
  }
  const offers: Offer[] = []
  if (own?.model) {
    const { backend, model } = own
    const parts = startParts(own)
    const transfer = localTransfer(own)
    offers.push(
      offer(
        {
          id: 'start',
          model: model.name,
          ...(readsNoChinese(model) && { unreadBy: model.name }),
          engine: backend.ownName ?? backend.name,
          plugin: backend.plugin,
          licence: model.licence,
          parts,
          transfer,
          start: () => ({
            call: transfer?.state === 'failed' ? transfer.retry(store.state) : fetchStart(own),
            backend: backend.id,
          }),
        },
        backend.id,
      ),
    )
  }
  for (const plan of plans) {
    const { engine } = plan
    const env = envs.find((e) => e.plugin === engine.plugin && e.id === engine.env)
    const size = sizes.get(plan.id)
    // Only the plan's own model counts, as the kernel tags it: a download of something else leaves this one to start.
    const transfer = planTransfer(plan.id, downloads, env, {
      models,
      page: plan.model.page,
      size: size instanceof Error ? undefined : size?.bytes,
    })
    // The model's files come from the upstream that owns its page, through the source the download service picks now.
    const upstream = plan.upstream === undefined ? undefined : upstreams.find((u) => u.id === plan.upstream)
    offers.push(
      offer(
        {
          id: plan.id,
          model: plan.model.name,
          ...(readsNoChinese(plan.model) && { unreadBy: plan.model.name }),
          engine: engine.name,
          plugin: engine.plugin,
          licence: { ...plan.licence, text: licenceLink(plan) },
          vramGb: plan.vramGb,
          parts: planParts(plan, size, env?.state === 'ready' || env?.state === 'installing'),
          source: upstream?.sources.find((s) => s.id === upstream.current),
          transfer,
          unbuilt: (!transfer || transfer.state === 'restart') && env?.state === 'failed' ? env : undefined,
          unread: size instanceof Error ? { why: act.wordsOf(size, '无法读取模型文件，请检查网络'), again: reread } : undefined,
          signIn: plan.signIn && { site: upstream?.name ?? '模型网站', page: plan.model.page },
          start: () => ({
            call: transfer?.state === 'failed' ? transfer.retry(store.state) : api.startStarter(plan.id),
            plan: plan.id,
            env: { plugin: engine.plugin, id: engine.env },
            backend: engine.backend,
          }),
        },
        engine.backend,
      ),
    )
  }
  return offers
}

/** What a download of `o` brings, about how long that takes and where it comes from. */
const downloadTip = ({ parts, total, source }: Offer) =>
  [
    ...parts.map((p) => `${p.kind} ${p.name} ${sizeText(p.bytes)}`),
    ...(typeof total === 'number' && source?.bytesPerSecond ? [`约需 ${timeLeft(total / source.bytesPerSecond)}`] : []),
    ...(source ? [`来自 ${source.name}`] : []),
  ].join('，')

/** Whether a model may be used commercially, one that may not standing out; its licence's name on hover. */
const Use = ({ licence: { name, commercial } }: { licence: NonNullable<Offer['licence']> }) => (
  <Chip tone={commercial ? 'neutral' : 'warn'} tip={name}>
    {commercial ? '可商用' : '非商用'}
  </Chip>
)

/** A long path as its last two folders; the whole path is its tip. */
function shortPath(path: string): string {
  const sep = path.includes('\\') ? '\\' : '/'
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.length > 3 ? `…${sep}${parts.slice(-2).join(sep)}` : path
}

/* ---- the ways ---- */

/** One of the ways: its icon and name, a line on what a picture takes there or what stands in its way, and its button. */
const Way = ({
  icon,
  name,
  tip,
  line,
  children,
}: {
  icon: ReactNode
  name: string
  tip?: string
  line: ReactNode
  children?: ReactNode
}) => (
  <section className="start-way" aria-label={name}>
    {icon}
    <h3 data-tip={tip} aria-description={tip}>
      {name}
    </h3>
    <div className="start-line">{line}</div>
    {children}
  </section>
)

const Failed = ({ why, again }: { why: Worded; again(): void }) => (
  <>
    <span className="bad">{why.message}</span>
    <Said text={why.detail} />
    <button className="link" onClick={again}>
      重试
    </button>
  </>
)

/** What a way's button does and says; `label` where its word alone does not name what it changes. */
interface Next {
  word: string
  label?: string
  icon?: ReactNode
  tip?: string
  disabled?: boolean
  run(): void
}

const NextButton = ({ next, white, ref }: { next: Next; white: boolean; ref?: Ref<HTMLButtonElement> | undefined }) => (
  <button
    ref={ref}
    className={`btn${white ? ' primary' : ''}`}
    aria-label={next.label}
    data-tip={next.tip}
    aria-description={next.tip}
    disabled={next.disabled}
    onClick={next.run}
  >
    {next.icon}
    {next.word}
  </button>
)

/**
 * This computer, or the server its owner's window is connected to: what a picture takes with the model offered and the
 * download that starts it, or what stands in the way and the way out of that.
 */
function LocalWay({
  store,
  lookup,
  offer,
  white,
  button,
  others,
  move,
  again,
  recheck,
  started,
}: {
  store: Store
  lookup: Lookup
  offer: Offer | undefined
  white: boolean
  button: Ref<HTMLButtonElement>
  others(): void
  move(): void
  again(): void
  recheck(): void
  started(ask: StartAsk): void
}) {
  const server = useStore(store, (s) => !!s.server)
  const [starting, setStarting] = useState(false)
  const allowed = useStore(store, mayDownload)
  const transfer = offer?.transfer
  const failed = transfer?.state === 'failed' ? transfer : undefined
  const problem = useStore(store, (s) =>
    startupProblem(
      s,
      s.backend.backends.find((b) => b.id === offer?.backend),
    ),
  )
  const why = offer && (failed || offer.unbuilt) && (
    <button className="link" onClick={() => jump(store, failed && !failed.engine ? placeAt('downloads') : placeAt('engine', offer.plugin))}>
      查看原因
    </button>
  )
  const gpu = lookup && !(lookup instanceof Error) ? lookup.gpu : undefined
  const download = ({ start, unreadBy }: Offer) => {
    if (starting || !mayDownload(store.state)) return
    setStarting(true)
    const ask = start()
    void ask.call.catch(act.failed).finally(() => setStarting(false))
    started(unreadBy ? { ...ask, unreadBy } : ask)
  }
  let line: ReactNode
  let next: Next | undefined
  if (lookup === undefined) line = '正在检测…'
  else if (!offer) {
    line = lookup instanceof Error ? <Failed why={act.wordsOf(lookup)} again={again} /> : gpu ? '显存或内存不足' : '没有 NVIDIA 显卡'
    next = { word: '其他模型', run: others }
  } else if (transfer?.state === 'paused' || transfer?.state === 'cancelled') {
    line = transfer.state === 'paused' ? <Status tone="warn">已暂停</Status> : <Status tone="neutral">已取消</Status>
    next = { word: '查看下载', run: () => jump(store, placeAt('downloads')) }
  } else if (transfer?.state === 'downloading' || transfer?.state === 'installing') {
    const left = transfer.pace?.etaSeconds
    line = (
      <>
        <Status tone="info">{transfer.state === 'installing' ? '安装中' : '下载中'}</Status>
        {left !== undefined && <span className="ui-digits">剩余约 {timeLeft(left)}</span>}
      </>
    )
    next = { word: '查看下载', run: () => jump(store, placeAt('downloads')) }
  } else if (!failed && !offer.unbuilt && (problem || transfer?.state === 'done' || offer.parts.length === 0)) {
    line = problem ? (
      <Status tone="danger" tip={problem}>
        引擎启动失败
      </Status>
    ) : (
      <Status tone="ok">{transfer?.state === 'done' ? '下载完成' : '已装好'}</Status>
    )
    next = { word: '引擎与平台', run: () => jump(store, placeAt('engine', offer.plugin)) }
  } else if (offer.full) {
    line = (
      <>
        <Status tone="warn">{offer.full}</Status>
        {why}
        <button className="link" onClick={recheck}>
          重新检查
        </button>
      </>
    )
    // Where a server keeps its models is moved in its settings.
    if (!server) next = { word: '更改', label: '更改模型位置', run: move }
  } else if (failed) {
    line = (
      <>
        <Status tone="danger" tip={failed.problem}>
          {failed.engine ? '引擎' : '模型'}
          {failed.word}
        </Status>
        {why}
      </>
    )
    next = { word: '重试', disabled: starting || !allowed, run: () => download(offer) }
  } else {
    const { unread, estimate, total } = offer
    const restart = transfer?.state === 'restart'
    const word = restart ? '重新下载' : '下载'
    line =
      unread !== undefined ? (
        <Failed why={unread.why} again={unread.again} />
      ) : offer.unbuilt ? (
        <>
          <Status tone="danger" tip={offer.unbuilt.problem}>
            引擎安装失败
          </Status>
          {why}
        </>
      ) : (
        <>
          {restart && <Status tone="neutral">已取消</Status>}
          <span data-tip={estimate.tip} aria-description={estimate.tip}>
            免费，{estimate.text}
          </span>
        </>
      )
    next = {
      word: typeof total === 'number' ? `${word} ${bytes(total)}` : word,
      icon: <Download />,
      tip: downloadTip(offer),
      disabled: !allowed || starting || unread !== undefined,
      run: () => download(offer),
    }
  }
  return (
    <Way
      icon={server ? <Machine size={20} /> : <Monitor size={20} />}
      name={server ? '服务器' : '这台电脑'}
      {...(gpu && { tip: `${gpu.name}，${Math.round(gpu.vramBytes / GiB)} GB 显存` })}
      line={line}
    >
      {next && <NextButton next={next} white={white} ref={button} />}
    </Way>
  )
}

/** Whether `b`'s engine is one the app installed, which its library lists as installed. */
const installedEngine = (b: BackendSummary) =>
  b.library?.items.some((i) => i.kind === 'engine' && (i.state === 'installed' || i.state === 'update')) ?? false

/**
 * For a member of a server, the server in this computer's place: what its owner charges for an hour of its GPUs, and why
 * nothing runs there yet, as its engines and models are its owner's to choose.
 */
function ServerWay({ store }: { store: Store }) {
  const info = useStore(store, (s) => s.backend)
  const name = useStore(store, (s) => s.server?.name)
  const gpus = useStore(store, (s) => s.serverState?.view?.gpus)
  const rate = useStore(store, (s) => s.serverState?.rate)
  // Only the server's engines are its owner's to install and start; another listed here, as one of the member's own
  // plugins, says nothing of them. One its owner installed that runs nothing yet waits for a model, not for an engine.
  const own = info.backends.filter((b) => b.machine === SERVER_MACHINE)
  // One still starting has not said yet which models it runs, so none is missing yet.
  const starting = own.some((b) => engineState(b) === 'starting')
  return (
    <Way
      icon={<Machine size={20} />}
      name={name ?? '服务器'}
      {...(gpus?.length && { tip: gpus.join('、') })}
      line={
        <>
          {rate ? (
            <span data-tip="所有者设置的显卡费率" aria-description="所有者设置的显卡费率">
              {money(rate)}/显卡小时
            </span>
          ) : (
            '免费'
          )}
          {starting ? (
            <Status tone="info">服务器上的引擎正在启动</Status>
          ) : (
            <Status tone="warn">{own.some(installedEngine) ? '所有者还没准备模型' : '所有者还没安装引擎'}</Status>
          )}
        </>
      }
    />
  )
}

/** The cloud: what a picture costs on its cheapest platform, and the platforms to choose from, or where one is added. */
function CloudWay({ store, white, button, choose }: { store: Store; white: boolean; button: Ref<HTMLButtonElement>; choose(): void }) {
  const info = useStore(store, (s) => s.backend)
  const platforms = imagePlatforms(info)
  const price = cheapest(info, platforms)
  const next =
    platforms.length > 0 ? { word: '选择平台', run: choose } : { word: '安装平台插件', run: () => jump(store, placeAt('plugins')) }
  return (
    <Way icon={<Globe />} name="云端平台" line={price ? `每张约 ${money(price)}` : platforms.length > 0 ? '按次付费' : '没有可用的平台'}>
      <NextButton next={next} white={white} ref={button} />
    </Way>
  )
}

/**
 * The other models the machine can be started with, one of which `pick` puts in its way, and what else makes pictures
 * here: a folder of models the person has, an engine of their own at its address, and the engines' own place.
 */
function OtherModels({ store, offers, offer, pick }: { store: Store; offers: Offer[]; offer: Offer | undefined; pick(id: string): void }) {
  const info = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  // An engine of the person's own is reached at an address its plugin takes, which its card in 引擎与平台 asks for.
  const addressed = info.backends.filter(
    (b) =>
      !b.cloud &&
      b.machine === undefined &&
      !b.ready &&
      plugins.some((p) => p.id === b.plugin && p.credentials.some((c) => c.type === 'text')),
  )
  return (
    <>
      {offers.length > 0 && (
        <ul className="start-list" role="radiogroup" aria-label="模型">
          {offers.map((o) => (
            <li key={o.id}>
              <button
                className="start-item"
                role="radio"
                aria-checked={o === offer}
                disabled={o.full !== undefined}
                onClick={() => pick(o.id)}
              >
                <span className="start-model">{o.model}</span>
                <span className="start-engine">{o.engine}</span>
                {o.vramGb !== undefined && <Chip>{o.vramGb} GB 显存起</Chip>}
                {o.licence && <Use licence={o.licence} />}
                <span className="start-end">
                  {o.full ? <Status tone="warn">{o.full}</Status> : <span className="ui-mono">{sizeText(o.total)}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="start-under start-else">
        <button className="link" onClick={() => void act.models.importPaths('folder')}>
          选择模型文件夹…
        </button>
        {addressed.map((b) => (
          <button key={b.id} className="link" onClick={() => jump(store, placeAt('engine', b.plugin))}>
            连接 {b.ownName ?? b.name}…
          </button>
        ))}
        <button className="link" onClick={() => jump(store, placeAt('engine'))}>
          引擎与平台
        </button>
      </div>
    </>
  )
}

/** What other tools left on this machine, not shared yet, and one press that shares it where it is. */
function Found({ store, known }: { store: Store; known: FirstRunInfo }) {
  const left = useStore(store, (s) => s.models.found)
  const [using, setUsing] = useState(false)
  const found = known.found.filter((f) => f.count > 0 && left.some((l) => l.path === f.path))
  if (found.length === 0) return null
  const paths = found.map((f) => f.path)
  const use = () => {
    setUsing(true)
    void act.models.import(paths).finally(() => setUsing(false))
  }
  return (
    <div className="start-under">
      <Folder />
      <span data-tip={paths.join('\n')} aria-description={paths.join('，')}>
        找到 {[...new Set(found.map((f) => f.tool))].join('、')}
      </span>
      <button className="link" aria-label="使用找到的模型" disabled={using} onClick={use}>
        使用
      </button>
    </div>
  )
}

/**
 * The ways to start, side by side: this computer, or for a member of a server the server, and the cloud. Which has the
 * white button, that `lead` holds: this computer once a plan fits it or the person picked a model for it, else the cloud.
 * Under them the rest of what this computer is offered: where its models go, the model with its licence and the others.
 * `started` hears a start asked for. With a key saved already, one the platform refused or is asked about, the platforms
 * show at once.
 */
export function StartWays({
  store,
  started,
  lead,
  notice,
}: {
  store: Store
  started(ask: StartAsk): void
  lead?: RefObject<HTMLButtonElement | null>
  notice?(unreadBy: string): ReactNode
}) {
  const member = useStore(store, (s) => s.server?.role === 'member')
  const server = useStore(store, (s) => !!s.server)
  const { lookup, again, recheck } = useLookup()
  const known = member || lookup instanceof Error ? undefined : lookup
  const offers = useOffers(store, known)
  const chosen = useStore(store, (s) => s.start.offer)
  const [view, setView] = useState<'ways' | 'cloud' | 'models'>(() =>
    imagePlatforms(store.state.backend).some((b) => platformState(b) !== 'none') ? 'cloud' : 'ways',
  )
  // The keys go to a view's way back as it opens, and from there to the button that opened it.
  const back = useRef<HTMLButtonElement>(null)
  const openers = { cloud: useRef<HTMLButtonElement>(null), models: useRef<HTMLButtonElement>(null) }
  const next = useRef<RefObject<HTMLButtonElement | null>>(undefined)
  const go = (to: typeof view) => {
    next.current = to !== 'ways' ? back : view !== 'ways' ? openers[view] : undefined
    setView(to)
  }
  useEffect(() => {
    next.current?.current?.focus()
    next.current = undefined
  }, [view])
  const fits = !!known && known.plans.length > 0
  // Until the person picks one, the first that has room, where a plan fits; elsewhere none is offered unasked.
  const offer = offers.find((o) => o.id === chosen) ?? (fits ? (offers.find((o) => !o.full) ?? offers[0]) : undefined)
  const move = () => void act.models.downloadInto().then((dir) => dir && recheck(dir))

  if (view !== 'ways')
    return (
      <>
        <button ref={back} className="start-back" onClick={() => go('ways')}>
          <Back />
          {view === 'cloud' ? '云端平台' : '其他模型'}
        </button>
        {view === 'cloud' ? (
          <Platforms store={store} />
        ) : (
          <OtherModels
            store={store}
            offers={offers}
            offer={offer}
            pick={(id) => {
              store.set({ start: { ...store.state.start, offer: id } })
              go('ways')
            }}
          />
        )}
        {!member && view === 'models' && <EngineForImported store={store} />}
      </>
    )
  // Neither is white while the machine is looked at, so the white one does not move.
  const cloudLeads = !offer && (member || lookup !== undefined)
  return (
    <>
      {offer?.unreadBy && notice?.(offer.unreadBy)}
      <div className="start-ways">
        {member ? (
          <ServerWay store={store} />
        ) : (
          <LocalWay
            store={store}
            lookup={lookup}
            offer={offer}
            white={!!offer}
            button={(el) => {
              if (!offer) openers.models.current = el
              else if (lead) lead.current = el
            }}
            others={() => go('models')}
            move={move}
            again={again}
            recheck={() => recheck()}
            started={started}
          />
        )}
        <CloudWay
          store={store}
          white={cloudLeads}
          button={(el) => {
            openers.cloud.current = el
            if (cloudLeads && lead) lead.current = el
          }}
          choose={() => go('cloud')}
        />
      </div>
      {offer && known && (
        <div className="start-under">
          {!server && (
            <>
              <Folder />
              <span className="ui-mono start-path" data-tip={known.disk.path} aria-description={known.disk.path}>
                {shortPath(known.disk.path)}
              </span>
              {!offer.full && (
                <button className="link" aria-label="更改模型位置" onClick={move}>
                  更改
                </button>
              )}
            </>
          )}
          <span className="start-end">
            <span className="start-model">{offer.model}</span>
            {offer.licence?.text ? (
              <a href={offer.licence.text} target="_blank" rel="noreferrer">
                <Use licence={offer.licence} />
              </a>
            ) : (
              offer.licence && <Use licence={offer.licence} />
            )}
            <button ref={openers.models} className="link" onClick={() => go('models')}>
              其他模型
            </button>
          </span>
        </div>
      )}
      {offer?.signIn && (
        <div className="start-under">
          <Status tone="warn">需要先在 {offer.signIn.site} 登录，并同意这个模型的协议</Status>
          <a className="link" href={offer.signIn.page} target="_blank" rel="noreferrer">
            打开模型页
          </a>
        </div>
      )}
      {known && <Found store={store} known={known} />}
      {!member && <EngineForImported store={store} />}
    </>
  )
}
