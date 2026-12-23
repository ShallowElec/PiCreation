/**
 * The line over the bright button of a picture's page: what went wrong, or what is in the way, in words, and beside it
 * the one thing to press that helps. A place the words name is a link of its own (SettingsText), and a run that failed
 * is tried again with the bright button. Who may only look reads the words.
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import { AWAY_SUBMITTING } from '@picreation/kernel/shared/calls/machines'
import { failedStep, sizeBlocker, stepsOf, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { SettingsText } from '../chrome/settings/sections'
import { placeAt, jump } from '../places/places'
import { Said } from '../said'
import { holds, lostStep, useStore, type Store } from '../store'
import { stateTip } from '../ui/labels'
import { frames, staleBefore, taskBlocker, toolWaits, type StepKinds } from './EditLayer'
import { atOnce, type StepDef } from './editPage'
import type { EditPage } from './hooks/useEditPage'
import { priceText, priceTip, statusOf, SwapModel, useStepsPrice, WaitAgain, type StepsPrice } from './RecipeBar'
import { Away, Instead, OfferButton, RunStatus, useAway } from './RunStatus'
import { blockerWords, insteadUpTo, isBusy, LACK_WORDS, placesOf, stepName } from './stepState'

export function Reason({
  store,
  text,
  detail,
  bad = false,
  children,
}: {
  store: Store
  text: string
  /** What the system said of it, behind 「详情」. */
  detail?: string | undefined
  bad?: boolean
  children?: ReactNode
}) {
  return (
    <div className={`edit-reason${bad ? ' bad' : ''}`} role="status">
      <span>
        <SettingsText store={store} text={text} />
      </span>
      {children}
      <Said text={detail} />
    </div>
  )
}

const Way = ({ label, price, go }: { label: string; price?: StepsPrice | null; go(): void }) => (
  <>
    <button className="link" data-tip={price ? priceTip(price) : undefined} onClick={go}>
      {label}
    </button>
    {price && <span>{priceText(price)}</span>}
  </>
)

/**
 * Why the picture's last run failed (`message`), with what the kernel can mend; the machine it is on, while that is away;
 * and what the person may press instead of waiting for an engine to start, which the run's progress says it does.
 */
export function useRunReason(store: Store, page: EditPage, message: string | undefined): ReactNode {
  const { run, node } = page
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const running = run?.state === 'running' ? run : undefined
  const away = useAway(store, running?.machine)
  if (away)
    return (
      <div className="edit-reason">
        <Away m={away} submitting={running?.phase === AWAY_SUBMITTING} />
      </div>
    )
  if (running?.waits?.instead && mayRun)
    return (
      <div className="edit-reason">
        <Instead store={store} id={node} run={running} />
      </div>
    )
  if (run?.state !== 'failed' || message === undefined) return null
  return (
    <div className="edit-reason" role="status">
      <RunStatus
        store={store}
        status={statusOf(run, 'fresh', null, message)}
        run={run}
        className="bar-status"
        {...(mayRun ? { onFix: (i: number) => void act.applyFix(node, i) } : {})}
      />
    </div>
  )
}

/**
 * What stands over the button of `step`, set to `settings`; null while nothing does. `off` is why the button would do
 * nothing: a line of its own where no other says it, as what the step still lacks, or that its engine is starting. A
 * run that would wait for an engine first says so, with the place it could go at once for money. What the step's card
 * says it needs on this machine (`carded`, see FirstUse.tsx) is not said again.
 */
