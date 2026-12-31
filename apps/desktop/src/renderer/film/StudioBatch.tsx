import { activeCut, filmId } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import type { Worded } from '@picreation/kernel/shared/reason'
import { batchNeedsRun, type BatchPlan, type BatchSpec, type BatchStatus, type BatchStep } from '@picreation/kernel/shared/studioBatch'
import type { Cost } from '@picreation/plugin-api'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { Said } from '../said'
import { holds, useStore } from '../store'
import { Meter } from '../ui/meters'
import { creationTarget } from './creationJob'
import { toggleChoice } from './DeliveryChoices'
import { productionAccess, productionBlock, type StudioTab } from './productionJob'

/** A blank ceiling never authorizes a charge. Keep provider units (including non-ISO credits) as entered. */
export function parseCap(amount: string, currency: string): Cost | undefined {
  const text = amount.trim().normalize('NFKC').replaceAll('。', '.')
  const unit = currency.trim()
  if (!unit || unit.length > 32 || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return
  const value = Number(text)
  if (value <= 1_000_000_000) return { amount: value, currency: unit }
}

export function BudgetFields({
  amount,
  currency,
  disabled,
  onAmount,
  onCurrency,
}: {
  amount: string
  currency: string
  disabled: boolean
  onAmount(value: string): void
  onCurrency(value: string): void
}) {
  return (
    <div className="studio-grid">
      <label>
        费用上限
        <input
          aria-label="费用上限"
          inputMode="decimal"
          value={amount}
          disabled={disabled}
          onChange={(e) => onAmount(e.currentTarget.value)}
        />
      </label>
      <label>
        币种
        <input aria-label="币种" value={currency} maxLength={32} disabled={disabled} onChange={(e) => onCurrency(e.currentTarget.value)} />
      </label>
    </div>
  )
}

const noRun = '当前账号没有运行权限，不能生成、修复或导出。'

interface DraftProps {
  view: StudioTab
  journal: BatchStatus
  disabled: boolean
  back(): void
  plan(spec: BatchSpec): void
}

function Draft({ view, journal, disabled, back, plan }: DraftProps) {
  const { editor, episode, store } = view
  const { episodes } = editor.film
  const { batch, generators } = journal
  const prior = batch?.state === 'planned' ? batch.spec : undefined
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const [ids, setIds] = useState(prior?.episodeIds ?? [episode.id])
  const [versions, setVersions] = useState(() => new Map(prior?.episodeIds.map((id, i) => [id, prior.cutIds?.[i]] as const)))
  const [assemble, setAssemble] = useState(prior?.assemble ?? true)
  const [generate, setGenerate] = useState(prior?.generate ?? false)
  const [generator, setGenerator] = useState(prior?.generator ?? '')
  const [amount, setAmount] = useState(String(prior?.cap?.amount ?? 0))
  const [currency, setCurrency] = useState(prior?.cap?.currency ?? store.state.preferences.budget?.currency ?? 'CNY')
  const [rounds, setRounds] = useState(prior?.rounds ?? 0)
  const [output, setOutput] = useState(prior?.export ?? false)
  const cap = parseCap(amount, currency)
  const selected = episodes.filter(({ id }) => ids.includes(id))
  const targets = selected.map((ep) => versions.get(ep.id) ?? ep.activeCut)
  const unavailable = generator && !generators.some(({ id }) => id === generator)
  const invalid = !selected.length
    ? '请至少选择一集。'
    : selected.length !== ids.length
      ? '剧集已变更，请重新选择。'
      : selected.some(
            (ep, i) =>
              !ep.cuts.some(({ id }) => id === targets[i]) ||
              editor.closed.has(filmId('cut', ep.id, targets[i]!)) ||
              editor.closed.has(filmId('story', ep.id)),
          )
        ? '所选剧本或剪辑已不可用，请检查版本。'
        : !mayRun && batchNeedsRun({ generate, rounds, export: output })
          ? noRun
          : generate && unavailable
            ? '原生成器已不可用，请重新选择。'
            : generate && !cap
              ? '请填写 0 至 10 亿的费用上限及币种。'
              : ''
  return (
    <>
      <section className="studio-section">
        <div className="studio-row">
          <h4>制作范围 · {selected.length} 集</h4>
          {episodes.length > 1 && episodes.length <= 24 && (
            <button type="button" disabled={disabled} onClick={() => setIds(episodes.map(({ id }) => id))}>
              全选
            </button>
          )}
          {(episodes.length > 1 || selected.length !== ids.length) && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setIds([episode.id])
                setVersions(new Map())
              }}
            >
              仅本集
            </button>
          )}
        </div>
        {episodes.length > 24 && <p className="studio-note">每批最多 24 集。</p>}
        <ul className="studio-list">
          {episodes.map((ep) => {
            const checked = ids.includes(ep.id)
            const version = versions.get(ep.id) ?? ep.activeCut
            const choose = checked && (ep.cuts.length > 1 || version !== ep.activeCut)
            return (
              <li key={ep.id}>
                <label className="studio-check">
                  <input
                    type="checkbox"
                    aria-label={`选择剧集 ${ep.name}`}
                    checked={checked}
                    disabled={disabled || (!checked && ids.length >= 24)}
                    onChange={() => setIds(toggleChoice(ids, ep.id))}
                  />
                  {ep.name}
                  {!choose && ` · ${activeCut(ep).name}`}
                </label>
                {choose && (
                  <select
                    aria-label={`${ep.name}的剪辑版本`}
                    value={version}
                    disabled={disabled}
                    onChange={(e) => setVersions(new Map(versions).set(ep.id, e.currentTarget.value))}
                  >
                    {!ep.cuts.some(({ id }) => id === version) && (
                      <option value={version} disabled>
                        原版本不可用
                      </option>
                    )}
                    {ep.cuts.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                )}
              </li>
            )
          })}
        </ul>
      </section>
      <section className="studio-section">
        <h4>逐集制作</h4>
        <label className="studio-check">
          <input
            type="checkbox"
            aria-label="组接分镜"
            checked={assemble || generate}
            disabled={disabled || generate}
            onChange={(e) => setAssemble(e.currentTarget.checked)}
          />
          从剧本补分镜，组接缺少的镜头
        </label>
        <label className="studio-check">
          <input
            type="checkbox"
            aria-label="生成缺失画面"
            checked={generate}
            disabled={disabled || (!mayRun && !generate)}
            onChange={(e) => setGenerate(e.currentTarget.checked)}
          />
          生成缺失画面
        </label>
        {!mayRun && !invalid && <p className="studio-note">{noRun}</p>}
        {generate && (
          <>
            <label>
              镜头未关联卡片时
              <select aria-label="补图生成器" value={generator} disabled={disabled} onChange={(e) => setGenerator(e.currentTarget.value)}>
                <option value="">仅用已关联的卡片</option>
                {unavailable && (
                  <option value={generator} disabled>
                    原生成器不可用
                  </option>
                )}
                {generators.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {!generators.length && <p className="studio-note">没有可用于新建卡片的生成器。</p>}
            <BudgetFields amount={amount} currency={currency} onAmount={setAmount} onCurrency={setCurrency} disabled={disabled} />
            <p className="studio-note">整批共用上限，0 只允许免费生成。检查计划不会提交生成。</p>
          </>
        )}
        <label>
          逐集审片后
          <select
            aria-label="每集本地修复轮数"
            value={rounds}
            disabled={disabled || (!mayRun && !rounds)}
            onChange={(e) => setRounds(Number(e.currentTarget.value))}
          >
            <option value={0}>只记录问题</option>
            {[1, 2, 3].map((n) => (
              <option value={n} key={n} disabled={!mayRun}>
                本地修复并复查，最多 {n} 轮
              </option>
            ))}
          </select>
        </label>
        <label className="studio-check">
          <input
            type="checkbox"
            aria-label="逐集导出"
            checked={output}
            disabled={disabled || (!mayRun && !output)}
            onChange={(e) => setOutput(e.currentTarget.checked)}
          />
          预检通过后逐集导出 MP4
        </label>
        {invalid && (
          <p className="studio-error" role="alert">
            {invalid}
          </p>
        )}
        <div className="studio-actions">
          {batch && (
            <button type="button" disabled={disabled} onClick={back}>
              返回批次
            </button>
          )}
          <button
            type="button"
            className="studio-primary"
            disabled={disabled || !!invalid}
            onClick={() =>
              plan({
                episodeIds: selected.map(({ id }) => id),
                cutIds: targets,
                assemble: assemble || generate,
                generate,
                ...(generate && { cap, ...(generator && { generator }) }),
                rounds,
                export: output,
              })
            }
          >
            查看制作计划
          </button>
        </div>
      </section>
    </>
  )
}

