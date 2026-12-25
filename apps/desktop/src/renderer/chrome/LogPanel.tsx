/**
 * The app's log, at the foot of 引擎与平台, or in an engine's card with `source` its plugin, which its filter starts at,
 * as it does where an error opened it: what the engines and plugins say and what the app warns of, newest last. It
 * follows new lines while the list is scrolled to its end, and opening it marks the errors seen.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { LogEntry } from '@picreation/kernel/shared/api'
import { api } from '../bridge'
import * as act from '../actions'
import { Chip, Choice, MenuItem } from '../canvas/controls'
import { ChevronDown, Copy, IconButton } from '../icons'
import { MOD } from '../labels'
import { Reveal } from './Reveal'
import { SettingsText } from './settings/sections'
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

const APP_SOURCES: Partial<Record<string, string>> = { kernel: 'PiCreation', page: 'PiCreation 界面' }

export function LogPanel({ store, source: only = '' }: { store: Store; source?: string }) {
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [file, setFile] = useState<string>()
  const [levels, setLevels] = useState<Levels>('all')
  const [source, setSource] = useState(only)
  const list = useRef<HTMLDivElement>(null)
  // Whether the list follows new lines; scrolled up, it stays put and offers the way back down.
  const [atEnd, setAtEnd] = useState(true)
  const stopCopyByHand = useRef<() => void>(undefined)
  useEffect(() => () => stopCopyByHand.current?.(), [])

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

  // The app's two sources are the kernel's notes and the page's errors, such as a part of the canvas that failed to draw.
  const nameOf = (id: string) => APP_SOURCES[id] ?? plugins.find((p) => p.id === id)?.name ?? id
  // PiCreation's own notes, such as a plugin started, are in English for the log's file, as is what any source logs at
  // `debug`; a page shows what the engines say, and what went wrong.
  const told = entries.filter((e) => e.level !== 'debug' && (e.source !== 'kernel' || e.level !== 'info'))
  // The one it was opened for is a choice before it has said anything, so the filter shows what it is set to.
  const sources = [...new Set([...(only ? [only] : []), ...told.map((e) => e.source)])]
  const shown = told.filter((e) => shows(levels, e) && (!source || e.source === source))

  useLayoutEffect(() => {
    const el = list.current
    if (el && atEnd) el.scrollTop = el.scrollHeight
  }, [shown.length, levels, source, atEnd])

  // What the list shows, by the filters set: what the person sees is what they mean to copy.
  const copyShown = async () => {
    const text = shown.map((e) => `${clock(e.time)} ${e.level.toUpperCase()} [${nameOf(e.source)}] ${e.message}`).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      toast(`已复制 ${shown.length} 条日志`)
    } catch {
      // A page served over plain HTTP to another machine has no clipboard access, but a copy the user starts may still
      // fill it. The list is selected to show what Ctrl+C acts on; the copy then carries `text`, not the unlabelled
      // lines the list renders.
      const el = list.current
      const selection = getSelection()
      if (el && selection) {
        stopCopyByHand.current?.()
        selection.selectAllChildren(el)
        const copy = (e: ClipboardEvent) => {
          // Once the user selects something else, a copy is theirs again.
          if (selection.anchorNode !== el || !e.clipboardData) return stopCopyByHand.current?.()
          e.clipboardData.setData('text/plain', text)
          e.preventDefault()
          // The canvas copies its selected pictures on the window; this copy is the log's.
          e.stopPropagation()
        }
        document.addEventListener('copy', copy)
        stopCopyByHand.current = () => {
          document.removeEventListener('copy', copy)
          stopCopyByHand.current = undefined
        }
      }
      toast(`无法写入剪贴板，请按 ${MOD}C 复制这 ${shown.length} 条日志`, 8000)
    }
  }

  return (
    <>
      <div className="log-head">
        <h3>日志</h3>
        <IconButton label={`复制 ${shown.length} 条`} small disabled={shown.length === 0} onClick={() => void copyShown()}>
          <Copy />
        </IconButton>
        {file && <Reveal path={file} label="在文件夹中显示日志" small />}
      </div>
      <div
        ref={list}
        className="log-list"
        role="log"
        onScroll={(e) => {
          const el = e.currentTarget
          setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < END_SLACK)
        }}
      >
        {shown.length === 0 && <p className="quiet">{told.length ? '没有符合条件的日志' : '暂无日志'}</p>}
        {shown.map((e) => (
          <div key={e.seq} className={`log-line ${e.level}`}>
            <time>{clock(e.time)}</time>
            <span className="log-source" data-tip={nameOf(e.source)} aria-description={nameOf(e.source)}>
              {nameOf(e.source)}
            </span>
            {/* A line that names where to fix what it says, such as 「设置 › 运行环境」, leads there. */}
            <span className="log-message">
              <SettingsText store={store} text={e.message} />
            </span>
          </div>
        ))}
      </div>
      {/* Under the list, by the row it unfolds from: the panel grows upward, so the filters stay under the pointer. */}
      <div className="log-filters">
        <Choice value={levels} options={LEVELS} onChange={(v) => setLevels(v as Levels)} />
        <Chip label={source ? nameOf(source) : '全部来源'} title="来源">
          {(close) =>
            ['', ...sources].map((s) => (
              <MenuItem
                key={s}
                picked={s === source}
                onPick={() => {
                  setSource(s)
                  close()
                }}
              >
                {s ? nameOf(s) : '全部来源'}
              </MenuItem>
            ))
          }
        </Chip>
        {!atEnd && (
          <button className="link log-end" onClick={() => setAtEnd(true)}>
            <ChevronDown />
            回到底部
          </button>
        )}
      </div>
    </>
  )
}
