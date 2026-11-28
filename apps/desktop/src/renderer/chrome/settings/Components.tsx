import type { ComponentInfo } from '@picreation/kernel/shared/api'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import * as act from '../../actions'
import { useStore, type Store } from '../../store'
import { Stat } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { EnvRows } from './EnvRows'
import { GpuPanel } from './GpuPanel'
import { bytes, Foot, Group } from './primitives'

/** One runtime the app provides: whether this machine has it, the one the app downloaded, or neither, and what to do. */
function ComponentRow({ c }: { c: ComponentInfo }) {
  const progress = c.progress
  const downloading = c.state === 'downloading'
  const fraction = progress?.fraction ?? 0
  // A speed of 0 is a stall, not a speed: it is left out, as before any is measured.
  const speed = (downloading && progress?.bytesPerSecond) || undefined
  const onDisk = c.state === 'system' || c.state === 'installed' || c.state === 'update'
  const said =
    c.state === 'system'
      ? '本机已安装'
      : c.state === 'installed'
        ? '已下载'
        : c.state === 'update'
          ? `可更新至 ${c.latest}`
          : c.state === 'failed'
            ? `安装失败：${c.problem ?? ''}`
            : c.state === 'unavailable'
              ? `不可用：${c.problem ?? ''}`
              : c.problem
                ? `检查失败：${c.problem}`
                : '未安装，需要时自动下载'
  const size = c.state === 'missing' && !c.problem ? c.size : undefined
  return (
    <li className={`library-item ${c.state}`}>
      <div className="library-text">
        <span className="library-name">{c.name}</span>
        <small>{c.purpose}</small>
        {c.licence && <small>{c.licence}</small>}
        {downloading ? (
          <Meter value={fraction} progress label="正在下载" valueText={`${Math.round(fraction * 100)}%`} />
        ) : (
          <small className={c.state === 'failed' || (c.state === 'missing' && c.problem) ? 'bad' : ''}>{said}</small>
        )}
        {((onDisk && (c.version || c.path)) || size !== undefined || speed !== undefined) && (
          <span className="library-facts">
            {onDisk && c.version && (
              <Stat label="版本" mono>
                v{c.version}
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
        {(c.state === 'installed' || c.state === 'update') && (
          <button className="link quiet-link" onClick={() => void act.components.remove(c.id)}>
            删除
          </button>
        )}
      </span>
    </li>
  )
}

/**
 * What the local runtimes run on: who holds the GPU, the Python environments plugins declare, the runtimes the app
 * provides in three groups, tools for Python, for video and NVIDIA's CUDA libraries, and then those of each plugin
 * under its name.
 */
export function ComponentList({ store }: { store: Store }) {
  const components = useStore(store, (s) => s.components)
  const gpu = useStore(store, (s) => s.gpu)
  const envs = useStore(store, (s) => s.envs)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const app = components.filter((c) => c.owner === APP)
  const owners = [...new Set(components.map((c) => c.owner))].filter((owner) => owner !== APP)
  const groups = [
    { label: 'Python 工具', list: app.filter((c) => c.id === 'uv' || c.id === 'python') },
    { label: '视频工具', list: app.filter((c) => c.id === 'ffmpeg') },
    { label: 'CUDA 库', list: app.filter((c) => c.id.startsWith('cuda') || c.id.startsWith('cudnn')) },
    ...owners.map((owner) => ({
      label: `插件「${plugins.find((p) => p.id === owner)?.name ?? owner}」`,
      list: components.filter((c) => c.owner === owner),
    })),
  ]
  return (
    <>
      <GpuPanel gpu={gpu} />
      <EnvRows envs={envs} plugins={plugins} />
      {groups.map(
        (g) =>
          g.list.length > 0 && (
            <Group key={g.label} title={g.label}>
              <ul className="library">
                {g.list.map((c) => (
                  <ComponentRow key={c.id} c={c} />
                ))}
              </ul>
            </Group>
          ),
      )}
      <Foot>
        <button className="link" onClick={() => void act.components.check()}>
          重新检查
        </button>
      </Foot>
    </>
  )
}
