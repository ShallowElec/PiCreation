/**
 * The first run's three ways to start, each a card under its star: a platform with a key pasted, a plan that
 * downloads an engine and a model fitted to this GPU, and what other tools left on this machine, shared in place.
 */
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import type { BackendInfo, BackendSummary, CredentialInfo, PluginInfo } from '@picreation/kernel/shared/api'
import type { LibraryItem } from '@picreation/plugin-api'
import type { FirstRunInfo, StarterPlan } from '@picreation/kernel/shared/firstRun'
import { money } from '@picreation/kernel/shared/image'
import type { LocalStart } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { api } from '../bridge'
import { useOwnStart } from '../chrome/settings/Components'
import { GetKey, PLATFORM_LOOK, platformState, useSteadyOrder } from '../chrome/settings/Engine'
import { OFFERED } from '../chrome/settings/Models'
import { bytes, timeLeft } from '../chrome/settings/primitives'
import { Close, IconButton, Key, Trash } from '../icons'
import { pasteText } from '../labels'
import { placeAt } from '../places/places'
import { useStore, type Store } from '../store'
import { SecretInput } from '../ui/inputs'
import { BLOCKED, Chip, CountBadge, Stat, Status, type Tone } from '../ui/labels'
import { Meter } from '../ui/meters'
import { licenceLink } from './licence'
import { runnableBy } from './stage'

/** The first run's facts about this machine: undefined while they are being looked up, or why they could not be. */
export type Lookup = FirstRunInfo | Error | undefined

/** How many platforms show before 「更多平台」. */
const FIRST_PLATFORMS = 3

/**
 * A way's card: its star, lit once the way can make a picture, its name, 推荐 when it is the way to take on this
 * machine, which also has the stronger surface, and its one line, then what it offers.
 */
