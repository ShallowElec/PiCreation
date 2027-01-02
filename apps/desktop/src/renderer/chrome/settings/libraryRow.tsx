/** The row an engine build, model file or node pack a backend offers appears as, alike in 引擎与平台 and in Models. */
import { useState, type ReactNode } from 'react'
import type { EnvInfo } from '@picreation/kernel/shared/api'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import { KernelError } from '@picreation/kernel/shared/rpc'
import type { LibraryItem } from '@picreation/plugin-api'
import * as act from '../../actions'
import { safeLink } from '../../ask/asks'
import { IconMenu } from '../../canvas/controls'
import { Said } from '../../said'
import type { Store } from '../../store'
import { Chip, Stat, Status, Unavailable, type Tone } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { bytes, timeLeft } from './primitives'
import { SettingsText } from './sections'
import { ASKED } from './SiteFinder'
import './libraryRow.css'

const LIBRARY_STATE: Record<LibraryItem['state'], string> = {
  available: '未安装',
  downloading: '下载中',
  installed: '已安装',
  update: '可更新',
  failed: '失败',
}
/** A node pack is code the engine loads: it is installed, and its install is one step that cannot be called off. */
const PACK_STATE: Record<LibraryItem['state'], string> = { ...LIBRARY_STATE, downloading: '安装中', failed: '安装失败' }
/** What is done next to an item in each state that has one, as its link says it. */
const NEXT: Partial<Record<LibraryItem['state'], string>> = { available: '下载', failed: '重试', update: '更新' }
const STATE_TONE: Record<LibraryItem['state'], Tone> = {
  available: 'neutral',
  downloading: 'info',
  installed: 'ok',
  update: 'accent',
  failed: 'danger',
}

/** The publisher's terms remain available after installation. Only the host asks for and records permission. */
export function ModelLicence({ licence }: { licence: NonNullable<LibraryItem['licence']> }) {
  const { name, commercial, terms, url } = licence
  const source = url && safeLink(url)
  return (
    <div className="model-licence">
      <span>
        许可：{name}
        {!commercial && <strong>{terms ? '（商用受限）' : '（非商用）'}</strong>}
      </span>
      {source && (
        <a className="link quiet-link" href={source} target="_blank" rel="noreferrer">
          来源与许可
        </a>
      )}
      {terms && (
        <details>
          <summary>使用条件</summary>
          <p>{terms}</p>
        </details>
      )}
    </div>
  )
}

/** A failed update leaves the previous version installed. Only a build that failed to start needs activation rather than a download. */
export function retryFor(item: LibraryItem): 'download' | 'use' | undefined {
  if (item.state === 'failed') return 'download'
  if (!item.problem && !item.detail) return
  if (item.state === 'update') return 'download'
  if (item.state === 'installed' && item.kind === 'engine') return 'use'
}

/**
 * One engine build, model file or node pack backend `backend` can fetch: what it is, where
 * it stands, and the one thing to do next. A downloaded model is deleted from the model library's list, which holds it.
 * With `downloadTo`, 下载 opens the menu it draws, of the places to download to, rather than starting at once. Without
 * it, `short` is how much room this machine's disk lacks for the download: 下载 is greyed with 空间不足, as it would only
 * fill the disk and fail. `recommended` tags it 推荐, by default where its backend recommends it. On the page of a
 * `member` of a server, whose owner manages the library, what it would do next downloads it, as a request to the owner
 * when `asks` (请求下载), and nothing else is done to it; one `asked` already reads 等待批准 with nothing to do until the
 * owner decides, or 已拒绝, which may be asked again. One the backend `removes` is a model it holds itself, which the model
 * library's list does not: the row says no state, and 移除 deletes it.
 */
