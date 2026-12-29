import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { replaceEpisode, type Episode } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import type { Worded } from '@picreation/kernel/shared/reason'
import { playedCut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { failed } from '../actions'
import { SidePanel } from '../chrome/SidePanel'
import { Said } from '../said'
import { holds, useStore } from '../store'
import { CreativePreferences } from './CreativePreferences'
import { finishJob, type FinishAction, type FinishJob, type FinishView } from './finishJob'
import { FinishQuality } from './FinishQuality'
import { FinishTools } from './FinishTools'
import './finishing.css'

interface Props extends FinishView {
  finding?: { id: string }
  onSeek(frame: number): void
  onClose(): void
}

const tabs = ['质检', '画面与声音', '项目偏好'] as const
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

function Panel(view: Props) {
  const { editor, store, cut, readOnly, onSeek, onClose, finding } = view
  const [tab, setTab] = useState<(typeof tabs)[number]>('质检')
  const [workingOn, setWorking] = useState<keyof typeof working>()
  const [notices, setNotices] = useState<string[]>([])
  const [problem, setProblem] = useState<Worded>()
  const pending = useRef<FinishJob | undefined>(undefined)
  const latest = useRef(view)
  const message = useRef<HTMLDivElement>(null)
  const played = useMemo(() => playedCut(cut), [cut])
  const online = useStore(store, (s) => s.online)
  const own = useStore(store, (s) => holds(s, 'own'))
  const otherJob = useStore(store, (s) => filmUnderWay(s.filmJob))
  const localBlock = !own ? '本地精修需要项目所有者或成员权限' : otherJob && !workingOn ? '请等待当前影片任务完成' : ''
  const busy = !!workingOn
  const cancellable = workingOn && workingOn !== 'saving' && workingOn !== 'generate' && workingOn !== 'review'
  const abort = useCallback(() => {
    const job = pending.current
    pending.current = undefined
    if (job?.stop) void job.stop().catch(failed)
  }, [])
  useLayoutEffect(() => abort, [abort])
  useLayoutEffect(() => {
    latest.current = view
  })
  useLayoutEffect(() => {
    if (finding) setTab('质检')
  }, [finding])
  useLayoutEffect(() => {
    message.current?.scrollIntoView({ block: 'nearest' })
  }, [notices, problem])

  const cancel = () => {
    abort()
    setWorking(undefined)
    setNotices([workingOn === 'vision' ? '已停止，已发送的画面仍可能计费。' : '已取消'])
  }
  const run = async (action: FinishAction, confirmedRev?: number): Promise<{ next?: Episode } | undefined> => {
    if (pending.current || readOnly || !online) return
    const job: FinishJob = { action }
    pending.current = job
    const current = () => (pending.current === job ? latest.current : undefined)
    setWorking(action.type)
    setProblem(undefined)
    setNotices([])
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
      return result
    } catch (error) {
      if (current()) setProblem(wordsOf(error, '精修失败，请重试'))
    } finally {
      if (current()) {
        pending.current = undefined
        setWorking(undefined)
      }
    }
  }
  return (
    <SidePanel
      label="精修"
      name={`精修 · ${cut.name}`}
      close={onClose}
      foot={workingOn && <span role="status">{working[workingOn]}…</span>}
      action={
        cancellable && (
          <button type="button" className="link" onClick={cancel}>
            取消
          </button>
        )
      }
    >
      <div className="film-finish">
        <div className="finish-tabs" role="group" aria-label="精修工具">
          {tabs.map((item) => (
            <button
              type="button"
              key={item}
              aria-pressed={tab === item}
              disabled={busy}
              onClick={() => {
                setTab(item)
                setProblem(undefined)
                setNotices([])
              }}
            >
              {item}
            </button>
          ))}
        </div>
        {(problem || !!notices.length) && (
          <div ref={message} className="finish-response" role={problem ? 'alert' : 'status'}>
            {problem && (
              <>
                {problem.message}
                <Said text={problem.detail} />
              </>
            )}
            {notices.map((text, index) => (
              <p key={index}>{text}</p>
            ))}
          </div>
        )}
        {(readOnly || !online) && <p>{readOnly ? '当前版本只读' : '未连接，请恢复连接后重试'}</p>}
        {tab === '质检' ? (
          <FinishQuality
            view={view}
            played={played}
            finding={finding}
            busy={busy || !online}
            localBlock={localBlock}
            onSeek={onSeek}
            run={run}
          />
        ) : tab === '画面与声音' ? (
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
        )}
      </div>
    </SidePanel>
  )
}