function Path({
  name,
  recommended,
  lit,
  line,
  children,
}: {
  name: string
  recommended: boolean
  lit: boolean
  line: string
  children: ReactNode
}) {
  return (
    <section className={`first-run-path${lit ? ' lit' : ''}${recommended ? ' recommended' : ''}`} aria-label={name}>
      <svg className="first-run-star" width={44} height={44} viewBox="-22 -22 44 44" aria-hidden="true">
        <circle className="halo" r={20} />
        <path transform="scale(1.4)" d="M0 -9 C1 -2 2 -1 9 0 C2 1 1 2 0 9 C-1 2 -2 1 -9 0 C-2 -1 -1 -2 0 -9 Z" />
      </svg>
      <h3>
        {name}
        {recommended && <Chip tone="accent">推荐</Chip>}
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

/**
 * A field for a platform's key: pasting one saves it, as does Enter, then `saved` is called; the kernel asks the
 * platform about a key once it is saved. `field` is the input, which the row focuses to replace a saved key; `stored`
 * says a key is saved already, which the field then asks to replace. `draft`, what is typed, is the row's, whose
 * 取消 shows once something is.
 */
function KeyField({
  platform,
  credential,
  stored,
  saved,
  field,
  draft,
  setDraft,
}: {
  platform: string
  credential: CredentialInfo
  stored: boolean
  saved(): void
  field: Ref<HTMLInputElement>
  draft: string
  setDraft(draft: string): void
}) {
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
    <span className="first-run-key">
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
 * A platform: its key field while it has none, the platform refused it or the person replaces it, what the platform
 * said of the key, as the 引擎与平台 place says it, and the ways to replace or clear a saved key, clearing once it is
 * confirmed. A key the platform could not be asked about counts, as nothing says it is wrong; one whose check never
 * reached it can be asked again. 取消 or Escape closes the field and drops what was typed, and the keys go back to
 * 更换密钥, so the row still hears Escape; a field that opened by itself for a refused key offers 取消 once something is
 * typed in it.
 *
 * Under the row one line says what the platform said of the key, else, while the row asks for one, where to get it; a
 * refused key's reason is on its 密钥无效 instead, which says as much.
 * The line is there however the key stands, so a reason that comes or goes moves nothing: the map stands in the middle
 * of the window, and a line more would shift all of it.
 */
function PlatformRow({ b, plugin }: { b: BackendSummary; plugin?: PluginInfo }) {
  const [checking, setChecking] = useState(false)
  // Whether the person opened the key field or closed it; until either, it is open where no key works.
  const [shown, setShown] = useState<boolean>()
  const [clearing, setClearing] = useState(false)
  const [draft, setDraft] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const keep = useRef<HTMLButtonElement>(null)
  const state = platformState(b)
  // The kernel asks about a saved key on its own, one saved in an earlier run or just now, and the row shows that check;
  // the map counts a platform only once it was asked.
  const asked = checking || b.checking === true
  const look = asked ? { tone: 'info' as const, label: '检查中' } : PLATFORM_LOOK[state]
  // The key asked for is the one the kernel names as missing; a platform may also take optional fields.
  const credential = plugin?.credentials.find((c) => c.title === b.missing) ?? plugin?.credentials.find((c) => c.type === 'secret')
  const check = () => {
    setChecking(true)
    return api.checkKey(b.id).finally(() => setChecking(false))
  }
  const replacing = shown === true
  // 更换密钥 takes the keys to the field it opens.
  useEffect(() => {
    if (replacing) field.current?.focus()
  }, [replacing])
  // 清除密钥 is gone once pressed: its 取消 takes the keys, so Escape still reaches the row. Taken back, the keys go to
  // 更换密钥 again, which is drawn only once clearing has ended.
  const back = useRef(false)
  useEffect(() => {
    if (clearing) keep.current?.focus()
    else if (back.current) toggle.current?.focus()
    back.current = false
  }, [clearing])
  const open = state === 'none' || (shown ?? state === 'invalid')
  const stored = state !== 'none'
  // The field also closes by itself, as the refused key is replaced elsewhere: what was typed goes with it, so the next
  // 更换密钥 opens empty.
  useEffect(() => {
    if (!open) setDraft('')
  }, [open])
  // Opened by itself for a refused key, the field has nothing to take back until something is typed in it, and the
  // key it asks to replace has nothing to clear that a new one would not: the row keeps to one line without the two.
  const selfOpened = shown === undefined && state === 'invalid'
  const cancellable = open && stored && (!selfOpened || draft !== '')
  const close = () => {
    setShown(false)
    setDraft('')
    if (clearing) {
      back.current = true
      setClearing(false)
    } else toggle.current?.focus()
  }
  const reason = b.key && 'reason' in b.key ? b.key.reason : undefined
  // A refused key's state, 密钥无效, says it already, so why is on its hover and the line says where to get another,
  // with 获取密钥;
  // while a key is typed in again, the line says that too rather than what was wrong with the last.
  const refused = b.key?.state === 'invalid'
  const said = !!reason && !replacing && !refused
  return (
    <li
      className={`first-run-platform${selfOpened ? ' self-opened' : ''}`}
      // Escape anywhere in the row, as on its 取消, keeps the saved key, before the place hears it.
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !(cancellable || clearing)) return
        e.stopPropagation()
        close()
      }}
    >
      <span className="first-run-row">
        <span className="first-run-name">{b.name}</span>
        {open && credential && (
          <KeyField
            platform={b.name}
            credential={credential}
            stored={stored}
            saved={() => setShown(undefined)}
            field={field}
            draft={draft}
            setDraft={setDraft}
          />
        )}
        {!replacing && (stored || asked) && (
          <Status tone={look.tone} tip={refused && !asked ? reason : undefined}>
            {look.label}
          </Status>
        )}
        {state === 'offline' && !asked && !replacing && (
          <button className="link" onClick={() => void check().catch(act.failed)}>
            重试
          </button>
        )}
        {!open && !asked && !b.ready && <Status tone="warn">{BLOCKED.stopped}</Status>}
        {b.key?.state === 'valid' && b.key.balance && (
          <Stat label="余额" mono>
            {money(b.key.balance)}
          </Stat>
        )}
        {/* While a clear waits to be confirmed, its two buttons are the row's whole end, so nothing keeps room for them. */}
        <span className="first-run-row-end">
          {credential && clearing ? (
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
          ) : (
            <>
              {credential && stored && (!open || cancellable) && (
                <IconButton ref={toggle} label={open ? '取消' : '更换密钥'} onClick={() => (open ? close() : setShown(true))}>
                  {open ? <Close size={16} /> : <Key />}
                </IconButton>
              )}
              {credential && stored && !selfOpened && (
                <IconButton
                  label="清除密钥"
                  onClick={() => {
                    setShown(false)
                    setDraft('')
                    setClearing(true)
                  }}
                >
                  <Trash />
                </IconButton>
              )}
              {credential?.getKeyUrl && !selfOpened && <GetKey href={credential.getKeyUrl} />}
            </>
          )}
        </span>
      </span>
      <p className="first-run-note first-run-reason">
        {said ? reason : open && credential?.description}
        {/* Off the row, which it would take the name's room on, and beside the sentence on where a key comes from. */}
        {selfOpened && credential?.getKeyUrl && (
          <>
            {' '}
            <GetKey href={credential.getKeyUrl} />
          </>
        )}
      </p>
    </li>
  )
}

