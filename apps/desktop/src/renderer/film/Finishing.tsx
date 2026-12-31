import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { replaceEpisode, type Episode } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import type { Worded } from '@picreation/kernel/shared/reason'
import { playedCut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { failed } from '../actions'
import { Said } from '../said'
import { holds, useStore } from '../store'
import type { Runner, ToolOf } from './toolParts'
import { CreativePreferences } from './CreativePreferences'
import { finishJob, type FinishAction, type FinishJob, type FinishView } from './finishJob'
import { FinishQuality } from './FinishQuality'
import { FinishTools } from './FinishTools'
import { PAID_STOP, tellStopped, ToolFoot, ToolForms, UNPAID_STOP, type ToolWork } from './ToolForms'
import { JobScope } from './JobScope'
import './finishing.css'

interface Props extends FinishView {
  /** The tool in hand, unless another runner's is. */
  tool: ToolOf<'finish'> | undefined
  foot: HTMLElement | null
  onTool(tool: ToolOf<'finish'>): void
  onWork(runner: Runner, work: ToolWork | undefined): void
  finding?: { id: string }
  onSeek(frame: number): void
}

const working = {
  grade: '正在统一调色',
  mix: '正在混音',
  reframe: '正在跟踪主体',
  audit: '正在本地质检',
  vision: '小派正在看画面',
  review: '正在更新问题',
  repair: '正在应用本地修复',
  generate: '正在发送生成计划',
  saving: '正在保存修改',
}

export function Finishing(props: Props) {
  const principal = useStore(props.store, (s) => s.principal.id)
  return <Panel key={JSON.stringify([principal, props.store.state.documentId, props.episode.id, props.cut.id])} {...props} />
}

/** What to say once a job was stopped; nothing for one that cannot be. */
const stopOf = (work: keyof typeof working | undefined) =>
  work === 'vision' ? PAID_STOP : work && !['saving', 'generate', 'review'].includes(work) ? UNPAID_STOP : undefined

function Panel(view: Props) {
  const { editor, store, cut, readOnly, onSeek, finding, tool, foot, onTool, onWork } = view
  /** The tool the job or its answer is of. */
  const [at, hold] = useState(tool)
  const here = !!tool && tool === at
  const [workingOn, setWorking] = useState<keyof typeof working>()
  const [notices, setNotices] = useState<string[]>([])
  /** What the notices are about. */
  const [done, setDone] = useState<FinishAction>()
  const [problem, setProblem] = useState<Worded>()
  const pending = useRef<FinishJob | undefined>(undefined)
  const latest = useRef(view)
  const message = useRef<HTMLDivElement>(null)
  const played = useMemo(() => playedCut(cut), [cut])
  const online = useStore(store, (s) => s.online)
  const own = useStore(store, (s) => holds(s, 'own'))
  const otherJob = useStore(store, (s) => filmUnderWay(s.filmJob))
  const localBlock = !own ? '本地处理需要项目所有者或成员权限' : otherJob && !workingOn ? '请等待当前影片任务完成' : ''
  const busy = !!workingOn
  const [was, setWas] = useState(here)
  if (was !== here) {
    setWas(here)
    if (!here && !busy) {
      setProblem(undefined)
      setNotices([])
    }
  }
  const abort = useCallback(() => {
    const job = pending.current
    pending.current = undefined
    if (job?.stop) void job.stop().catch(failed)
  }, [])
  useLayoutEffect(
    () => () => {
      tellStopped(stopOf(pending.current?.action.type))
      abort()
    },
    [abort],
  )
  useLayoutEffect(() => {
    latest.current = view
  })
  useLayoutEffect(() => {
    message.current?.scrollIntoView({ block: 'nearest' })
  }, [notices, problem])

  const stopped = stopOf(workingOn)
  const stop = useCallback(() => {
    abort()
    setWorking(undefined)
    setNotices([stopped ?? ''])
  }, [abort, stopped])
  const left = problem ? '未完成' : notices.length ? '已完成' : undefined
  useLayoutEffect(() => {
    onWork('finish', at && (busy || left) ? { tool: at, left: busy ? undefined : left, stopped, stop } : undefined)
    return () => onWork('finish', undefined)
  }, [onWork, at, busy, left, stopped, stop])
  const run = async (action: FinishAction, confirmedRev?: number): Promise<{ next?: Episode } | undefined> => {
    if (pending.current || readOnly || !online) return
    const job: FinishJob = { action }
    pending.current = job
    hold(tool)
    const current = () => (pending.current === job ? latest.current : undefined)
    setWorking(action.type)
    setProblem(undefined)
    setNotices([])
    setDone(undefined)
    try {
      const result = await finishJob(job, view, current, confirmedRev)
      if (!current()) return
      // The film writer normally debounces string changes, including a review's status. A new plan needs the saved revision.
      if (result.next && result.next !== view.episode) {
        setWorking('saving')
        const saved = await editor.flush()
        if (!current()) return
        if (!saved) throw new Error('修改尚未保存，请检查保存状态后重试')
        if (!editor.isCurrent(replaceEpisode(editor.film, result.next))) throw new Error('剪辑已变更，请核对当前版本')
      }
      setNotices(result.notices)
      setDone(action)
      return result
    } catch (error) {
      if (current()) setProblem(wordsOf(error, '未能完成，请重试'))
    } finally {
      if (current()) {
        pending.current = undefined
        setWorking(undefined)
      }
    }
  }
  return (
    <>
      <ToolFoot
        slot={foot}
        away={!here && at}
        work={workingOn && <span role="status">{working[workingOn]}…</span>}
        left={left}
        stop={stopped && stop}
        onShow={() => at && onTool(at)}
      />
      <div className="film-finish">
        {here && (problem || !!notices.length) && (
          <div ref={message} className="finish-response" role={problem ? 'alert' : 'status'}>
            {problem && (
              <>
                {problem.message}
                <Said text={problem.detail} />
              </>
            )}
            {done && <JobScope cut={cut} of={done} />}
            {notices.map((text, index) => (
              <p key={index}>{text}</p>
            ))}
          </div>
        )}
        {(readOnly || !online) && <p>{readOnly ? '当前版本只读' : '未连接，请恢复连接后重试'}</p>}
        <ToolForms tool={tool}>
          {(name) =>
            name === '质检' ? (
              <FinishQuality
                view={view}
                played={played}
                finding={finding}
                busy={busy || !online}
                localBlock={localBlock}
                onSeek={onSeek}
                run={run}
              />
            ) : name === '全片调整' ? (
              <>
                {localBlock && <p>{localBlock}</p>}
                <FinishTools
                  view={view}
                  played={played}
                  disabled={readOnly || !online || busy || !!localBlock}
                  run={(action) => void run(action)}
                />
              </>
            ) : (
              <CreativePreferences editor={editor} readOnly={readOnly} />
            )
          }
        </ToolForms>
      </div>
    </>
  )
}
