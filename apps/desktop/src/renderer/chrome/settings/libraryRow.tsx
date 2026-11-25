/** The row an engine build or model file the backend offers appears as, alike in Engine and in Models. */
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

/**
 * One engine build or model file the backend can fetch: what it is, where it stands, and the one thing to do next. A
 * downloaded model is deleted from the model library's list, which holds it.
 */
export function LibraryRow({ item }: { item: LibraryItem }) {
  const lib = act.library
  const progress = item.progress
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
              ? [LIBRARY_STATE.failed, item.problem].filter(Boolean).join('：')
              : [LIBRARY_STATE[item.state], item.note, bytes(item.size)].filter(Boolean).join(' · ')}
        </small>
        {item.state === 'downloading' && (
          <span className="library-bar">
            <span style={{ width: `${(progress?.fraction ?? 0) * 100}%` }} />
          </span>
        )}
      </div>
      <span className="links">
        {item.state === 'available' && (
          <button className="link" onClick={() => void lib.download(item.id)}>
            下载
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
        {item.state === 'downloading' && (
          <button className="link" onClick={() => void lib.cancel(item.id)}>
            取消
          </button>
        )}
        {item.kind === 'engine' && (item.state === 'installed' || item.state === 'update') && !item.active && (
          <button className="link" onClick={() => void lib.use(item.id)}>
            使用
          </button>
        )}
        {item.kind === 'engine' && (item.state === 'installed' || item.state === 'update') && (
          <button className="link quiet-link" onClick={() => void lib.remove(item.id)}>
            删除
          </button>
        )}
      </span>
    </li>
  )
}
