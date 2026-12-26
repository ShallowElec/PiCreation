/** The row an engine build, model file or node pack a backend offers appears as, alike in 引擎与平台 and in Models. */
import type { ReactNode } from 'react'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import type { LibraryItem } from '@picreation/plugin-api'
import * as act from '../../actions'
import { IconMenu } from '../../canvas/controls'
import { Chip, Stat, Status, Unavailable, type Tone } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { bytes, timeLeft } from './primitives'
import { ASKED } from './SiteFinder'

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
  downloadTo,
  short,
  recommended = item.recommended,
  comparison,
  alternative,
  member,
  removes = false,
}: {
  item: LibraryItem
  backend: string
  downloadTo?: (close: () => void) => ReactNode
  short?: number | undefined
  recommended?: boolean | undefined
  /** Keep the jump target here, but put the download controls in the comparison while it is open. */
  comparison?: { toggle(): void; panel: ReactNode; inPanel: boolean } | undefined
  /** The comparison supplies its own name, evidence and remaining download, not the full file size. */
  alternative?: ReactNode
  member?: { asks: boolean; asked?: 'waiting' | 'declined' | undefined } | undefined
  removes?: boolean
}) {
  const lib = act.library
  const progress = item.progress
  const pack = item.kind === 'node'
  const states = pack ? PACK_STATE : LIBRARY_STATE
  const removable = (item.kind === 'engine' || pack) && (item.state === 'installed' || item.state === 'update')
  const downloading = item.state === 'downloading'
  const fraction = progress?.fraction ?? 0
  // A speed of 0 is a stall, not a speed: it is left out, as before any is measured.
  const speed = (downloading && !item.paused && progress?.bytesPerSecond) || undefined
  const eta = downloading && !item.paused ? progress?.etaSeconds : undefined
  const resume = downloading && item.paused && item.kind === 'model'
  const action = resume ? '继续' : item.state === 'available' && pack ? '安装' : NEXT[item.state]
  const download =
    !member &&
    !comparison?.inPanel &&
    action &&
    (item.state === 'available' && downloadTo ? (
      <IconMenu label="下载">{downloadTo}</IconMenu>
    ) : short !== undefined && item.state !== 'update' ? (
      <Unavailable look="link" reason="room" why={`还差 ${bytes(short)}`}>
        {action}
      </Unavailable>
    ) : (
      <button className="link" onClick={() => void lib.download(item.id, backend)}>
        {action}
      </button>
    ))
  return (
    <li
      className={`library-item ${item.state}`}
      data-setting={item.kind === 'model' && !alternative ? itemOffered(backend, item.id) : undefined}
    >
      <div className="library-text">
        {alternative ?? (
          <span className="library-name">
            {item.name}
            {item.active && <Status tone="ok">使用中</Status>}
            {recommended && !item.active && !comparison?.inPanel && <Chip>推荐</Chip>}
          </span>
        )}
        {removes ? null : downloading && !pack ? (
          <Meter
            value={fraction}
            progress
            label={item.paused ? '已暂停' : states.downloading}
            valueText={`${Math.round(fraction * 100)}%`}
          />
        ) : (
          <span className="library-state">
            {member?.asked === 'waiting' ? (
              <Status tone="warn">等待批准</Status>
            ) : member?.asked === 'declined' ? (
              <Status tone="danger">已拒绝</Status>
            ) : (
              <Status
                tone={STATE_TONE[item.state]}
                tip={item.state === 'failed' && item.problem ? `${states.failed}：${item.problem}` : undefined}
              >
                {states[item.state]}
              </Status>
            )}
          </span>
        )}
        {!alternative && item.note && (
          <small data-tip={item.tip} aria-description={item.tip}>
            {item.note}
          </small>
        )}
        {((!alternative && item.size !== undefined) || speed !== undefined || eta !== undefined) && (
          <span className="library-facts">
            {!alternative && item.size !== undefined && (
              <Stat label="大小" mono>
                {bytes(item.size)}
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
        {comparison && (
          <button className="link quiet-link model-compare" aria-expanded={!!comparison.panel} onClick={comparison.toggle}>
            比较本机方案
          </button>
        )}
        {member ? (
          !comparison?.inPanel &&
          item.state in NEXT &&
          member.asked !== 'waiting' && (
            <button
              className="link"
              {...(member.asks && { 'data-tip': ASKED, 'aria-description': ASKED })}
              onClick={() => void lib.request(item.id, backend, member.asks)}
            >
              {item.state === 'available' && member.asks ? '请求下载' : NEXT[item.state]}
            </button>
          )
        ) : (
          <>
            {download}
            {!comparison?.inPanel && downloading && !pack && (
              <button className="link" onClick={() => void lib.cancel(item.id, backend)}>
                取消
              </button>
            )}
            {removable && !pack && !item.active && (
              <button className="link" onClick={() => void lib.use(item.id, backend)}>
                使用
              </button>
            )}
            {(removable || removes) && (
              <button className="link quiet-link" onClick={() => void lib.remove(item.id, backend)}>
                {removes ? '移除' : '删除'}
              </button>
            )}
          </>
        )}
      </span>
      {comparison?.panel}
    </li>
  )
}