const tasks = { load: '正在读取批次', plan: '正在核对范围和费用', run: '正在启动', pause: '正在暂停', cancel: '正在取消' }
type Task = keyof typeof tasks
const states = { planned: '待确认', running: '制作中', paused: '已暂停', cancelled: '已取消', done: '已完成' }
const kinds = { board: '拆分镜', generate: '补画面', assemble: '组接', audit: '审片', repair: '修复', export: '导出' }
// A hard ceiling and very small per-shot charges must not round to the same displayed price.
const amounts = (cost: Cost[]) => cost.map(({ amount, currency }) => `${amount} ${currency}`).join(' + ')

type Prompts = Map<BatchStep, string>
const sends = (step: BatchStep) => step.kind === 'generate' && step.state !== 'done'

const Steps = memo(function Steps({ batch, prompts }: { batch: BatchPlan; prompts?: Prompts }) {
  const groups = Map.groupBy(batch.steps, (step) => step.episodeId)
  const stateOf = (step: BatchStep) => {
    if (step.state === 'done') return '已完成'
    if (batch.state === 'cancelled') return '未完成'
    if (step.state === 'running') return step.progress === undefined ? '进行中' : `${Math.floor(step.progress * 100)}%`
    return '待执行'
  }
  return [...groups].map(([id, steps]) => (
    <section className="studio-section" key={id}>
      <h4>
        {steps[0]!.episode} · {steps[0]!.cut}
      </h4>
      <ol className="studio-plan" aria-label={`${steps[0]!.episode}制作步骤`}>
        {steps.map((step, i) => (
          <li key={i}>
            <div className="studio-row">
              <strong>{kinds[step.kind]}</strong>
              <span>{stateOf(step)}</span>
            </div>
            <p className={step.description.includes('\n') ? 'studio-prompt' : undefined}>{step.description}</p>
            {prompts?.has(step) && <div className="studio-prompt">{prompts.get(step)}</div>}
            {!!step.cost.length && <p className="studio-note">预估 {amounts(step.cost)}</p>}
            {step.result && <p>{step.result}</p>}
          </li>
        ))}
      </ol>
    </section>
  ))
})

