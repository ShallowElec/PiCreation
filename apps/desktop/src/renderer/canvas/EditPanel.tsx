/**
 * The right side of the one-picture page.  It deliberately only knows about the page's selected state: taking a tool,
 * looking at a result and running it stay in useEditPage, so the panel and the keyboard drive the same actions.
 */
import { choicesOf, failedStep, stepsOf, stepsToRun, stepSchema, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import { assetUrl, thumbUrl } from '@picreation/kernel/shared/api'
import { stillOf } from '@picreation/kernel/shared/image'
import { useSyncExternalStore } from 'react'
import * as act from '../actions'
import { SidePanel } from '../chrome/SidePanel'
import { Again, Eye, Film, Off, Picture, Stop } from '../icons'
import { holds, useStore, type Store } from '../store'
import { useKeyOf } from '../registry'
import { Stat } from '../ui/labels'
import { BaseAction, BaseBody } from './BasePicture'
import { MenuAction } from './controls'
import { maskIn } from './editPage'
import { stepIcon } from './EditRail'
import { useEstimate, useRunStep } from './hooks/useCheck'
import { StepSettings } from './StepForm'
import { frames, inputSize, mediaOf, toolIn, toolWaits, type StepKinds } from './EditLayer'
import { aboutSeconds, Estimate, runsFree, useServerRate, useStepsPrice } from './RecipeBar'
import { blockerWords, isBusy } from './stepState'
import type { EditPage } from './hooks/useEditPage'
import './editPanel.css'

export function EditPanel({ store, page, kinds }: { store: Store; page: EditPage; kinds: StepKinds }) {
  const folded = useStore(store, (s) => s.inspectorFolded)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const key = useKeyOf(store)
  const patch = useSyncExternalStore(page.writer.subscribe, page.writer.patch)
  const pending = Object.keys(patch).length > 0
  const { link, c, run } = page
  const step = link?.step
  const { links } = frames(page.p)
  const check = step && page.checks.checks.get(step.id)
  const settings = { ...(check?.settings ? stepSchema.shape.settings.parse(check.settings) : step?.settings), ...patch }
  const ahead = step ? stepsToRun(links, { until: step.id, again: true }) : []
  const checks = ahead.flatMap((l) => page.checks.checks.get(l.step.id) ?? [])
  const price = useStepsPrice(store, checks)
  const running = isBusy(run)
  const failed = failedStep(links, run)
  const wait = link && page.hand && toolWaits(page.p, link, kinds, page.checks.checks)
  const blocked = checks.find((item) => item.blocker) ?? check
  const blocker = page.checks.problem ?? (page.checks.checked && !pending ? blocked?.blocker : undefined)
  const missing = Object.entries(c?.data.settings ?? {}).flatMap(([name, field]) => {
    if (!('required' in field) || !field.required) return []
    const value = settings[name]
    return value === null || (typeof value === 'string' && !value.trim()) ? [field.required] : []
  })[0]
  const fixed =
    link?.fresh && c && Object.entries(c.data.settings).some(([name, f]) => f.type === 'seed' && typeof settings[name] === 'number')
  // A check for the previous words cannot reject words the user has only just typed.
  const why = !step?.on
    ? '步骤已停用'
    : !c?.enabled
      ? '步骤不可用'
      : (missing ?? blocker ?? (fixed && !pending ? '固定种子会得到相同结果' : undefined))
  const name = c?.data.name ?? (step ? '不可用的步骤' : '原图')
  const instant = mayRun && page.instant && page.hand && !blocker
  const action = running ? (
    mayRun && (
      <button className="edit-panel-action quiet" aria-label="停止" onClick={() => act.stopRun(store, page.node)}>
        <Stop />
        停止
      </button>
    )
  ) : !step ? (
    <BaseAction store={store} page={page} />
  ) : instant ? (
    <button className="edit-panel-action" data-edit-action onClick={() => page.do.putAway()}>
      完成
    </button>
  ) : (
    <button
      className="edit-panel-action"
      data-edit-action
      disabled={!mayRun || !mayEdit || !!why}
      data-tip={why}
      aria-description={why}
      onClick={() => void page.do.run().catch(act.failed)}
    >
      {c?.data.verb ?? c?.data.name ?? '运行'}
    </button>
  )
  const toggle = () => {
    const steps = stepsOf(page.doc).map((s) => (s.id === step?.id ? { ...s, on: !s.on } : s))
    void act.setSteps(store, page.node, steps)
  }
  const menu =
    step && mayEdit && !running
      ? (close: () => void) => (
          <>
            {page.own && (
              <MenuAction
                icon={step.on ? <Off /> : <Eye />}
                label={step.on ? '停用' : '启用'}
                onPick={() => {
                  close()
                  toggle()
                }}
              />
            )}
            {c && (
              <MenuAction
                icon={<Again />}
                label="还原设置"
                onPick={() => {
                  close()
                  page.writer.set(c.data.defaults)
                }}
              />
            )}
          </>
        )
      : undefined
  const status =
    failed && failed.step === step?.id
      ? failed.message
      : wait || page.checks.problem || (!pending && (page.own || blocked?.cause) ? blockerWords(blocked)?.tip : undefined)
  return (
    <SidePanel
      label="编辑面板"
      icon={c ? stepIcon(c) : mediaOf(page.doc) === 'video' ? <Film /> : <Picture />}
      name={name}
      menu={menu}
      fold={{ folded, keys: key('inspector'), set: (next) => store.set({ inspectorFolded: next }) }}
      foot={
        running ? (
          <Progress store={store} page={page} />
        ) : !step && page.doc.recipe ? (
          <BaseEstimate store={store} id={page.node} model={page.doc.recipe.model} />
        ) : (
          !instant && price && <Estimate estimate={price} free={price.free} rate={price.rate} />
        )
      }
      action={action}
    >
      {status && (
        <p className="edit-panel-status" role="status">
          {status}
        </p>
      )}
      <PictureResults page={page} mayEdit={mayEdit} />
      {step ? <StepBody store={store} page={page} step={step} settings={settings} check={check} /> : <BaseBody store={store} page={page} />}
    </SidePanel>
  )
}

function BaseEstimate({ store, id, model }: { store: Store; id: string; model: string }) {
  const estimate = useEstimate(store, [id])
  const free = useStore(store, (s) => runsFree(s.backend, [model]))
  const rate = useServerRate(store, [model])
  return <Estimate estimate={estimate} free={free} rate={rate} />
}

function Progress({ store, page }: { store: Store; page: EditPage }) {
  const { run } = page
  const step = useRunStep(store, page.node, run)
  if (run?.state !== 'running') return <span>排队中</span>
  const left = step?.etaSeconds ?? run.etaSeconds
  const percent = Math.round(run.progress * 100)
  return (
    <span className="run-estimate">
      <span className="edit-progress" style={{ width: percent + '%' }} />
      {left !== undefined && (
        <Stat label="还需" mono>
          {aboutSeconds(left)}
        </Stat>
      )}
      <Stat label="进度" mono>
        {percent}%
      </Stat>
    </span>
  )
}

function PictureResults({ page, mayEdit }: { page: EditPage; mayEdit: boolean }) {
  const { link, doc } = page
  const results = link ? choicesOf(link) : doc.results
  if (results.length < 2) return null
  const selected = link ? results.findIndex((result) => result.asset === link.used?.asset) : doc.current
  return (
    <section className="edit-panel-results" aria-label="结果">
      <h3>
        结果 <small>{results.length}</small>
      </h3>
      <div
        role="radiogroup"
        aria-label="结果"
        onKeyDown={(event) => {
          const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
          if (!by) return
          event.preventDefault()
          event.stopPropagation()
          const next = (selected + by + results.length) % results.length
          const button = event.currentTarget.querySelectorAll('button')[next]
          button?.focus()
          button?.click()
        }}
      >
        {results.map((result, index) => {
          const still = stillOf(result)
          return (
            <button
              key={index}
              disabled={!mayEdit}
              className={index === selected ? 'on' : undefined}
              role="radio"
              aria-checked={index === selected}
              tabIndex={index === selected ? 0 : -1}
              aria-label={`结果 ${index + 1}`}
              onPointerEnter={() => page.do.peek(result.asset)}
              onPointerLeave={() => page.do.peek(null)}
              onClick={() => {
                page.do.peek(null)
                if (index === selected) return
                if (link) void act.chooseVariant(page.node, link.step.id, result.asset)
                else void act.setCurrent(page.node, index)
              }}
            >
              {still && <img src={thumbUrl(still)} alt="" draggable={false} />}
            </button>
          )
        })}
      </div>
    </section>
  )
}

function StepBody({
  store,
  page,
  step,
  settings,
  check,
}: {
  store: Store
  page: EditPage
  step: Step
  settings: Step['settings']
  check: StepCheck | undefined
}) {
  const kind = page.c
  const input = inputSize(frames(page.p).links, page.checks.checks, step.id)
  // The frame already on the page is enough for field controls while the preceding step is waiting.
  const frame = page.link?.in
  const fieldInput = input ?? (frame ? { width: frame.width, height: frame.height, duration: frame.duration } : null)
  const tool = toolIn(kind)
  const mask = maskIn(kind, settings)
  const area =
    !page.hand && tool ? (
      <button className="edit-panel-mask" onClick={page.do.fix}>
        {mask && <img src={assetUrl(mask)} alt="" />}
        {{ mask: '修改选区', pad: '修改扩图范围', crop: '修改裁剪范围', trim: '修改修剪范围' }[tool.type]}
      </button>
    ) : undefined
  return (
    <>
      {kind ? (
        <StepSettings
          store={store}
          step={kind}
          settings={settings}
          input={fieldInput && { ...fieldInput, kind: mediaOf(page.doc) }}
          check={check}
          models={store.state.backend}
          area={area}
          onChange={(next) => page.writer.set(stepSchema.shape.settings.parse(next))}
          onType={(next, composing) => (composing ? page.writer.hold() : page.writer.type(stepSchema.shape.settings.parse(next)))}
          onLeave={() => page.writer.leave()}
        />
      ) : (
        <p className="quiet">这个步骤来自未安装或已停用的插件。</p>
      )}
      {check?.note && <p className="quiet">{check.note}</p>}
    </>
  )
}
