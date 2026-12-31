import { cleanName } from '@picreation/kernel/shared/delivery'
import type { Episode } from '@picreation/kernel/shared/film'
import type { CaptionExport, ExportFormat, FilmPreflight } from '@picreation/kernel/shared/filmExport'
import { followCut } from '@picreation/kernel/shared/followCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { useEffect, useMemo, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { folderFor, Written } from '../chrome/ExportCard'
import { Said } from '../said'
import { shell } from '../shell'
import { useStore, type Store } from '../store'
import { Switch } from '../ui/inputs'
import { Meter } from '../ui/meters'
import type { BatchItem, useBatchQueue } from './batchQueue'
import { captionOptions, Choice, dimensions, formats, qualities, resolutions, toggleChoice, type Quality } from './DeliveryChoices'
import { useFilm, useSeen } from './project'

const platforms = [
  { value: '', label: '跟随剪辑' },
  ...resolutions.map(({ size, platform }) => ({ value: dimensions(size), label: platform ?? dimensions(size) })),
]
const subtitles = [{ value: 'auto' as const, label: '随版本烧录' }, ...captionOptions]
const versionName = ({ name, language }: Episode['cuts'][number]) => (language ? `${name} · ${language}` : name)

type Queue = ReturnType<typeof useBatchQueue>
interface Props extends Queue {
  store: Store
  episode: Episode
  blocked: string
  onInspect(id: string): void
  onMedia(): void
}

interface Review {
  plan: BatchItem[]
  seen: number
  reports: FilmPreflight[]
  problem?: Worded
}

export function BatchExport({ store, episode, blocked, queue, batch, onInspect, onMedia }: Props) {
  const documentId = useStore(store, (s) => s.documentId)
  const { doc } = useFilm(store)
  const backend = useStore(store, (s) => s.backend)
  const seen = useSeen(...episode.cuts.map((cut) => followCut(doc, episode, cut, backend)))
  const mark = useStore(store, (s) => s.preferences.aiMark)
  const [versions, setVersions] = useState([episode.activeCut])
  const [sizes, setSizes] = useState([''])
  const [quality, setQuality] = useState<Quality[]>(['standard'])
  const [format, setFormat] = useState<ExportFormat>('mp4')
  const [captions, setCaptions] = useState<CaptionExport | 'auto'>('auto')
  const [review, setReview] = useState<Review>()
  const plan = useMemo(() => {
    if (batch) return []
    const items: BatchItem[] = []
    const targets = resolutions.filter(({ size }) => sizes.includes(dimensions(size))).map(({ size }) => size)
    for (const cut of episode.cuts) {
      if (!versions.includes(cut.id)) continue
      const visible = !cut.muted.includes('captions') && cut.captions.some((cue) => !cue.lane && cue.text.trim())
      const mode = captions === 'auto' ? (visible ? 'burn' : 'none') : captions
      const title = Array.from(cleanName(cut.name)).slice(0, 32).join('')
      const language = cut.language ? `-${Array.from(cleanName(cut.language)).slice(0, 12).join('')}` : ''
      // Following the cut and selecting its exact platform should never encode two identical files.
      const original = sizes.includes('') && !targets.some((size) => size.width === cut.width && size.height === cut.height)
      for (const size of original ? [undefined, ...targets] : targets) {
        const { width, height } = size ?? cut
        for (const { label, value } of qualities) {
          if (!quality.includes(value)) continue
          const number = String(items.length + 1).padStart(2, '0')
          items.push({
            name: `${number}-${title}${language}-${width}×${height}-${label}`,
            params: { documentId, episodeId: episode.id, cut, format, captions: mode, quality: value, ...(size && { size }) },
          })
        }
      }
    }
    return items
  }, [batch, documentId, episode, versions, sizes, quality, format, captions])

  const checked = review?.plan === plan && review.seen === seen ? review : undefined
  const next = checked && !checked.problem && plan[checked.reports.length]
  useEffect(() => {
    if (!checked || !next || blocked) return
    let live = true
    void api.checkFilm(next.params).then(
      (report) => {
        if (live) setReview({ ...checked, reports: [...checked.reports, report] })
      },
      (error: unknown) => {
        if (live) setReview({ ...checked, problem: act.wordsOf(error, '预检失败，请重试') })
      },
    )
    return () => {
      live = false
    }
  }, [checked, next, blocked])

  if (batch) return <BatchResults store={store} batch={batch} queue={queue} blocked={blocked} onInspect={onInspect} />
  const issues = checked?.reports.some(({ errors }) => errors.length > 0)
  const ready = checked && !next && !issues && !checked.problem
  const disabled = !!blocked || !!next
  return (
    <>
      <div className="film-export-body">
        <div className="film-export-options">
          <Choice
            label="版本与语言"
            value={versions}
            options={episode.cuts.map((cut) => ({ value: cut.id, label: versionName(cut) }))}
            disabled={disabled}
            onChange={(id) => setVersions(toggleChoice(versions, id))}
          />
          <Choice
            label="平台与分辨率"
            value={sizes}
            options={platforms}
            disabled={disabled}
            onChange={(size) => setSizes(toggleChoice(sizes, size))}
          />
          <Choice
            label="质量"
            value={quality}
            options={qualities}
            disabled={disabled}
            onChange={(value) => setQuality(toggleChoice(quality, value))}
          />
          <Choice<ExportFormat> label="格式" value={format} options={formats} disabled={disabled} onChange={setFormat} />
          <Choice<CaptionExport | 'auto'> label="字幕" value={captions} options={subtitles} disabled={disabled} onChange={setCaptions} />
          <div className="film-export-switch">
            AI 标识
            <Switch checked={mark} label="AI 标识" disabled={disabled} onChange={(on) => act.setAiMark(store, on)} />
          </div>
        </div>
        <section className="film-export-preflight" aria-label="批量导出计划">
          <strong>整片 · {plan.length} 项</strong>
          <p className="film-export-note">使用原片，按片段的适配或裁切设置重新构图，不拉伸画面。相同尺寸和质量只导出一次。</p>
          {captions === 'auto' && <p className="film-export-note">随版本烧录：只烧录各版本中可见的对白字幕。</p>}
          {(captions === 'embedded' || captions === 'srt') && <p className="film-export-note">对白字幕不保留文字动画。</p>}
          {!plan.length && <p className="film-export-note">请至少选择一个版本、一种画幅和一种质量。</p>}
          <ol className="film-export-list">
            {plan.map(({ name, params }, index) => {
              const report = checked?.reports[index]
              const missing = report?.errors.some(({ code }) => code === 'missing-media')
              return (
                <li key={name}>
                  <div>
                    <span>
                      {name}.{params.format}
                    </span>
                    {report && !report.errors.length && <span className="film-export-ok">{report.codec ?? '通过'}</span>}
                  </div>
                  {report?.errors.map(({ message }, i) => (
                    <p className="film-export-errors" key={i}>
                      {message}
                    </p>
                  ))}
                  {report?.warnings.map(({ message }, i) => (
                    <p className="film-export-warning" key={i}>
                      {message}
                    </p>
                  ))}
                  {missing &&
                    (params.cut.id === episode.activeCut ? (
                      <button type="button" className="link" onClick={onMedia}>
                        重连缺失素材
                      </button>
                    ) : (
                      <p className="film-export-note">切换到「{versionName(params.cut)}」后重连素材。</p>
                    ))}
                </li>
              )
            })}
          </ol>
          {checked?.problem && (
            <div className="film-export-errors" role="alert">
              {checked.problem.message}
              <Said text={checked.problem.detail} />
            </div>
          )}
        </section>
      </div>
      <footer>
        <div className="film-export-note" role="status">
          {blocked ||
            (next
              ? `正在预检 ${checked!.reports.length + 1} / ${plan.length}`
              : issues
                ? '请解决预检问题后重试'
                : ready
                  ? '预检完成，请核对清单'
                  : '逐项预检后再导出')}
        </div>
        <span />
        {next ? (
          <button type="button" className="pill" onClick={() => setReview(undefined)}>
            取消预检
          </button>
        ) : ready ? (
          <button type="button" className="pill primary" disabled={!!blocked} onClick={() => void queue.start(episode, plan, mark)}>
            开始批量导出
          </button>
        ) : (
          <button
            type="button"
            className="pill primary"
            disabled={!plan.length || disabled}
            onClick={() => setReview({ plan, seen, reports: [] })}
          >
            批量预检
          </button>
        )}
      </footer>
    </>
  )
}