interface ReviewProps {
  documentId: string
  batch: BatchPlan
  blocked: string
  task?: Task
  edit(): void
  act(task: 'run' | 'pause' | 'cancel'): void
}

function Review({ documentId, batch, blocked, task, edit, act }: ReviewProps) {
  const { spec, steps, state } = batch
  const [approved, setApproved] = useState(false)
  const [cancel, setCancel] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const count = steps.reduce((n, step) => n + Number(step.state === 'done'), 0)
  const current = steps.find(({ state }) => state === 'running')
  const running = state === 'running'
  const inFlight = running || task === 'run'
  const paused = state === 'paused'
  const waiting = state === 'planned' || paused
  const stopping = task === 'pause' || task === 'cancel'
  const disclose = waiting && !task && !blocked && !batch.blockers.length && steps.some(sends)
  const [prompts, setPrompts] = useState<Prompts | string>()
  // Only the human reviewing this single-use confirmation may see the prompt bodies. Never store them with the journal.
  useEffect(() => {
    if (!disclose) return
    let live = true
    void api.studioBatchDisclosure(documentId, batch.id, batch.confirmation).then(
      (rows) => {
        if (!live) return
        const texts: Prompts = new Map()
        for (const { step, text } of rows) {
          const target = batch.steps[step]
          if (target && sends(target) && text.trim()) texts.set(target, text)
        }
        const incomplete = texts.size !== rows.length || batch.steps.some((step) => sends(step) && !texts.has(step))
        setPrompts(incomplete ? '未能核对全部生成内容。' : texts)
      },
      (error: unknown) => {
        if (live) setPrompts(wordsOf(error, '未能读取生成内容。').message)
      },
    )
    return () => {
      live = false
    }
  }, [batch, documentId, disclose])
  const ready = !disclose || prompts instanceof Map
  useLayoutEffect(() => {
    heading.current?.scrollIntoView({ block: 'nearest' })
  }, [state])
  return (
    <>
      <section className="studio-section">
        <h4 ref={heading} role="status">
          逐集制作 · {task && (!running || stopping) ? tasks[task] : states[state]} · {spec.episodeIds.length} 集
        </h4>
        {state !== 'planned' && !!steps.length && (
          <Meter
            progress
            label="完成步骤"
            value={count + (current?.progress ?? 0)}
            max={steps.length}
            valueText={`${count} / ${steps.length}`}
          />
        )}
        {running && current && (
          <p role="status">
            {current.episode} · {kinds[current.kind]}
            {current.progress !== undefined && ` ${Math.floor(current.progress * 100)}%`}
          </p>
        )}
        <p>
          {spec.assemble ? '组接并审片' : '审片'} · {spec.rounds ? `每集最多修复 ${spec.rounds} 轮` : '不修复'} ·{' '}
          {spec.export ? '导出 MP4' : '不导出'}
        </p>
        {spec.cap ? (
          <>
            <p>
              生成上限 {amounts([spec.cap])} · {batch.cost.length ? `预估 ${amounts(batch.cost)}` : '无预估费用'}
            </p>
            {state !== 'planned' && <p>已记账：{amounts(batch.spent) || '暂无记录'}</p>}
          </>
        ) : (
          <p className="studio-note">仅本地处理，不生成画面。</p>
        )}
        {batch.error && (
          <p className="studio-error" role="alert">
            {batch.error}
          </p>
        )}
        {batch.blockers.map((text, i) => (
          <p className="studio-error" role="alert" key={i}>
            {text}
          </p>
        ))}
        {batch.warnings.map((text, i) => (
          <p className="studio-warning" key={i}>
            {text}
          </p>
        ))}
        {cancel && <p>取消后不能继续此批次。已完成的修改会保留。{spec.generate && '已提交的生成仍可能计费。'}</p>}
        <div className="studio-actions">
          {inFlight && (
            <button type="button" disabled={stopping} onClick={() => act('pause')}>
              暂停制作
            </button>
          )}
          {!inFlight && !paused && !cancel && (
            <button type="button" disabled={!!task} onClick={edit}>
              {waiting ? '调整计划' : '新建批次'}
            </button>
          )}
          {(running || waiting) && (
            <button
              type="button"
              disabled={stopping}
              onClick={() => {
                setApproved(false)
                setCancel(!cancel)
              }}
            >
              {cancel ? '返回' : '取消批次'}
            </button>
          )}
          {cancel && (
            <button type="button" disabled={stopping} onClick={() => act('cancel')}>
              确认取消批次
            </button>
          )}
        </div>
      </section>
      {!ready &&
        (typeof prompts === 'string' ? (
          <p role="alert">{prompts} 请刷新批次状态后重新核对。</p>
        ) : (
          <p role="status">正在核对将发送的提示词和引用素材…</p>
        ))}
      <Steps batch={batch} prompts={disclose && prompts instanceof Map ? prompts : undefined} />
      {ready && waiting && !task && !cancel && !batch.blockers.length && (
        <section className="studio-section">
          {blocked || !steps.length ? (
            <p className="studio-error" role="alert">
              {blocked || '没有可执行步骤，请调整计划。'}
            </p>
          ) : (
            <>
              <p>{paused ? '从未完成的步骤继续，已完成的步骤不会重复。' : '按计划直接写入所列剧集与剪辑版本。'}</p>
              {disclose && <p>允许把以上提示词和相关素材发送给列出的生成服务。平台的费用确认仍然有效。</p>}
              <label className="studio-check">
                <input
                  type="checkbox"
                  aria-label="同意制作计划"
                  checked={approved}
                  onChange={(e) => setApproved(e.currentTarget.checked)}
                />
                同意以上范围、修复轮数{disclose && '、发送内容与整批费用上限'}
              </label>
              <button type="button" className="studio-primary" disabled={!approved} onClick={() => act('run')}>
                {paused ? '确认继续制作' : '确认开始制作'}
              </button>
            </>
          )}
        </section>
      )}
    </>
  )
}

