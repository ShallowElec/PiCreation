/**
 * The runtimes of 引擎与平台: under each local engine the shared runtimes it uses, which its manifest names
 * (`backends[].components`) or its plugin provides, with its plugin's Python environments; and once, below the engines,
 * those no engine there uses, so that every one can still be downloaded or removed.
 */
import { useState } from 'react'
import type { BackendSummary, ComponentInfo, Contribution } from '@picreation/kernel/shared/api'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { localStart, type LocalStart } from '@picreation/kernel/shared/standing'
import * as act from '../../actions'
import { placeAt, type Where } from '../../places/places'
import { Said } from '../../said'
import { useStore, type State, type Store } from '../../store'
import { BLOCKED, blockedTip, Chip, Stat, Status, type Tone } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { EnvRows } from './EnvRows'
import { bytes, Foot, Group } from './primitives'

type Engine = Pick<BackendSummary, 'id' | 'plugin' | 'name' | 'ownName' | 'machine'>

/**
 * How a shared runtime stands, as its row's state: its dot, its word, and in the tip what the word is too short to say.
 * One that downloads shows its progress instead.
 */
function lookOf(c: ComponentInfo): { tone: Tone; word: string; tip?: string } | undefined {
  switch (c.state) {
    case 'bundled':
      return { tone: 'ok', word: '内置' }
    case 'system':
      return { tone: 'ok', word: '系统已安装' }
    case 'installed':
      return { tone: 'ok', word: '已下载' }
    case 'update':
      return { tone: 'warn', word: '可更新', tip: `可更新至 ${c.latest}` }
    case 'missing':
      return c.problem ? { tone: 'danger', word: '检查失败' } : { tone: 'neutral', word: BLOCKED.uninstalled }
    case 'failed':
      return { tone: 'danger', word: '安装失败' }
    case 'unavailable':
      return { tone: 'neutral', word: BLOCKED.unsupported, tip: blockedTip('unsupported', c.problem) }
    case 'downloading':
      return undefined
  }
}

/**
 * The engines of the machine the page manages, not in the cloud or on a remote machine, which has a card of its own: this
 * one's, or on a server's page the server's, which its kernel lists as `<id>@server` and acts on there.
 */
export function useOwnEngines(store: Store): BackendSummary[] {
  const machine = useOwnMachine(store)
  return useStore(store, (s) => s.backend.backends).filter((b) => !b.cloud && b.machine === machine)
}

/** The machine whose engines the page shows as its own: on a server's page, the server. */
const ownMachine = (state: State) => (state.server ? SERVER_MACHINE : undefined)
const useOwnMachine = (store: Store) => useStore(store, ownMachine)

/** The start recommended on the machine whose engines the page shows (`localStart`). */
export function useOwnStart(store: Store): LocalStart | undefined {
  const machine = useOwnMachine(store)
  return localStart(
    useStore(store, (s) => s.backend.backends),
    useStore(store, (s) => s.envs),
    machine,
  )
}

/**
 * Whether engine `b` uses runtime `c`: its plugin provides it, or its manifest names it among the backend's runtimes. A
 * machine's engine, such as the server's, is listed as `<id>@<machine>`, and its manifest names it by its id alone.
 */
export function uses(entries: readonly Contribution[], b: Engine, c: ComponentInfo): boolean {
  if (c.owner === b.plugin) return true
  const id = b.machine === undefined ? b.id : b.id.slice(0, -`@${b.machine}`.length)
  const declared = entries.find((e): e is Contribution<'backends'> => e.kind === 'backends' && e.plugin === b.plugin && e.id === id)
  return declared?.data.components?.includes(c.id) ?? false
}

/** Where the place shows runtime `id`: unfolded on the card of an engine that uses it, or below the cards. */
export function runtimeAt(state: State, id: string): Where {
  const { backend, components, contributions } = state
  const c = components.find((x) => x.id === id)
  const engine = c && backend.backends.find((b) => !b.cloud && b.machine === ownMachine(state) && uses(contributions.entries, b, c))
  return { ...placeAt('engine', engine?.plugin), setting: id }
}

/**
 * One shared runtime: whether it came with the app, is on this machine, was downloaded by the app or none of these, and
 * what to do. Removing one that `others`, the names of other engines, use too asks first and names them, as they lose it
 * as well.
 */
