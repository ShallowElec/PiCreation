/** The plugins' Python environments in 引擎与平台: where each stands, and what can be done to it now. */
import { useState, type ReactNode } from 'react'
import type { EnvInfo, PluginInfo } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { Again, Close, Download, IconButton, Trash, Undo } from '../../icons'
import { Chip } from '../../ui/labels'
import { Meter } from '../../ui/meters'

function said(env: EnvInfo): string {
  switch (env.state) {
    case 'absent':
      return '未安装'
    case 'installing':
      return '安装中'
    case 'ready':
      return '可用'
    case 'outdated':
      return '可更新'
    case 'failed':
      return ['失败', env.problem].filter(Boolean).join('：')
  }
}

/**
 * One environment. An install only runs alone, so it offers only cancelling; something on disk (in use, outdated or
 * kept from before) can be deleted; rollback needs the previous one kept.
 */
function EnvRow({ env, plugin }: { env: EnvInfo; plugin: string | undefined }) {
  const [removing, setRemoving] = useState(false)
  const { state, previous } = env
  const button = (label: string, icon: ReactNode, run: (e: EnvInfo) => unknown) => (
    <IconButton small label={label} onClick={() => void run(env)}>
      {icon}
    </IconButton>
  )
  const onDisk = state === 'ready' || state === 'outdated' || (previous && state !== 'installing')
  return (
    <li className={`library-item ${state}`}>
      <div className="library-text">
        <span className="library-name">
          {env.name}
          {plugin && <Chip>{plugin}</Chip>}
        </span>
        {env.note && <small>{env.note}</small>}
        <small className={state === 'failed' ? 'bad' : ''}>{said(env)}</small>
        {state === 'installing' && (
          <Meter
            value={env.progress?.fraction ?? 0}
            progress
            label={env.progress?.phase ?? '安装进度'}
            valueText={`${Math.round((env.progress?.fraction ?? 0) * 100)}%`}
          />
        )}
      </div>
      <span className="links">
        {state === 'absent' && button('安装', <Download />, act.envs.install)}
        {state === 'outdated' && button('更新', <Download />, act.envs.install)}
        {state === 'installing' && button('取消', <Close size={16} />, act.envs.cancel)}
        {(state === 'ready' || state === 'failed') && button('修复', <Again />, act.envs.repair)}
        {previous && state !== 'installing' && button('回滚到上一个版本', <Undo />, act.envs.rollback)}
        {onDisk &&
          (removing ? (
            <>
              <button className="link bad" onClick={() => void act.envs.remove(env).then(() => setRemoving(false))}>
                确认删除
              </button>
              <button className="link quiet-link" onClick={() => setRemoving(false)}>
                取消
              </button>
            </>
          ) : (
            button('删除', <Trash />, () => setRemoving(true))
          ))}
      </span>
    </li>
  )
}

/**
 * Rows of the environments `envs`, each with the name of its plugin among `plugins`, left out where the rows stand
 * under that plugin's engine.
 */
export function EnvRows({ envs, plugins }: { envs: EnvInfo[]; plugins?: PluginInfo[] }) {
  const nameOf = (id: string) => plugins && (plugins.find((p) => p.id === id)?.name ?? id)
  // Keyed by its state too, so that a change of state starts the row afresh: the row of a removed environment stays
  // (absent), and a delete confirm armed before must not still be armed once it is installed again.
  return envs.map((e) => <EnvRow key={`${e.plugin}/${e.id}/${e.state}/${e.previous}`} env={e} plugin={nameOf(e.plugin)} />)
}