export function StudioBatch(view: StudioTab) {
  const { store } = view
  const denied = useStore(store, (s) => productionAccess(s, false))
  const documentId = useStore(store, (s) => s.documentId)
  const account = useStore(store, (s) => s.principal.id)
  if (denied) return view.blocked ? null : <p className="studio-note">{denied}</p>
  return <Queue key={JSON.stringify([documentId, account, store.cuts])} {...view} />
}

function Queue(view: StudioTab) {
  const { store, editor } = view
  const { documentId } = store.state
  const rev = useStore(store, (s) => s.rev)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const occupied = useStore(store, (s) => filmUnderWay(s.filmJob))
  const [journal, setJournal] = useState<BatchStatus>()
  const [editing, setEditing] = useState(false)
  const [task, setTask] = useState<Task | undefined>('load')
  const [problem, setProblem] = useState<Worded>()
  const batch = journal?.batch
  const latest = useRef(view)
  const serial = useRef(0)
  /** A plan or a stop is unanswered. A run is not: `watch` follows it. */
  const asked = useRef(false)
  useLayoutEffect(() => {
    latest.current = view
  })
  useLayoutEffect(() => {
    // Out of sight an answer is let go: back in sight, the journal tells what came of it.
    if (!asked.current) return
    asked.current = false
    setEditing(false)
    setTask('load')
  }, [])
  useLayoutEffect(
    () => () => {
      serial.current++
    },
    [],
  )

  // The journal, not the lifetime of this tab or a long-running HTTP call, owns the queue.
  const watch = task === 'run' || (!task && batch?.state === 'running')
  const starting = task === 'run' && batch?.state !== 'running' ? batch?.confirmation : undefined
  useEffect(() => {
    if (task !== 'load' && !watch) return
    const ticket = serial.current
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        const result = await api.studioBatchStatus(documentId)
        if (!live || serial.current !== ticket) return
        // The start may still be crossing the wire. Never offer its old confirmation again.
        if (starting && result.batch?.confirmation === starting && result.batch.state !== 'running') {
          timer = setTimeout(() => void read(), 1000)
          return
        }
        setJournal(result)
        if (task === 'load') setTask(undefined)
        else if (result.batch?.state === 'running') timer = setTimeout(() => void read(), 1000)
        else if (task === 'run') {
          serial.current++
          setTask(undefined)
        }
      } catch (error) {
        if (!live || serial.current !== ticket) return
        setProblem(wordsOf(error, '未能读取批次，请刷新状态'))
        if (task === 'load') {
          setJournal(undefined)
          setTask(undefined)
        }
      }
    }
    if (watch) timer = setTimeout(() => void read(), 1000)
    else void read()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [documentId, task, watch, starting])

  const refresh = () => {
    serial.current++
    setProblem(undefined)
    setEditing(false)
    setTask('load')
  }
  const blocked = view.blocked || (view.readOnly ? '当前版本只读' : view.busy || occupied ? '请等待当前影片任务完成' : '')
  const stale = '项目或版本已变更，请刷新状态并重新核对计划。'
  const runBlock =
    batch && (batch.state === 'planned' || batch.state === 'paused')
      ? blocked || (batch.rev !== rev ? stale : !mayRun && batchNeedsRun(batch.spec) ? noRun : '')
      : ''

  const act = async (...[action, value]: ['plan', BatchSpec] | ['run' | 'pause' | 'cancel', BatchPlan]) => {
    const stop = action === 'pause' || action === 'cancel'
    if (!journal || (task && !(stop && task === 'run')) || (!stop && (blocked || (action === 'run' && runBlock)))) return
    const ticket = ++serial.current
    setProblem(undefined)
    setTask(action)
    asked.current = action !== 'run'
    try {
      let next: BatchPlan
      if (stop) next = await api.studioBatchStop(documentId, value.id, action === 'cancel')
      else {
        const target = creationTarget(view)
        if (!(await editor.flush())) throw new Error('请先保存修改后重试。')
        if (serial.current !== ticket) return
        const denied = productionBlock(target, latest.current)
        if (denied) throw new Error(denied)
        if (latest.current.busy || filmUnderWay(store.state.filmJob) || !editor.isCurrent(editor.film)) throw new Error(stale)
        if (batchNeedsRun(action === 'plan' ? value : value.spec) && !holds(store.state, 'run')) throw new Error(noRun)
        if (action === 'run' && value.rev !== target.rev) throw new Error(stale)
        next =
          action === 'plan'
            ? await api.studioBatchPlan(documentId, target.rev, value)
            : await api.studioBatchRun(documentId, value.id, value.confirmation)
      }
      if (serial.current !== ticket) return
      serial.current++
      asked.current = false
      setJournal({ ...journal, batch: next })
      setEditing(false)
      setTask(next.state === 'paused' ? 'load' : undefined)
    } catch (error) {
      if (serial.current !== ticket) return
      serial.current++
      asked.current = false
      setProblem(wordsOf(error, '操作未获确认，请核对批次状态。'))
      // An unanswered run may have started. Read its checkpoint; never resubmit it.
      setTask(action === 'plan' ? undefined : 'load')
    }
  }

  return (
    <>
      {problem && (
        <div className="studio-error" role="alert">
          {problem.message}
          <Said text={problem.detail} />
        </div>
      )}
      {task === 'load' ? (
        <p role="status">{tasks.load}…</p>
      ) : (
        <>
          {(!task || problem) && (
            <div className="studio-row">
              <button type="button" onClick={refresh}>
                刷新批次状态
              </button>
            </div>
          )}
          {journal &&
            (!batch || editing ? (
              <>
                {task === 'plan' && <p role="status">{tasks.plan}…</p>}
                {blocked && !view.blocked && <p className="studio-note">{blocked}</p>}
                <Draft
                  view={view}
                  journal={journal}
                  disabled={!!task || !!blocked}
                  plan={(spec) => void act('plan', spec)}
                  back={() => setEditing(false)}
                />
              </>
            ) : (
              <Review
                key={JSON.stringify([batch.id, batch.state, batch.state !== 'running' && batch.confirmation, runBlock])}
                batch={batch}
                task={task}
                documentId={documentId}
                blocked={runBlock}
                edit={() => setEditing(true)}
                act={(step) => void act(step, batch)}
              />
            ))}
        </>
      )}
    </>
  )
}