function ComponentRow({ store, c, others = [] }: { store: Store; c: ComponentInfo; others?: string[] }) {
  const found = useStore(store, (s) => s.place.setting === c.id)
  const [removing, setRemoving] = useState(false)
  const progress = c.progress
  const downloading = c.state === 'downloading'
  const fraction = progress?.fraction ?? 0
  // A speed of 0 is a stall, not a speed: it is left out, as before any is measured.
  const speed = (downloading && progress?.bytesPerSecond) || undefined
  const onDisk = c.state === 'bundled' || c.state === 'system' || c.state === 'installed' || c.state === 'update'
  const look = lookOf(c)
  // What went wrong is a sentence of its own under the row, not a tip: an error stays in sight.
  const problem = c.state === 'failed' || c.state === 'missing' ? c.problem : undefined
  const size = c.state === 'missing' && !c.problem ? c.size : undefined
  const disk = c.state === 'installed' || c.state === 'update' ? c.disk : undefined
  const remove = () => void act.components.remove(c.id).finally(() => setRemoving(false))
  return (
    <li className={`library-item ${c.state}`} data-setting={c.id} data-found={found || undefined}>
      <div className="library-text">
        <span className="library-name">
          {c.name}
          {c.cuda !== undefined && <Chip>CUDA {c.cuda}</Chip>}
          {look && (
            <Status tone={look.tone} tip={look.tip}>
              {look.word}
            </Status>
          )}
        </span>
        <small>{c.purpose}</small>
        {c.licence && <small>{c.licence}</small>}
        {downloading && <Meter value={fraction} progress label="下载中" valueText={`${Math.round(fraction * 100)}%`} />}
        {problem && <small className="bad">{problem}</small>}
        {problem && c.detail && <Said text={c.detail} />}
        {((onDisk && (c.version || c.path)) || size !== undefined || disk !== undefined || speed !== undefined) && (
          <span className="library-facts">
            {onDisk && c.version && (
              <Stat label="版本" mono>
                v{c.version}
              </Stat>
            )}
            {disk !== undefined && (
              <Stat label="占用" mono>
                {bytes(disk)}
              </Stat>
            )}
            {onDisk && c.path && <Stat label="位置">{c.path}</Stat>}
            {size !== undefined && (
              <Stat label="大小" mono>
                {bytes(size)}
              </Stat>
            )}
            {speed !== undefined && (
              <Stat label="速度" mono>
                {bytes(speed)}/s
              </Stat>
            )}
          </span>
        )}
        {removing && <small className="bad">{others.map((name) => `「${name}」`).join('')}也在用它，删除后用到时会重新下载。</small>}
      </div>
      <span className="links">
        {c.link && c.state === 'unavailable' && (
          <a className="link" href={c.link} target="_blank" rel="noreferrer">
            更新驱动程序
          </a>
        )}
        {(c.state === 'missing' || c.state === 'failed') && (
          <button className="link" onClick={() => void act.components.install(c.id)}>
            {c.state === 'failed' ? '重试' : '下载'}
          </button>
        )}
        {c.state === 'update' && (
          <button className="link" onClick={() => void act.components.install(c.id)}>
            更新
          </button>
        )}
        {(c.state === 'installed' || c.state === 'update') &&
          (removing ? (
            <>
              <button className="link bad" onClick={remove}>
                确认删除
              </button>
              <button className="link quiet-link" onClick={() => setRemoving(false)}>
                取消
              </button>
            </>
          ) : (
            <button className="link quiet-link" onClick={() => (others.length ? setRemoving(true) : remove())}>
              删除
            </button>
          ))}
      </span>
    </li>
  )
}

/** Asks every runtime's source for a newer version and looks on the machine again. */
const Recheck = () => (
  <Foot>
    <button className="link" onClick={() => void act.components.check()}>
      重新检查
    </button>
  </Foot>
)

/** What engine `b` runs on, as its card unfolds it: its plugin's Python environments, then the shared runtimes it uses. */
export function EngineRuntimes({ store, b }: { store: Store; b: Engine }) {
  const entries = useStore(store, (s) => s.contributions.entries)
  const components = useStore(store, (s) => s.components)
  const envs = useStore(store, (s) => s.envs).filter((e) => e.plugin === b.plugin)
  const engines = useOwnEngines(store)
  const others = (c: ComponentInfo) => engines.filter((o) => o.id !== b.id && uses(entries, o, c)).map((o) => o.ownName ?? o.name)
  return (
    <Group title="运行环境" note="应用内置的优先，其次用系统里已装的，缺少时才下载；几个引擎共用的只下载一份。">
      <ul className="library">
        <EnvRows envs={envs} />
        {components
          .filter((c) => uses(entries, b, c))
          .map((c) => (
            <ComponentRow key={c.id} store={store} c={c} others={others(c)} />
          ))}
      </ul>
      <Recheck />
    </Group>
  )
}

/**
 * The runtimes no engine on this machine uses, such as those of a plugin with edit steps only, or of a plugin turned
 * off, whose environments can still be removed.
 */
export function OtherRuntimes({ store }: { store: Store }) {
  const entries = useStore(store, (s) => s.contributions.entries)
  const engines = useOwnEngines(store)
  const components = useStore(store, (s) => s.components).filter((c) => !engines.some((b) => uses(entries, b, c)))
  const envs = useStore(store, (s) => s.envs).filter((e) => !engines.some((b) => b.plugin === e.plugin))
  const plugins = useStore(store, (s) => s.plugins.plugins)
  if (!components.length && !envs.length) return null
  return (
    <Group title="其他运行环境" note="没有引擎使用的运行环境，由插件按需使用。">
      <ul className="library">
        <EnvRows envs={envs} plugins={plugins} />
        {components.map((c) => (
          <ComponentRow key={c.id} store={store} c={c} />
        ))}
      </ul>
      <Recheck />
    </Group>
  )
}
