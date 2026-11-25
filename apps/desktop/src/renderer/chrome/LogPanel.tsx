/**
 * The app's log, opened from the row of icons in the corner: what the engines and plugins say and what the kernel
 * notes, newest last. It follows new lines while the list is scrolled to its end, and opening it marks the warnings
 * and errors seen.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { LogEntry } from '@picreation/kernel/shared/api'
import { api } from '../bridge'
import * as act from '../actions'
import { Choice } from '../canvas/controls'
import { Copy, Folder, IconButton } from '../icons'
import { MOD } from '../labels'
import { shell } from '../shell'
import { useStore, type Store } from '../store'
import { toast } from '../toast'

type Levels = 'all' | 'warn' | 'error'
const LEVELS: { value: Levels; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'warn', label: '提示及以上' },
  { value: 'error', label: '仅错误' },
]
const shows = (levels: Levels, entry: LogEntry) =>
  levels === 'all' || entry.level === 'error' || (levels === 'warn' && entry.level === 'warn')

/** Within this many pixels of the end, the list counts as at its end and keeps following. */
const END_SLACK = 24

const clock = (time: number) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false })

export function LogPanel({ store }: { store: Store }) {
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [file, setFile] = useState<string>()
  const [levels, setLevels] = useState<Levels>('all')
  const [source, setSource] = useState('')
  const list = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)

  useEffect(() => {
    // Lines pushed while the log is fetched are kept and merged by their number, so none is lost or doubled.
    let early: LogEntry[] = []
    let loaded = false
    const append = (more: LogEntry[]) =>
      setEntries((had) => {
        const last = had.at(-1)?.seq ?? 0
        return [...had, ...more.filter((e) => e.seq > last)]
      })
    const stop = api.on('log', (batch) => {
      if (!loaded) early.push(...batch.entries)
      else append(batch.entries)
      // Lines that come while the log is open are seen as they come.
      if (batch.unseen > 0) void api.markLogsSeen().catch(act.failed)
    })
    void api.logs().then((state) => {
      loaded = true
      setEntries(state.entries)
      setFile(state.file)
      append(early)
      early = []
    }, act.failed)
    void api.markLogsSeen().catch(act.failed)
    return stop
  }, [])

  const nameOf = (id: string) => (id === 'kernel' ? '内核' : (plugins.find((p) => p.id === id)?.name ?? id))
  const sources = [...new Set(entries.map((e) => e.source))]
  const shown = entries.filter((e) => shows(levels, e) && (!source || e.source === source))

  useLayoutEffect(() => {
    const el = list.current
    if (el && atEnd.current) el.scrollTop = el.scrollHeight
  }, [shown.length, levels, source])

  const copyAll = async () => {
    const text = entries.map((e) => `${clock(e.time)} ${e.level.toUpperCase()} [${nameOf(e.source)}] ${e.message}`).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      toast(`已复制 ${entries.length} 条日志`)
    } catch {
      // A page served over plain HTTP to another machine has no clipboard access; the lines it shows are its text to copy.
      if (list.current) getSelection()?.selectAllChildren(list.current)
      toast(`无法写入剪贴板，已选中显示的日志，请按 ${MOD}C 复制`, 8000)
    }
  }

  return (
    <>
      <div className="log-head">
        <h3>引擎日志</h3>
        <IconButton label="复制全部" small onClick={() => void copyAll()}>
          <Copy />
        </IconButton>
        {shell && file && (
          <IconButton label="在文件夹中显示日志" small onClick={() => void shell?.reveal(file).catch(act.failed)}>
            <Folder />
          </IconButton>
        )}
      </div>
      <div
        ref={list}
        className="log-list"
        role="log"
        onScroll={(e) => {
          const el = e.currentTarget
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < END_SLACK
        }}
      >
        {shown.length === 0 && <p className="quiet">{entries.length ? '没有符合筛选条件的日志。' : '暂无日志。'}</p>}
        {shown.map((e) => (
          <div key={e.seq} className={`log-line ${e.level}`}>
            <time>{clock(e.time)}</time>
            <span className="log-source" title={nameOf(e.source)}>
              {nameOf(e.source)}
            </span>
            <span className="log-message">{e.message}</span>
          </div>
        ))}
      </div>
      {/* Under the list, by the row it unfolds from: the panel grows upward, so the filters stay under the pointer. */}
      <div className="log-filters">
        <Choice value={levels} options={LEVELS} onChange={(v) => setLevels(v as Levels)} />
        <select aria-label="来源" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">全部来源</option>
          {sources.map((s) => (
            <option key={s} value={s}>
              {nameOf(s)}
            </option>
          ))}
        </select>
      </div>
    </>
  )
}
