/** The plugins' Python environments in 引擎与平台: where each stands, and what can be done to it now. */
import { useState, type ReactNode } from 'react'
import type { EnvInfo, PluginInfo } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { Again, Close, Download, IconButton, Trash, Undo } from '../../icons'
import { BLOCKED, Chip, FailureDetails, Status, type Tone } from '../../ui/labels'
import { Meter } from '../../ui/meters'

/** How an environment stands, as its dot's colour, here and on its engine's card. */
export const ENV_TONE: Record<EnvInfo['state'], Tone> = {
  ready: 'ok',
  installing: 'info',
  outdated: 'warn',
  failed: 'danger',
  absent: 'neutral',
}

const ENV_WORD: Record<EnvInfo['state'], string> = {
  absent: BLOCKED.uninstalled,
  installing: '安装中',
  ready: '可用',
  outdated: '可更新',
  failed: '安装失败',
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
          <Status tone={ENV_TONE[state]}>{ENV_WORD[state]}</Status>
        </span>
        {env.note && <small>{env.note}</small>}
        {state === 'failed' && env.problem && <small className="bad">{env.problem}</small>}
        {state === 'failed' && env.details && <FailureDetails text={env.details} />}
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
