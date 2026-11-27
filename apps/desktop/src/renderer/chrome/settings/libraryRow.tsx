/** The row an engine build, model file or node pack the backend offers appears as, alike in Engine and in Models. */
import type { LibraryItem } from '@picreation/plugin-api'
import * as act from '../../actions'
import { bytes } from './primitives'

const LIBRARY_STATE: Record<LibraryItem['state'], string> = {
  available: '未安装',
  downloading: '下载中',
  installed: '已安装',
  update: '可更新',
  failed: '下载失败',
}
/** A node pack is code the engine loads: it is installed, and its install is one step that cannot be called off. */
const PACK_STATE: Record<LibraryItem['state'], string> = { ...LIBRARY_STATE, downloading: '安装中', failed: '安装失败' }

/**
 * One engine build, model file or node pack the backend can fetch: what it is, where it stands, and the one thing to do next. A
 * downloaded model is deleted from the model library's list, which holds it.
 */
export function LibraryRow({ item }: { item: LibraryItem }) {
  const lib = act.library
  const progress = item.progress
  const pack = item.kind === 'node'
  const states = pack ? PACK_STATE : LIBRARY_STATE
  const removable = (item.kind === 'engine' || pack) && (item.state === 'installed' || item.state === 'update')
  return (
    <li className={`library-item ${item.state}`}>
      <div className="library-text">
        <span className="library-name">
          {item.name}
          {item.active && <span className="badge on">使用中</span>}
          {item.recommended && !item.active && <span className="badge">推荐</span>}
        </span>
        <small>
          {item.state === 'downloading' && progress
            ? [
                `下载中 ${Math.round(progress.fraction * 100)}%`,
                progress.bytesPerSecond ? `${bytes(progress.bytesPerSecond)}/s` : '',
                progress.etaSeconds !== undefined ? `剩余约 ${Math.ceil(progress.etaSeconds)} 秒` : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : item.state === 'failed'
              ? [states.failed, item.problem].filter(Boolean).join('：')
              : [states[item.state], item.note, bytes(item.size)].filter(Boolean).join(' · ')}
        </small>
        {item.state === 'downloading' && !pack && (
          <span className="library-bar">
            <span style={{ width: `${(progress?.fraction ?? 0) * 100}%` }} />
          </span>
        )}
      </div>
      <span className="links">
        {item.state === 'available' && (
          <button className="link" onClick={() => void lib.download(item.id)}>
            {pack ? '安装' : '下载'}
          </button>
        )}
        {item.state === 'failed' && (
          <button className="link" onClick={() => void lib.download(item.id)}>
            重试
          </button>
        )}
        {item.state === 'update' && (
          <button className="link" onClick={() => void lib.download(item.id)}>
            更新
          </button>
        )}
        {item.state === 'downloading' && !pack && (
          <button className="link" onClick={() => void lib.cancel(item.id)}>
            取消
          </button>
        )}
        {item.kind === 'engine' && (item.state === 'installed' || item.state === 'update') && !item.active && (
          <button className="link" onClick={() => void lib.use(item.id)}>
            使用
          </button>
        )}
        {removable && (
          <button className="link quiet-link" onClick={() => void lib.remove(item.id)}>
            删除
          </button>
        )}
      </span>
    </li>
  )
}