function BatchResults({
  store,
  batch,
  queue,
  blocked,
  onInspect,
}: Pick<Props, 'store' | 'queue' | 'blocked' | 'onInspect'> & { batch: NonNullable<Queue['batch']> }) {
  const job = useStore(store, (s) => (s.filmJob?.id === batch.job ? s.filmJob : null))
  const { files, done, running, cancelled, problem, saved, saving } = batch
  const status = running
    ? cancelled
      ? '正在取消'
      : job?.state === 'queued'
        ? '正在排队'
        : '正在导出'
    : problem
      ? '批量导出已停止'
      : cancelled
        ? '已取消'
        : '批量导出完成'
  const save = async () => {
    const folder = await folderFor(undefined)
    if (folder) await queue.save(batch, folder)
  }
  return (
    <>
      <section className="film-export-preflight film-export-full" aria-label="批量导出队列">
        <strong role="status">
          {status} · 已完成 {done.length} / {files.length}
        </strong>
        {running && (
          <Meter
            progress
            label="批量进度"
            max={files.length * 100}
            value={done.length * 100 + (job?.progress ?? 0)}
            valueText={`第 ${done.length + 1} 项 · ${job?.progress ?? 0}%`}
          />
        )}
        {problem && (
          <div className="film-export-errors" role="alert">
            {problem.message}
            <Said text={problem.detail} />
          </div>
        )}
        {saved && <Written store={store} result={saved} />}
        <ol className="film-export-list">
          {files.map((file, i) => {
            const id = done[i]
            return (
              <li key={file}>
                <div>
                  <span>{file}</span>
                  {id ? (
                    <button
                      type="button"
                      className="link"
                      aria-label={`验片 ${file}`}
                      disabled={running || !!saving}
                      onClick={() => onInspect(id)}
                    >
                      验片
                    </button>
                  ) : (
                    <small>{i === done.length && (running || problem) ? status : running && !cancelled ? '等待中' : '未导出'}</small>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      </section>
      <footer>
        <div className="film-export-note">{running ? '关闭此窗口后继续导出，请勿退出项目。' : '成片保存在各版本的导出记录中。'}</div>
        <span />
        {running ? (
          <button type="button" className="pill" disabled={cancelled} onClick={() => queue.cancel()}>
            取消批量导出
          </button>
        ) : saving ? (
          <button type="button" className="pill" disabled={saving === 'stopping'} onClick={() => queue.cancel()}>
            {saving === 'stopping' ? '正在停止保存…' : '停止保存剩余成片'}
          </button>
        ) : (
          <>
            <button type="button" className="pill" onClick={() => queue.clear()}>
              新建批次
            </button>
            {shell && done.length > 0 && (
              <button type="button" className="pill primary" disabled={!!blocked} onClick={() => void save()}>
                保存全部成片
              </button>
            )}
          </>
        )}
      </footer>
    </>
  )
}