export function CloudPath({ store, recommended }: { store: Store; recommended: boolean }) {
  const info = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const [more, setMore] = useState(false)
  const platforms = useSteadyOrder(imagePlatforms(info))
  const shown = more ? platforms : platforms.slice(0, FIRST_PLATFORMS)
  return (
    <Path
      name="用云端"
      recommended={recommended}
      lit={runnableBy(info, 'cloud').length > 0}
      line="填入 API 密钥即可生成。按次付费，不占用显卡。"
    >
      {platforms.length === 0 ? (
        <p className="first-run-note">
          没有可用的云端平台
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
    { key: 'model', name: plan.model.name, note: '含全部组件', bytes: model },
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
  return left.map((i) =>
    i === engine
      ? // The map names the machine it runs on above, so an engine of another machine goes by its own name.
        { key: i.id, name: backend.ownName ?? backend.name, note: i.note ?? '引擎', bytes: i.size ?? null }
      : { key: i.id, name: i.name, note: '模型', bytes: i.size ?? null },
  )
}

/** The bytes of every part, undefined while one is being asked, or null while the size of one is not known. */
function totalOf(parts: Part[]): number | null | undefined {
  if (parts.some((p) => p.bytes === undefined)) return undefined
  if (parts.some((p) => p.bytes === null)) return null
  return parts.reduce((sum, p) => sum + (p.bytes ?? 0), 0)
}

const sizeText = (size: number | null | undefined) => (size === undefined ? '读取中' : size === null ? '大小未知' : bytes(size))

/**
 * Why `size` bytes do not fit on the models' disk with `free` bytes left; undefined while they fit, or while the size or
 * the space is not known, as nothing then says they do not.
 */
const noRoom = (size: number | null | undefined, free: number | undefined): string | undefined =>
  typeof size === 'number' && free !== undefined && size > free ? `需要 ${bytes(size)}，磁盘只剩 ${bytes(free)}` : undefined

const GiB = 2 ** 30

/**
 * The machine the local ways run on, as the map names it: this computer, or the server a window is connected to. A
 * server's lines do not promise 之后不用联网, as the person reaches it over the network.
 */
const MACHINE = {
  here: {
    name: '在本机运行',
    smallGpu: '这台电脑的显存或内存不够运行推荐的方案',
    noGpu: '没有找到 NVIDIA 显卡',
    line: '下载引擎和模型，在这台电脑上运行，之后不用联网。',
    gpuLine: '下载引擎和一个适合这块显卡的模型，之后不用联网。',
    found: '在这台电脑上找到了这些，原地使用，不复制文件。',
  },
  server: {
    name: '在服务器上运行',
    smallGpu: '服务器的显存或内存不够运行推荐的方案',
    noGpu: '服务器上没有找到 NVIDIA 显卡',
    line: '下载引擎和模型，在服务器上运行。',
    gpuLine: '下载引擎和一个适合服务器显卡的模型。',
    found: '在服务器上找到了这些，原地使用，不复制文件。',
  },
}

const useMachine = (store: Store) => MACHINE[useStore(store, (s) => (s.server ? 'server' : 'here'))]

/**
 * The recommended start of an engine that recommends no model of its own, such as one on another GPU than the plans
 * need: its build, to install, then a model for it from the 模型库. It is the fallback beside the cloud, which the map
 * recommends then, so its actions are plain pills and the bright one is not here.
 */
function OtherEngine({ store, b, item }: { store: Store; b: BackendSummary; item: LibraryItem }) {
  if (b.ready || item.active || item.state === 'installed' || item.state === 'update')
    return (
      <span className="first-run-actions">
        <Status tone="ok">{b.ownName ?? b.name} 已装好，还需要一个模型</Status>
        <button className="pill first-run-go" onClick={() => store.set({ place: OFFERED })}>
          去模型库挑选
        </button>
      </span>
    )
  if (item.state === 'downloading' || item.state === 'failed')
    return (
      <span className="first-run-actions">
        {item.state === 'failed' ? <Status tone="danger">引擎安装失败</Status> : <Status tone="info">安装中</Status>}
        <button className="link" onClick={() => store.set({ place: placeAt('engine', b.plugin) })}>
          {item.state === 'failed' ? '查看原因' : '查看进度'}
        </button>
      </span>
    )
  return (
    <>
      <ul className="first-run-parts">
        <li>
          <span className="first-run-name">{b.ownName ?? b.name}</span>
          {item.note && <Chip tip={item.tip}>{item.note}</Chip>}
          {item.size !== undefined && <span className="ui-mono">{bytes(item.size)}</span>}
        </li>
      </ul>
      <button className="pill first-run-go" onClick={() => void act.library.download(item.id, b.id)}>
        安装引擎
      </button>
    </>
  )
}

/**
 * The recommended start with its model (`localStart`), as the plans are shown: what is left to download of it, its
 * model's licence, and one action that downloads it all. `bright` gives that action the map's one primary look.
 */
function StartPlan({
  store,
  start,
  free,
  recheck,
  bright,
}: {
  store: Store
  start: LocalStart
  free: number | undefined
  recheck(): void
  bright: boolean
}) {
  const { backend, engine, model } = start
  const items = [engine, ...(model ? [model] : [])]
  const parts = startParts(start)
  const total = totalOf(parts)
  const full = noRoom(total, free)
  const failed = items.find((i) => i.state === 'failed')
  const download = () => {
    for (const p of parts) void act.library.download(p.key, backend.id)
  }
  return (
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
      {model?.licence && (
        <span className="first-run-chips">
          <Chip tone={model.licence.commercial ? 'neutral' : 'warn'}>{model.licence.commercial ? '可商用' : '非商用'}</Chip>
          <Chip>{model.licence.name}</Chip>
        </span>
      )}
      {typeof total === 'number' && total > 0 && (
        <div className="first-run-stats">
          <Stat label="共" mono>
            {bytes(total)}
          </Stat>
        </div>
      )}
      {full && (
        <span className="first-run-actions">
          <Status tone="warn">{full}</Status>
          <button className="link" onClick={recheck}>
            重新检查
          </button>
        </span>
      )}
      {failed && (
        <span className="first-run-actions">
          <Status tone="danger">{failed === engine ? '引擎安装失败' : '模型下载失败'}</Status>
          <button
            className="link"
            onClick={() => store.set({ place: failed === engine ? placeAt('engine', backend.plugin) : placeAt('downloads') })}
          >
            查看原因
          </button>
        </span>
      )}
      {items.some((i) => i.state === 'downloading') ? (
        <span className="first-run-actions">
          <Status tone="info">下载中</Status>
          <button className="link" onClick={() => store.set({ place: placeAt('downloads') })}>
            查看下载
          </button>
        </span>
      ) : parts.length > 0 ? (
        <button className={`pill${bright ? ' primary' : ''} first-run-go`} disabled={full !== undefined} onClick={download}>
          开始下载
        </button>
      ) : (
        <Status tone="ok">{backend.name} 已装好</Status>
      )}
    </>
  )
}

/** What 换一个方案 picks for the recommended start, beside the plans' own ids. */
const START = 'start'

/** The most of the models ready that the card names; the rest are in the 模型库. */
const READY_SHOWN = 3

/** Whether `b`'s engine is one the app installed, which its library lists as installed: no other tool's server found. */
const installedEngine = (b: BackendSummary) =>
  b.library?.items.some((i) => i.kind === 'engine' && (i.state === 'installed' || i.state === 'update')) ?? false

/** Whether a way's model may be used commercially, each way alike so they compare; its licence's name on hover. */
const Use = ({ licence }: { licence: { name: string; commercial: boolean } }) => (
  <Chip tone={licence.commercial ? 'neutral' : 'warn'} tip={licence.name}>
    {licence.commercial ? '可商用' : '非商用'}
  </Chip>
)

/**
 * The recommended start (`localStart`) leads when its plugin recommends a model with it, as 引擎与平台 and the 模型库
 * name the same; the plans are the other ways, under 换一个方案. `recheck` reads the free space again, so a way that did
 * not fit can start once space is made. Without a model of the start's and a plan that fits, the start's engine alone
 * is offered.
 */
export function LocalPath({
  store,
  lookup,
  recheck,
  recommended,
}: {
  store: Store
  lookup: Lookup
  recheck(): void
  recommended: boolean
}) {
  const info = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const net = useStore(store, (s) => s.downloads)
  const own = useOwnStart(store)
  const lead = own?.model ? own : undefined
  const machine = useMachine(store)
  const [chosen, setChosen] = useState<string | null>(null)
  const [others, setOthers] = useState(false)
  const [starting, setStarting] = useState(false)
  const runnable = runnableBy(info, 'local')
  const ready = runnable.length
  const known = lookup instanceof Error ? undefined : lookup
  const gpu = known?.gpu
  const sizes = useSizes(known?.plans)
  const plans = known?.plans ?? []
  const envOf = (p: StarterPlan) => envs.find((e) => e.plugin === p.engine.plugin && e.id === p.engine.env)
  // An alternative leaves out an engine already built, as the plan shown does, so one that fits is never greyed out.
  const totalFor = (p: StarterPlan) => totalOf(partsOf(p, sizes.get(p.id), envOf(p)?.state === 'ready'))
  const free = known?.disk.freeBytes
  const leadNeeds = lead && totalOf(startParts(lead))
  const leadRoom = noRoom(leadNeeds, free)
  // Until the user picks one, the first way that fits: the recommended one may not, where another does.
  const fitting = plans.find((p) => noRoom(totalFor(p), free) === undefined)
  const leading = !!lead && (chosen === START || (chosen === null && (leadRoom === undefined || !fitting)))
  const plan = leading ? undefined : (plans.find((p) => p.id === chosen) ?? fitting ?? plans[0])
  const size = plan && sizes.get(plan.id)
  const env = plan && envOf(plan)
  // Only the plan's own model counts, as the kernel tags it: a download of something else leaves this one to start.
  const downloading =
    (!!plan &&
      net.downloads.some((d) => d.starter === plan.id && (d.state === 'running' || d.state === 'verifying' || d.state === 'queued'))) ||
    env?.state === 'installing'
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

  const ways = plans.length + (lead ? 1 : 0)
  const switcher = (
    <>
      {ways > 1 && (
        <button className="link" aria-expanded={others} onClick={() => setOthers(!others)}>
          换一个方案
        </button>
      )}
      {others && (
        <ul className="first-run-rows" role="radiogroup" aria-label="方案">
          {lead && (
            <li>
              <button
                className="first-run-row first-run-plan"
                role="radio"
                aria-checked={leading}
                disabled={leadRoom !== undefined}
                onClick={() => setChosen(START)}
              >
                <span className="first-run-plan-head">
                  <span className="first-run-name">{lead.model?.name}</span>
                  {!leadRoom && <span className="ui-mono">{sizeText(leadNeeds)}</span>}
                </span>
                <span className="first-run-plan-chips">
                  <Chip>{lead.backend.ownName ?? lead.backend.name}</Chip>
                  {lead.model?.licence && <Use licence={lead.model.licence} />}
                  {leadRoom && <Status tone="warn">{leadRoom}</Status>}
                </span>
              </button>
            </li>
          )}
          {plans.map((p) => {
            const need = totalFor(p)
            const reason = noRoom(need, free)
            return (
              <li key={p.id}>
                <button
                  className="first-run-row first-run-plan"
                  role="radio"
                  aria-checked={p.id === plan?.id}
                  disabled={reason !== undefined}
                  onClick={() => setChosen(p.id)}
                >
                  <span className="first-run-plan-head">
                    <span className="first-run-name">{p.model.name}</span>
                    {!reason && <span className="ui-mono">{sizeText(need)}</span>}
                  </span>
                  <span className="first-run-plan-chips">
                    <Chip>{p.engine.name}</Chip>
                    <Chip>{p.vramGb} GB 显存起</Chip>
                    <Use licence={p.licence} />
                    {reason && <Status tone="warn">{reason}</Status>}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </>
  )

  let body: ReactNode
  if (ready > 0) body = <ReadyModels info={info} />
  else if (lookup === undefined) body = <p className="first-run-note">正在检测硬件…</p>
  else if (lookup instanceof Error) body = <p className="first-run-note error">{lookup.message}</p>
  else if (!plan) {
    const why = gpu ? machine.smallGpu : machine.noGpu
    body = (
      <>
        {!recommended && (
          <p className="first-run-note">{own ? `${why}。可以用云端，或者装下面的引擎，速度会慢一些。` : `${why}，可以用云端。`}</p>
        )}
        {lead ? (
          <StartPlan store={store} start={lead} free={free} recheck={recheck} bright={recommended} />
        ) : (
          own && <OtherEngine store={store} b={own.backend} item={own.engine} />
        )}
        {switcher}
      </>
    )
  } else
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
          <Chip tone={plan.licence.commercial ? 'neutral' : 'warn'}>{plan.licence.commercial ? '可商用' : '非商用'}</Chip>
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
        {plan.signIn && (
          <span className="first-run-actions">
            <Status tone="warn">需要先在 {upstream?.name ?? '模型网站'} 登录，并同意这个模型的协议</Status>
            <a className="link" href={plan.model.page} target="_blank" rel="noreferrer">
              打开模型页
            </a>
          </span>
        )}
        {size instanceof Error && <p className="first-run-note error">{size.message}</p>}
        {env?.state === 'failed' && (
          <span className="first-run-actions">
            <Status tone="danger">引擎安装失败</Status>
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
        {switcher}
      </>
    )

  return (
    <Path name={machine.name} recommended={recommended} lit={ready > 0} line={known && !gpu ? machine.line : machine.gpuLine}>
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

/** The models ready on the machine, each with the engine that runs it, as the other cards list their platforms and folders. */
function ReadyModels({ info }: { info: BackendInfo }) {
  const runnable = runnableBy(info, 'local')
  return (
    <>
      <Status tone="ok">{runnable.length} 个模型可用</Status>
      <ul className="first-run-rows">
        {runnable.slice(0, READY_SHOWN).map((m) => {
          const b = info.backends.find((x) => x.id === m.backend)
          return (
            <li key={`${m.backend}:${m.id}`} className="first-run-row">
              <span className="first-run-name">{m.name}</span>
              {b && <Chip>{b.ownName ?? b.name}</Chip>}
            </li>
          )
        })}
      </ul>
    </>
  )
}

/**
 * For a member of a server, the models its owner made ready there, which a new picture of theirs can use, once there
 * are any: what 服务器已就绪 points at. The server's engines, plans and folders are its owner's to choose.
 */
export function ServerModels({ store }: { store: Store }) {
  const info = useStore(store, (s) => s.backend)
  if (runnableBy(info, 'local').length === 0) return null
  return (
    <Path name={MACHINE.server.name} recommended={false} lit line="服务器所有者准备好的模型，在服务器上运行。">
      <ReadyModels info={info} />
    </Path>
  )
}

export function FoundPath({ store, lookup }: { store: Store; lookup: Lookup }) {
  const left = useStore(store, (s) => s.models.found)
  const info = useStore(store, (s) => s.backend)
  const machine = useMachine(store)
  // The folders whose box the person changed: each starts checked only when it holds models, so 使用选中的 adds no
  // empty one unless asked to.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set())
  const [using, setUsing] = useState(false)
  if (!lookup || lookup instanceof Error) return null
  // A local tool's server that its backend reaches is in use already; the backend says what it offers. An engine the
  // app installed, as on a server its owner's, is the other card's, not a tool found.
  const servers = info.backends.filter((b) => !b.cloud && b.ready && !installedEngine(b))
  if (lookup.found.length === 0 && servers.length === 0) return null
  // A folder shared leaves the library's list of finds, and stays here as used, so the star lights where it was chosen.
  const shared = (path: string) => !left.some((l) => l.path === path)
  const open = lookup.found.filter((f) => !shared(f.path))
  const checked = (f: { path: string; count: number }) => f.count > 0 !== toggled.has(f.path)
  const picked = open.filter(checked).map((f) => f.path)
  const toggle = (path: string) => {
    const next = new Set(toggled)
    if (!next.delete(path)) next.add(path)
    setToggled(next)
  }
  const use = () => {
    setUsing(true)
    void act.models.import(picked).finally(() => setUsing(false))
  }
  const local = runnableBy(info, 'local').length > 0
  return (
    <Path
      name="用已有的"
      recommended={false}
      lit={local && (servers.length > 0 || lookup.found.some((f) => shared(f.path)))}
      line={machine.found}
    >
      <ul className="first-run-rows">
        {lookup.found.map((f) => (
          <li key={f.path}>
            <label className="first-run-row">
              {shared(f.path) ? (
                <Status tone="ok">已使用</Status>
              ) : (
                <input type="checkbox" aria-label={`使用 ${f.path}`} checked={checked(f)} onChange={() => toggle(f.path)} />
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

const diskTone = ({ freeBytes, totalBytes }: FirstRunInfo['projectsDisk']): Tone =>
  freeBytes < totalBytes / 20 ? 'danger' : freeBytes < totalBytes / 10 ? 'warn' : 'accent'

/** A long path as its last two folders, as the map has room for a line; the whole path is its tooltip. */
function shortPath(path: string): string {
  const sep = path.includes('\\') ? '\\' : '/'
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.length > 3 ? `…${sep}${parts.slice(-2).join(sep)}` : path
}

/**
 * A folder's row: what goes there, where it is, its disk where it is known, and the way to move it. The disk's bar
 * fills with what is used, as every disk's bar does, and turns warn under a tenth left and danger under a twentieth.
 */
function FolderRow({
  label,
  path,
  disk,
  move,
  moveLabel,
}: {
  label: string
  path: string
  disk?: FirstRunInfo['projectsDisk']
  move(): void
  moveLabel: string
}) {
  return (
    <>
      <span className="ui-stat-label">{label}</span>
      <span className="ui-mono first-run-folder-path" data-tip={path} aria-description={path}>
        {shortPath(path)}
      </span>
      <span className="first-run-folder-disk">
        {disk && (
          <Meter
            max={disk.totalBytes}
            label="磁盘"
            valueText={`剩余 ${bytes(disk.freeBytes)}`}
            segments={[{ value: disk.totalBytes - disk.freeBytes, tone: diskTone(disk) }]}
          />
        )}
      </span>
      <button className="link" aria-label={moveLabel} onClick={move}>
        改位置
      </button>
    </>
  )
}

/**
 * Where pictures and models go, with the space left on each one's disk, asked once before anything is downloaded;
 * `movedModels` hears where new models go once the user moved them, and `movedProjects` that the projects moved.
 */
export function Folders({
  store,
  lookup,
  movedModels,
  movedProjects,
}: {
  store: Store
  lookup: Lookup
  movedModels(dir: string): void
  movedProjects(): void
}) {
  const app = useStore(store, (s) => s.app)
  const known = lookup && !(lookup instanceof Error) ? lookup : undefined
  const disk = known?.disk
  const moveProjects = async () => {
    const dir = await act.moveProjects()
    if (!dir) return
    store.set({ app: { ...app, projects: dir } })
    movedProjects()
  }
  return (
    <div className="first-run-folders">
      <FolderRow
        label="项目位置"
        path={app.projects}
        disk={known?.projectsDisk}
        moveLabel="改图片和项目的位置"
        move={() => void moveProjects().catch(act.failed)}
      />
      {disk && (
        <FolderRow
          label="模型位置"
          path={disk.path}
          disk={disk}
          moveLabel="改模型的位置"
          move={() => void act.models.downloadInto().then((dir) => dir && movedModels(dir))}
        />
      )}
    </div>
  )
}