export function useStepReason(
  store: Store,
  page: EditPage,
  step: Step,
  settings: Step['settings'],
  kinds: StepKinds,
  off: string | undefined,
  carded: boolean,
): ReactNode {
  const { c, run, link, writer, node, p } = page
  const { checks, problem, retry } = page.checks
  const lost = useSyncExternalStore(writer.subscribe, writer.problem)
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const mayInstall = useStore(store, (s) => holds(s, 'admin'))
  const { links } = frames(p)
  const earlier = links.slice(
    0,
    Math.max(
      0,
      links.findIndex((l) => l.step.id === step.id),
    ),
  )
  // A run makes what is out of date before it too, and one of those may be what cannot run.
  const stale = link ? staleBefore(links, link) : []
  const waited = useStore(store, (s) => lostStep(s, node, stale))
  const kept = useStore(store, (s) => link && lostStep(s, node, [...stale, link]))
  const price = useStepsPrice(
    store,
    stale.map((l) => checks.get(l.step.id)),
  )
  const failed = failedStep(links, run)
  // A run that stopped before it came to a step says so whatever is looked at.
  const message =
    run?.state !== 'failed' || run.kind !== 'steps' ? undefined : failed?.step === step.id || !run.step ? run.message : undefined
  const ran = useRunReason(store, page, message)
  const nameOf = (s: Step) => `「${stepName(kinds, s.kind)}」`
  const way = (label: string, go: () => void) => mayEdit && <Way label={label} go={go} />
  const quiet = off === undefined ? null : <Reason store={store} text={off} />

  if (lost !== undefined)
    return (
      <>
        <Reason store={store} text={`没有保存：${lost.message}`} detail={lost.detail} bad>
          {way('重试', () => void writer.flush())}
        </Reason>
        {quiet}
      </>
    )
  if (isBusy(run)) return ran
  // The panel's body says what becomes of a step whose plugin is gone or off.
  if (!c?.enabled || !link) return null
  // Nothing is in the way of what a tool made before its press was undone: it is there, and nothing runs for it.
  if (!page.own && link.fresh && off === undefined) return ran
  if (!step.on)
    return (
      <Reason store={store} text="已停用：生成时跳过这一步">
        {way(
          '启用',
          () =>
            void act.setSteps(
              store,
              node,
              stepsOf(page.doc).map((s) => (s.id === step.id ? { ...s, on: true } : s)),
            ),
        )}
      </Reason>
    )
  if (problem !== undefined)
    return (
      <Reason store={store} text={`无法检查这一步：${problem.message}`} detail={problem.detail} bad>
        <Way label="重试" go={retry} />
      </Reason>
    )
  const needed = c.data.needs.map((task) => taskBlocker(task, backend, mayInstall)).find((why) => why !== undefined)
  if (needed !== undefined) return carded ? null : <Reason store={store} text={needed} />

  const check = checks.get(step.id)
  const held = check?.cause === 'waiting' ? earlier : stale
  const before = held.find((l) => l.step.on && checks.get(l.step.id)?.blocker !== undefined && checks.get(l.step.id)?.cause !== 'waiting')
  // What the step lacks itself, and an engine that is starting, are no trouble: the button's own line says them.
  const stopped = check?.cause !== undefined && check.cause !== 'starting' && !(check.cause === 'waiting' && before)
  if (carded && check?.cause !== undefined && check.cause in LACK_WORDS) return null
  if (stopped && check.blocker !== undefined)
    return (
      <Reason store={store} text={blockerWords(check)?.tip ?? check.blocker} detail={check.detail} bad={check.cause === 'fault'}>
        {mayEdit && <Mend store={store} page={page} c={c} check={check} settings={settings} />}
      </Reason>
    )
  if (before) {
    const stop = checks.get(before.step.id)
    return (
      <Reason store={store} text={stateTip(nameOf(before.step) + blockerWords(stop)?.word, stop?.blocker)} detail={stop?.detail}>
        <Way label="查看" go={() => page.do.look(before.step.id)} />
      </Reason>
    )
  }
  const last = stale.at(-1)
  const update =
    mayRun &&
    last &&
    (waited ? (
      <WaitAgain lost={waited} look="link" />
    ) : (
      <Way
        label="更新前面的步骤"
        price={price}
        go={() => void act.runSteps(store, node, last.step.id, { shown: placesOf(checks.values()) })}
      />
    ))
  const waits = page.hand && toolWaits(p, link, kinds, checks)
  if (waits && last)
    return (
      <Reason store={store} text={waits}>
        {update}
      </Reason>
    )
  if (ran)
    return (
      <>
        {ran}
        {quiet}
      </>
    )
  if (failed && failed.step !== step.id) {
    const other = earlier.find((l) => l.step.id === failed.step)
    if (other)
      return (
        <>
          <Reason store={store} text={stateTip(`${nameOf(other.step)}失败`, failed.message)} detail={failed.detail} bad>
            <Way label="查看" go={() => page.do.look(failed.step)} />
          </Reason>
          {quiet}
        </>
      )
  }
  // A step that works at once shows each change as it is made, but not on a picture that has yet to be made.
  if (update && mayEdit && atOnce(c))
    return (
      <>
        <Reason store={store} text="先运行前面的步骤，才能预览">
          {/* The bright button waits for the lost job itself. */}
          {!waited && update}
        </Reason>
        {quiet}
      </>
    )
  // A run would wait for it first; what is made already waits for nothing, nor does a job that was lost.
  const engine =
    link.fresh || kept ? undefined : [...stale, link].map((l) => checks.get(l.step.id)?.waits).find((wait) => wait !== undefined)
  if (quiet || !engine) return quiet
  const instead = insteadUpTo(links, checks, step.id, run)
  return (
    <Reason store={store} text={engine.why}>
      {instead && <OfferButton store={store} offer={instead} onPress={() => void page.do.run(instead).catch(act.failed)} />}
    </Reason>
  )
}

/** The one way on for a step whose `check` says it cannot run, by what holds it up. */
function Mend({
  store,
  page,
  c,
  check,
  settings,
}: {
  store: Store
  page: EditPage
  c: StepDef
  check: StepCheck
  settings: Step['settings']
}) {
  const fallback = useStore(store, act.fallbackModel)
  const own = Object.entries(c.data.settings).find(([, f]) => f.type === 'model')?.[0]
  switch (check.cause) {
    case 'fault':
      return <Way label="重试" go={page.checks.retry} />
    case 'missing':
      if (own !== undefined && settings[own]) return <Way label="改用自动" go={() => page.writer.set({ [own]: '' })} />
      if (page.doc.recipe && fallback !== '') return <SwapModel store={store} ids={[page.node]} />
      return <Way label="去引擎与平台" go={() => jump(store, placeAt('engine'))} />
    case 'refused':
      // It draws with the picture's model, which 原图 changes. A size past the app's own limit is no model's fault.
      return own === undefined && page.doc.recipe && !(check.output && sizeBlocker(check.output)) ? (
        <Way label="更换模型" go={() => page.do.look(null)} />
      ) : null
    // Mended in the card of what it needs, before it, by the engine coming up, or in its own settings.
    case 'uninstalled':
    case 'unsupported':
    case 'stopped':
    case 'waiting':
    case 'starting':
    case undefined:
      return null
  }
}
