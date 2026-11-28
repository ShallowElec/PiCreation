/**
 * The first run's three ways to start, each a card under its star: a platform with a key pasted, a plan that
 * downloads an engine and a model fitted to this GPU, and what other tools left on this machine, shared in place.
 */
import { useState, type ReactNode } from 'react'
import type { BackendInfo, CredentialInfo } from '@picreation/kernel/shared/api'
import type { FirstRunInfo, StarterPlan } from '@picreation/kernel/shared/firstRun'
import * as act from '../actions'
import { api } from '../bridge'
import { bytes, timeLeft } from '../chrome/settings/primitives'
import { placeAt } from '../places/places'
import { useStore, type Store } from '../store'
import { Chip, CountBadge, Stat, Status } from '../ui/labels'
import { Meter } from '../ui/meters'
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

/** A field for a platform's key: pasting one saves it, as does Enter; the platform's state then says whether it took. */
function KeyField({ platform, credential }: { platform: string; credential: CredentialInfo }) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const save = (value: string) => {
    if (!value.trim() || saving) return
    setSaving(true)
    void api
      .saveCredential(credential.plugin, credential.key, value.trim())
      .then(() => setDraft(''), act.failed)
      .finally(() => setSaving(false))
  }
  return (
    <span className="first-run-key">
      <input
        type={credential.type === 'secret' ? 'password' : 'text'}
        value={draft}
        aria-label={`${platform}的${credential.title}`}
        placeholder={`粘贴${credential.title}`}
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
          {shown.map((b) => {
            // The key asked for is the one the kernel names as missing; a platform may also take optional fields.
            const credential = b.missing && plugins.find((p) => p.id === b.plugin)?.credentials.find((c) => c.title === b.missing)
            return (
              <li key={b.id} className="first-run-row">
                <span className="first-run-name">{b.name}</span>
                {credential ? (
                  <KeyField platform={b.name} credential={credential} />
                ) : b.ready ? (
                  <Status tone="ok">可以使用</Status>
                ) : (
                  <Status tone="warn">暂时不可用</Status>
                )}
              </li>
            )
          })}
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

/** The plan as the page shows it: what is left to download of it, the engine left out once its environment is built. */
function partsOf(plan: StarterPlan, engineReady: boolean) {
  return [
    ...(engineReady ? [] : [{ key: 'engine', name: plan.engine.name, note: '引擎', bytes: plan.engine.bytes }]),
    { key: 'model', name: plan.model.name, note: '含全部配件', bytes: plan.model.bytes },
  ]
}

const GiB = 2 ** 30

export function LocalPath({ store, lookup }: { store: Store; lookup: Lookup }) {
  const info = useStore(store, (s) => s.backend)
  const devices = useStore(store, (s) => s.gpu.devices)
  const envs = useStore(store, (s) => s.envs)
  const net = useStore(store, (s) => s.downloads)
  const [chosen, setChosen] = useState<string | null>(null)
  const [others, setOthers] = useState(false)
  const [starting, setStarting] = useState(false)
  const ready = runnableBy(info, 'local').length
  const gpu = [...devices].sort((a, b) => b.totalBytes - a.totalBytes)[0]
  const plans = lookup instanceof Error || !lookup ? [] : lookup.plans
  const plan = plans.find((p) => p.id === chosen) ?? plans[0]
  const env = plan && envs.find((e) => e.plugin === plan.engine.plugin && e.id === plan.engine.env)
  const downloading = net.downloads.some((d) => d.state === 'running' || d.state === 'queued') || env?.state === 'installing'
  const parts = plan ? partsOf(plan, env?.state === 'ready') : []
  const total = parts.reduce((sum, p) => sum + p.bytes, 0)
  // The model comes from Hugging Face, through the mirror the download service picks for it now.
  const upstream = net.upstreams.find((u) => u.id === 'huggingface')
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
    body = <p className="first-run-note">{gpu ? '这块显卡的显存不够运行推荐的方案，可以用云端。' : '没有找到 NVIDIA 显卡，可以用云端。'}</p>
  else
    body = (
      <>
        <ul className="first-run-parts">
          {parts.map((p) => (
            <li key={p.key}>
              <span className="first-run-name">{p.name}</span>
              <Chip>{p.note}</Chip>
              <span className="ui-mono">{bytes(p.bytes)}</span>
            </li>
          ))}
        </ul>
        <div className="first-run-stats">
          <Stat label="共" mono>
            {bytes(total)}
          </Stat>
          {source?.bytesPerSecond ? (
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
        {lookup.disk.freeBytes < total && <Status tone="warn">模型所在的磁盘只剩 {bytes(lookup.disk.freeBytes)}</Status>}
        {downloading ? (
          <span className="first-run-actions">
            <Status tone="info">下载中</Status>
            <button className="link" onClick={() => store.set({ place: placeAt('downloads') })}>
              查看下载
            </button>
          </span>
        ) : (
          <button className="pill primary first-run-go" disabled={starting} onClick={() => start(plan.id)}>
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
            {plans.map((p) => (
              <li key={p.id}>
                <button
                  className="first-run-row first-run-plan"
                  role="radio"
                  aria-checked={p.id === plan.id}
                  onClick={() => setChosen(p.id)}
                >
                  <span className="first-run-name">{p.model.name}</span>
                  <Chip>{p.vramGb} GB 显存起</Chip>
                  <span className="ui-mono">{bytes(p.engine.bytes + p.model.bytes)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </>
    )

  return (
    <Path name="在本机运行" tag="推荐" lit={ready > 0} line="下载引擎和一个适合这块显卡的模型，之后不用联网。">
      {gpu && (
        <span className="first-run-chips">
          <Chip>{gpu.name}</Chip>
          <Chip>{Math.round(gpu.totalBytes / GiB)} GB 显存</Chip>
        </span>
      )}
      {body}
    </Path>
  )
}

export function FoundPath({ store, lookup }: { store: Store; lookup: Lookup }) {
  const left = useStore(store, (s) => s.models.found)
  const local = useStore(store, (s) => runnableBy(s.backend, 'local').length > 0)
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set())
  const [used, setUsed] = useState(false)
  if (!lookup || lookup instanceof Error) return null
  // Folders already shared leave the library's list of finds.
  const found = lookup.found.filter((f) => left.some((l) => l.path === f.path))
  if (found.length === 0 && lookup.servers.length === 0) return null
  const picked = found.filter((f) => !unchecked.has(f.path)).map((f) => f.path)
  const toggle = (path: string) => {
    const next = new Set(unchecked)
    if (!next.delete(path)) next.add(path)
    setUnchecked(next)
  }
  return (
    <Path name="用已有的" lit={used && local} line="在这台电脑上找到了这些，原地使用，不复制文件。">
      <ul className="first-run-rows">
        {found.map((f) => (
          <li key={f.path}>
            <label className="first-run-row">
              <input type="checkbox" checked={!unchecked.has(f.path)} onChange={() => toggle(f.path)} />
              <span className="first-run-find">
                <span className="first-run-name">{f.tool}</span>
                <span className="ui-mono first-run-path-text">{f.path}</span>
              </span>
              {f.count > 0 ? <CountBadge count={f.count} /> : <Chip>空</Chip>}
            </label>
          </li>
        ))}
        {lookup.servers.map((s) => (
          <li key={s.url} className="first-run-row">
            <span className="first-run-find">
              <span className="first-run-name">{s.tool}</span>
              <span className="ui-mono first-run-path-text">{s.url}</span>
            </span>
            <Status tone="ok">正在运行</Status>
            {s.models !== undefined && <CountBadge count={s.models} />}
          </li>
        ))}
      </ul>
      {found.length > 0 && (
        <button
          className="pill first-run-go"
          disabled={picked.length === 0}
          onClick={() => void act.models.import(picked).then(() => setUsed(true))}
        >
          使用选中的
        </button>
      )}
    </Path>
  )
}

/** Where pictures and models go, with the space left there, asked once before anything is downloaded. */
export function Folders({ store, lookup }: { store: Store; lookup: Lookup }) {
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
          <span className="first-run-space">
            <Meter value={disk.totalBytes - disk.freeBytes} max={disk.totalBytes} label="剩余空间" valueText={bytes(disk.freeBytes)} />
          </span>
        </>
      )}
    </div>
  )
}
