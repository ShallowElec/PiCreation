import { activeCut, type Episode } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import type { Worded } from '@picreation/kernel/shared/reason'
import { sizeText } from '@picreation/kernel/shared/size'
import type { HandoffOptions, HandoffReport } from '@picreation/kernel/shared/workprint'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as act from '../actions'
import { ACTION_MS } from '../actions/projects'
import { api, randomId } from '../bridge'
import { folderFor, remember, SavedHere } from '../chrome/ExportCard'
import { Reveal } from '../chrome/Reveal'
import { Said } from '../said'
import { saveHere, serverSaves, shell } from '../shell'
import { personOf, useStore, type Store } from '../store'
import { keep, toast } from '../toast'
import { Stat } from '../ui/labels'
import { Meter } from '../ui/meters'
import { Choice, toggleChoice } from './DeliveryChoices'
import { mayCancel } from './exports'
import { MediaUsage } from './MediaUsage'
import { useFilm, useSeen } from './project'

const contents = [
  { value: 'otio', label: 'OTIO 时间线与原片' },
  { value: 'project', label: '可编辑工程 · .picreation' },
  { value: 'subtitles', label: '对白字幕 · SRT' },
  { value: 'reference', label: '参考成片 · MP4' },
] as const
const tracks = [
  { value: 'dialogue', label: '对白' },
  { value: 'ambience', label: '环境' },
  { value: 'effects', label: '音效' },
  { value: 'music', label: '配乐' },
] as const
const allSources: HandoffOptions = { project: true }

interface Request {
  of: Omit<Parameters<typeof api.checkHandoff>[0], 'rev'>
  seen: number
}
interface Check {
  request: Request
  report?: HandoffReport
  problem?: Worded
}
interface Result {
  request: Request
  saved?: string
  path?: string
  notice?: string
  problem?: Worded
}