export function LibraryRow({
  item,
  backend,
  store,
  summary = false,
  downloadTo,
  short,
  recommended = item.recommended,
  facts,
  comparison,
  alternative,
  member,
  removes = false,
  environment,
  unavailable,
  tool,
}: {
  item: LibraryItem
  backend: string
  store?: Store
  environment?: EnvInfo | undefined
  unavailable?: string | undefined
  /** In the toolbox, the same action installs locally; the model name still opens the full library. */
  tool?: { name: string; open?(): void }
  /** The collapsed engine card shows only what failed and how to recover it. */
  summary?: boolean
  downloadTo?: (close: () => void) => ReactNode
  short?: number | undefined
  recommended?: boolean | undefined
  facts?: { toggle(): void; panel: ReactNode } | undefined
  /** Keep the jump target here, but put the download controls in the comparison while it is open. */
  comparison?: { toggle(): void; panel: ReactNode; inPanel: boolean } | undefined
  /** The comparison supplies its own name, evidence and remaining download, not the full file size. */
  alternative?: ReactNode
  member?: { asks: boolean; asked?: 'waiting' | 'declined' | undefined } | undefined
  removes?: boolean
}) {
  const lib = act.library
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<{ message: string; refused: boolean }>()
  // A toast outside a native dialog is inert. Keep refusals next to the action, not in the transfer's failure state.
  const send = (method: 'download' | 'cancel') => {
    if (item.kind !== 'model') return void lib[method](item.id, backend)
    setPending(true)
    setNotice(undefined)
    void lib[method](item.id, backend, (error) => {
      setNotice({ message: act.wordsOf(error).message, refused: error instanceof KernelError && error.code === 'refused' })
    }).finally(() => setPending(false))
  }
  const installing = environment?.state === 'installing'
  const progress = item.progress
  const pack = item.kind === 'node'
  const states = pack ? PACK_STATE : LIBRARY_STATE
  const removable = !summary && (item.kind === 'engine' || pack) && (item.state === 'installed' || item.state === 'update')
  const downloading = item.state === 'downloading'
  const retry = retryFor(item)
  const retained = retry && item.state === 'update'
  const state = retained ? '更新失败' : retry === 'use' ? '启用失败' : retry && item.kind === 'engine' ? '安装失败' : states[item.state]
  // An open comparison already names the failure in the alternative's own facts.
  const explain = !comparison?.inPanel && !member?.asked && !downloading
  const problem = explain && !alternative && item.problem !== state ? item.problem : undefined
  const detail = explain && item.detail !== item.problem ? item.detail : undefined
  const size = !alternative && !summary && item.size ? item.size : undefined
  const needsEnv = environment && environment.state !== 'ready'
  const fraction = (installing ? environment.progress?.fraction : progress?.fraction) ?? 0
  // A speed of 0 is a stall, not a speed: it is left out, as before any is measured.
  const speed = (downloading && !item.paused && progress?.bytesPerSecond) || undefined
  const eta = downloading && !item.paused ? progress?.etaSeconds : undefined
  const resume = downloading && item.paused && !pack
  const first = tool ? '一键安装' : pack || item.setup ? '安装' : NEXT.available
  const action = resume ? '继续' : retry ? '重试' : item.state === 'available' ? first : NEXT[item.state]
  const label = tool && action ? `${action}${tool.name}` : undefined
  const download =
    !member &&
    !comparison?.inPanel &&
    action &&
    !unavailable &&
    (item.state === 'available' && downloadTo ? (
      <IconMenu label="下载">{downloadTo}</IconMenu>
    ) : short !== undefined && item.state !== 'update' && retry !== 'use' ? (
      <Unavailable look="link" reason="room" why={`还差 ${bytes(short)}`} {...(label && { label })}>
        {action}
      </Unavailable>
    ) : (
      <button
        type="button"
        className={tool ? 'btn' : 'link'}
        disabled={pending}
        aria-label={label}
        data-studio-backend={tool && backend}
        data-studio-install={tool && item.id}
        onClick={() => (retry === 'use' ? void lib.use(item.id, backend) : send('download'))}
      >
        {pending ? '正在准备…' : action}
      </button>
    ))
  return (
    <li
      className={`library-item ${item.state}${retry || problem || detail ? ' library-issue' : ''}`}
      aria-label={retry ? item.name : undefined}
      data-setting={item.kind === 'model' && !alternative ? itemOffered(backend, item.id) : undefined}
    >
      <div className="library-text">
        {alternative ?? (
          <span className="library-name">
            {tool && <strong>{tool.name}</strong>}
            {tool?.open ? (
              <button type="button" className="link" onClick={tool.open}>
                {item.name}
              </button>
            ) : (
              item.name
            )}
            {item.active && !retry && <Status tone="ok">使用中</Status>}
            {recommended && !item.active && !comparison?.inPanel && !summary && <Chip>推荐</Chip>}
          </span>
        )}
        {comparison?.inPanel || (removes && !retry && !downloading) ? null : downloading && !pack ? (
          <Meter
            value={fraction}
            progress
            label={item.paused ? '已暂停' : installing ? (environment.progress?.phase ?? '安装运行环境') : states.downloading}
            valueText={`${Math.round(fraction * 100)}%`}
          />
        ) : (
          <span className="library-state">
            {member?.asked === 'waiting' ? (
              <Status tone="warn">等待批准</Status>
            ) : member?.asked === 'declined' ? (
              <Status tone="danger">已拒绝</Status>
            ) : (
              <>
                <Status tone={retry ? 'danger' : STATE_TONE[item.state]}>{state}</Status>
                {retained && <small>{item.active ? '正在使用旧版' : '已保留旧版'}</small>}
              </>
            )}
          </span>
        )}
        {unavailable && <small className="library-blocked">{unavailable}</small>}
        {notice && (
          <small role={notice.refused ? 'status' : 'alert'} className={notice.refused ? undefined : 'bad'}>
            {notice.message}
          </small>
        )}
        {problem && <small className="bad">{store ? <SettingsText store={store} text={problem} /> : problem}</small>}
        {detail && <Said text={detail} />}
        {!summary && !alternative && item.note && item.note !== problem && (
          <small data-tip={item.tip} aria-description={item.tip}>
            {item.note}
          </small>
        )}
        {!summary && item.licence && <ModelLicence licence={item.licence} />}
        {(size !== undefined || needsEnv || speed !== undefined || eta !== undefined) && (
          <span className="library-facts">
            {size !== undefined && (
              <Stat label="大小" mono>
                {bytes(size)}
              </Stat>
            )}
            {needsEnv && (
              <Stat label="运行环境" mono>
                {environment.bytes ? `约 ${bytes(environment.bytes)}` : installing ? '安装中' : '一并安装'}
              </Stat>
            )}
            {speed !== undefined && (
              <Stat label="速度" mono>
                {bytes(speed)}/s
              </Stat>
            )}
            {eta !== undefined && (
              <Stat label="剩余" mono>
                约 {timeLeft(eta)}
              </Stat>
            )}
          </span>
        )}
      </div>
      <span className="links">
        {facts && (
          <button className="link quiet-link" aria-expanded={!!facts.panel} onClick={facts.toggle}>
            模型资料
          </button>
        )}
        {comparison && (
          <button className="link quiet-link model-compare" aria-expanded={!!comparison.panel} onClick={comparison.toggle}>
            比较本机方案
          </button>
        )}
        {member ? (
          !comparison?.inPanel &&
          !unavailable &&
          item.state in NEXT &&
          member.asked !== 'waiting' && (
            <button
              className="link"
              {...(member.asks && { 'data-tip': ASKED, 'aria-description': ASKED })}
              onClick={() => void lib.request(item.id, backend, member.asks)}
            >
              {item.state === 'available' && member.asks ? '请求下载' : action}
            </button>
          )
        ) : (
          <>
            {download}
            {!comparison?.inPanel && downloading && !pack && (
              <button type="button" className="link" aria-label={tool && `取消安装${tool.name}`} onClick={() => send('cancel')}>
                取消
              </button>
            )}
            {removable && !pack && !item.active && retry !== 'use' && (
              <button className="link" onClick={() => void lib.use(item.id, backend)}>
                {retained ? '使用旧版' : '使用'}
              </button>
            )}
            {(removable || (removes && !downloading)) && (
              <button className="link quiet-link" onClick={() => void lib.remove(item.id, backend)}>
                {removes ? '移除' : '删除'}
              </button>
            )}
          </>
        )}
      </span>
      {facts?.panel && <div className="model-options">{facts.panel}</div>}
      {comparison?.panel}
    </li>
  )
}