export function FilmHandoff({
  store,
  episode,
  media,
  blocked,
  onMedia,
  onSelect,
}: {
  store: Store
  episode: Episode
  media: boolean
  blocked: string
  onMedia(): void
  onSelect(id: string): void
}) {
  const documentId = useStore(store, (s) => s.documentId)
  const person = useStore(store, personOf)
  const cut = activeCut(episode)
  const { film } = useFilm(store)
  const seen = useSeen(film, cut)
  const [options, setOptions] = useState<HandoffOptions>({ otio: true })
  const included = contents.map(({ value }) => value).filter((key) => options[key])
  const selected = media || !!included.length || !!options.stems?.length
  const [check, setCheck] = useState<Check>()
  const [pending, setPending] = useState<string>()
  const [result, setResult] = useState<Result>()
  const job = useStore(store, (s) => s.filmJob)
  const request: Request = useMemo(
    () => ({ of: { documentId, episodeId: episode.id, cut, options: media ? allSources : options }, seen }),
    [documentId, episode.id, cut, seen, options, media],
  )
  /** What the page last asked for, while it is here. */
  const here = useRef<Request>(undefined)
  useLayoutEffect(() => {
    here.current = request
    return () => {
      here.current = undefined
    }
  }, [request])
  const disabled = !!blocked || !!pending
  const current = check?.request === request ? check : undefined
  useEffect(() => {
    if (disabled || !selected || current) return
    let live = true
    void api.checkHandoff({ ...request.of, rev: store.state.rev }).then(
      (report) => {
        if (live) setCheck({ request, report })
      },
      (error: unknown) => {
        if (live) setCheck({ request, problem: act.wordsOf(error, '检查失败，请重试') })
      },
    )
    return () => {
      live = false
    }
  }, [store, request, selected, disabled, current])
  const report = current?.report
  const checking = !disabled && selected && !current
  const retryCheck = () => setCheck(undefined)
  const missing = report?.missing ?? []
  const recheck = (
    <button type="button" className="link" disabled={checking || disabled || !selected} onClick={retryCheck}>
      重新检查
    </button>
  )
  if (media)
    return (
      <>
        <div className="film-export-full">
          <MediaUsage
            store={store}
            episode={episode}
            missing={missing}
            disabled={disabled || !report}
            onSelect={onSelect}
            onRefresh={retryCheck}
          />
        </div>
        <footer>
          {current?.problem ? (
            <div className="film-export-errors" role="alert">
              {current.problem.message}
              <Said text={current.problem.detail} />
            </div>
          ) : (
            <div className="film-export-note" role="status">
              {blocked ||
                (checking ? '正在核对原片…' : missing.length ? `当前版本缺失 ${missing.length} 个原片` : '当前版本未发现缺失原片')}
            </div>
          )}
          <span />
          {recheck}
        </footer>
      </>
    )

  const start = async () => {
    const id = randomId()
    setPending(id)
    setResult(undefined)
    const sameProject = () => store.state.documentId === documentId && personOf(store.state) === person
    try {
      const folder = shell ? await folderFor(undefined) : undefined
      if (folder === null || !here.current || !sameProject()) return
      // What was checked is not what would be packed by now.
      if (here.current !== request) return setResult({ request: here.current, notice: '剪辑已变更，请核对后重新打包' })
      const made = await api.handoffFilm({ ...request.of, rev: store.state.rev, ...(folder && { folder }) }, id)
      if (!sameProject()) return
      const finished: Result = { request }
      if (made.path) {
        finished.saved = made.path
        finished.path = made.path
        if (folder) remember(store, folder)
      } else if (made.download) {
        if (serverSaves) {
          const name = await saveHere(made.download, false)
          if (!name) return
          finished.saved = name
        } else {
          act.download(made.download, made.name)
          finished.notice = `已请求下载「${made.name}」`
        }
      } else throw new Error('未收到交接包，请重新打包')
      if (here.current === request) setResult(finished)
      else
        keep(
          toast(
            finished.notice ?? `已保存「${made.name}」`,
            ACTION_MS,
            made.path && shell ? { label: '在文件夹中显示', run: () => void shell?.reveal(made.path!).catch(act.failed) } : undefined,
          ),
        )
    } catch (error) {
      if (!sameProject()) return
      const last = store.state.filmJob
      if (last?.id === id && last.state === 'cancelled') setResult({ request, notice: '已取消打包' })
      else if (here.current === request) {
        setResult({ request, problem: act.wordsOf(error, '打包失败，请重试') })
        retryCheck()
      } else act.failed(error)
    } finally {
      setPending(undefined)
    }
  }
  const ownJob = filmUnderWay(job) && job.kind === 'handoff' ? job : undefined
  const made = result?.request === request ? result : undefined
  const problem = made?.problem ?? current?.problem
  const ready = report && !report.errors.length && !missing.length
  return (
    <>
      <div className="film-export-body">
        <div className="film-export-options">
          <Choice
            label="交接内容"
            value={included}
            options={contents}
            disabled={disabled}
            onChange={(key) => setOptions({ ...options, [key]: !options[key] })}
          />
          {options.reference && <p className="film-export-note">参考成片烧录字幕，包含 AI 生成内容时加上标识。</p>}
          {options.subtitles && <p className="film-export-note">SRT 仅含对白文本和时间，不保留文字动画。</p>}
          <Choice
            label="分轨音频 · WAV"
            value={options.stems ?? []}
            options={tracks}
            disabled={disabled}
            onChange={(track) => setOptions({ ...options, stems: toggleChoice(options.stems ?? [], track) })}
          />
          <p className="film-export-note">分轨与整片对齐，沿用当前静音和独听设置。</p>
        </div>
        <section className="film-export-preflight" aria-label="交接包预检">
          <div className="film-export-preflight-head">
            <div>
              <strong>交接包预检</strong>
              <small>{cut.name} · 整片</small>
            </div>
            {recheck}
          </div>
          {report && (
            <div className="film-figures">
              <Stat label="随包原片">{report.files} 个</Stat>
              <Stat label="原片总量（去重）">{report.bytes ? sizeText(report.bytes) : '0 B'}</Stat>
            </div>
          )}
          {ownJob ? (
            <Meter
              progress
              label={ownJob.state === 'queued' ? '排队中' : '正在打包'}
              value={ownJob.progress}
              max={100}
              valueText={`${ownJob.progress}%`}
            />
          ) : (
            <p className="film-export-note" role="status">
              {pending
                ? '正在准备交接包…'
                : blocked || (!selected ? '请选择至少一项交接内容。' : checking ? '正在检查…' : ready ? '预检通过' : '请先解决预检问题。')}
            </p>
          )}
          {report?.errors.map((message, index) => (
            <p key={index} className="film-export-errors" role="alert">
              {message}
            </p>
          ))}
          {missing.length > 0 && (
            <button type="button" className="link" onClick={onMedia}>
              重连缺失素材（{missing.length}）
            </button>
          )}
          {report?.warnings.map((message, index) => (
            <p key={index} className="film-export-warning">
              {message}
            </p>
          ))}
          {problem && (
            <div className="film-export-errors" role="alert">
              {problem.message}
              <Said text={problem.detail} />
            </div>
          )}
          {made?.saved && <SavedHere name={made.saved} />}
          {made?.path && <Reveal path={made.path} link="link" />}
          {made?.notice && (
            <p className="film-export-note" role="status">
              {made.notice}
            </p>
          )}
        </section>
      </div>
      <footer>
        {(options.project || options.otio) && (
          <div className="film-export-warning">交接包包含引用的完整原片，未剪入成片的内容也会交付。</div>
        )}
        <span />
        {ownJob && mayCancel(store.state, ownJob) ? (
          <button type="button" className="pill" onClick={() => void api.cancelFilm(ownJob.id).catch(act.failed)}>
            取消打包
          </button>
        ) : (
          <button type="button" className="pill primary" disabled={disabled || !ready} onClick={() => void start()}>
            {shell || serverSaves ? '保存 ZIP' : '下载 ZIP'}
          </button>
        )}
      </footer>
    </>
  )
}
