/**
 * The right side of a picture's page: what the tool in hand will do, or the state looked at, with what it made, and at
 * its foot the one bright button, named by what it does, with what that takes and costs. What keeps it from working
 * stands in a line over it (EditReason.tsx).
 */
import { useEffect, useState } from 'react'
import { assetUrl, thumbUrl } from '@picreation/kernel/shared/api'
import { stillOf } from '@picreation/kernel/shared/media'
import { offerWords } from '@picreation/kernel/shared/places'
import { stepsOf, stepsToRun, stepSchema, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import { fieldBlocker } from '@picreation/plugin-api'
import * as act from '../actions'
import { api } from '../bridge'
import { setSince, useIsSaving } from '../film/project'
import { Again, Check, Download, Eye, Off, Pencil, Spark } from '../icons'
import { openPanel } from '../panels'
import { Said } from '../said'
import { holds, lostStep, ordersAgain, useStore, type Store } from '../store'
import { useIsStoring, useUnstored } from '../unsaved'
import { Switch } from '../ui/inputs'
import { blockedTip, ORDERS_AGAIN, Stat, Unavailable } from '../ui/labels'
import { ImportedPanel, OriginalPanel } from './BasePicture'
import { MenuAction } from './controls'
import { cropSize, turnCrop, turnOf, turnSize, useDraggedCrop, type Crop } from './CropTool'
import { Bright, BusyAction, PagePanel, Percent, Progress, StopAction, StoppedOr } from './EditFoot'
import { frames, inputSize, mediaOf, taskBlocker, toolIn, useToolNeeds, type FrameLink, type StepKinds } from './EditLayer'
import { atOnce, hinted, marksAlone, maskIn, resets, sameResult, unmasked, weighed, type StepDef } from './editPage'
import { stepIcon } from './EditRail'
import { useStepReason } from './EditReason'
import { fetchTip, fetchWord, LackingLine, useFirstUse } from './FirstUse'
import type { EditPage } from './hooks/useEditPage'
import { useFindsObject, useIsDrawing, useMaskTool, useWorksAtOnce, workAtOnce } from './MaskTool'
import { MissingStep } from './MissingNode'
import { OBJECT_TASK } from './objectPlace'
import { PictureResults } from './PictureResults'
import { awayTip, costless, Estimate, useStepsPrice, waitLabel, waitTip } from './RecipeBar'
import { stepContext } from './StateRow'
import { StepSettings, type Sides } from './StepForm'
import { blockerWords, isBusy, offerOf, stepName } from './stepState'

type Settings = Step['settings']

export function EditPanel({ store, page, kinds }: { store: Store; page: EditPage; kinds: StepKinds }) {
  const { link, doc } = page
  if (link) return <StepPanel store={store} page={page} link={link} kinds={kinds} />
  return doc.recipe ? <OriginalPanel store={store} page={page} recipe={doc.recipe} /> : <ImportedPanel store={store} page={page} />
}

/** How long, in ms, the kernel may take to start a run before the panel says that it is being started. */
const AT_ONCE_MS = 300

/** Whether `on` has been so for longer than what comes at once. */
function useTakesLong(on: boolean): boolean {
  const [long, setLong] = useState(false)
  useEffect(() => {
    if (!on) return
    const timer = setTimeout(() => setLong(true), AT_ONCE_MS)
    return () => {
      clearTimeout(timer)
      setLong(false)
    }
  }, [on])
  return on && long
}

function StepPanel({ store, page, link, kinds }: { store: Store; page: EditPage; link: FrameLink; kinds: StepKinds }) {
  const { c, run, hand, checks } = page
  const { step } = link
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run')) && mayEdit
  const mayInstall = useStore(store, (s) => holds(s, 'admin'))
  const backend = useStore(store, (s) => s.backend)
  const selects = useMaskTool().mode === 'object' && taskBlocker(OBJECT_TASK, backend, mayInstall) === undefined
  const tool = toolIn(c)
  const field = tool?.key
  // A stroke just let go is set once it is stored, and an object clicked once it is found: the button counts either as
  // there, and its press waits for it. One that could not be stored is painted too, and is stored again with the press.
  const marking = [useIsStoring(page.file), useFindsObject(), useUnstored(page.file) !== undefined].includes(true)
  const isSaving = useIsSaving(store, page.node)
  const pending = marking || isSaving
  const { links } = frames(page.p)
  const check = checks.checks.get(step.id)
  // A step saved by an older version of its plugin shows as the plugin brings it up to date.
  const older = c && step.version !== c.data.version && check?.settings
  const settings = older ? { ...stepSchema.shape.settings.parse(older), ...setSince(store, page.node, step.id) } : step.settings
  // What the tool made before its press was undone comes back as it is, for nothing.
  const undone = !page.own && link.fresh && !pending
  const toRun = undone ? [] : stepsToRun(links, { until: step.id, again: true })
  // A job one of them lost is waited for alone; those after it run once it is there, at the price the button then says.
  // Its own is of what it was set to before a change on its way, which orders another.
  const lost = useStore(store, (s) => lostStep(s, page.node, pending ? toRun.filter((l) => l.step.id !== step.id) : toRun))
  const again = useStore(store, (s) => ordersAgain(s, run)) && run?.kind === 'steps'
  // A run that stopped as a step costs more than the panel said asks that price, for it alone, of the next press.
  const stopped = run?.state === 'failed' ? toRun.find((l) => l.step.id === run.step?.id) : undefined
  const asked = run?.state === 'failed' && run.retry && stopped ? offerOf(run.retry, stopped.step.id) : undefined
  const priced = useStepsPrice(
    store,
    toRun.map((l) => {
      const c = l.step.id === step.id ? weighed(check) : checks.checks.get(l.step.id)
      if (!c || !asked || l !== stopped) return c
      const { unpriced: _, ...told } = c
      return { ...told, costs: asked.cost }
    }),
  )
  // Not known in part, what it all costs is not known.
  const dearer = priced && asked && { ...priced, free: false, ...(asked.cost.length ? {} : { costs: [] }) }
  const price = undone ? { costs: [], places: {}, free: true, rate: null } : (dearer ?? priced)

  // What works at once has nothing to start: its button ends it, whether the run of the last change is over or not. One
  // that works on each mark shows that run as any other, with 停止, as it takes an engine seconds.
  const instant = mayRun && hand !== null && (isBusy(run) ? page.instant && ofStep(page, step) : page.instant || page.once)
  const own = act.ownModel(store, page.p.recipe)
  const noMask = !!c && unmasked(c.data, settings, own, backend)
  const required = c && fieldBlocker(c.data, marking ? { ...settings, [field!]: settings[field!] ?? true } : settings, noMask)
  const same = c && link.fresh ? sameResult(c, link.used, { settings, models: backend, own, check }) : undefined
  const why = c?.enabled && mayRun && !instant && !lost ? offWhy(c) : undefined
  // A tool in hand that has yet to make anything stands on the state looked at, whose result is the one in view.
  const { note } = (link.used ?? links.find((l) => l.step.id === page.step)?.used)?.made ?? {}
  const { tasks, need, both } = useToolNeeds(store, page, settings)
  const lacking = useFirstUse(store, tasks)
  const told = c?.enabled && mayEdit && !undone ? lacking : undefined
  // What can be fetched is what the button does first, and the step's own work after it where that is all it waits for.
  const fetching = told?.why === undefined ? told : undefined
  const goes = mayRun && step.on && !required && same === undefined && toRun.length === 1
  const reason = useStepReason(store, page, step, settings, kinds, fetching ? undefined : why, need !== undefined)
  // What the step needs on this machine is told in the panel: one folded away opens for it, and stays as it is then left.
  const asks = need !== undefined && (!need.setup || need.setup.state === 'missing')
  useEffect(() => {
    if (asks) openPanel(store, 'right', true)
  }, [store, asks, both, step.id])
  const isDrawing = useIsDrawing()
  const isHeld = lacking ? lacking.working : isDrawing || pending || !checks.checked || check?.cause === 'starting' || isBusy(run)
  useEffect(() => {
    if (isHeld) return
    if (page.preview && mayRun && !lost && check && !check.blocker && !check.waits && !check.runs?.length && price && costless(price)) {
      page.preview()
      return
    }
    if (!page.due) return
    // Nobody saw a price: what costs, or is not weighed, waits for a press of the button that names it.
    if (c?.enabled && !lacking && !lost && offWhy(c) === undefined && price && costless(price)) {
      void page.do.run(price.places).catch(act.failed)
    } else page.do.wait(false)
  })

  /** Why the button of a step of `c` would do nothing, or nothing new. */
  function offWhy(c: StepDef): string | undefined {
    if (undone) return undefined
    if (!step.on) return blockedTip('off', '启用后才能运行')
    const needed = c.data.needs.map((task) => taskBlocker(task, backend, mayInstall)).find((word) => word !== undefined)
    if (needed !== undefined) return needed
    if (checks.problem !== undefined) return `无法检查这一步：${checks.problem.message}`
    // Something besides that keeps it from running, which the person mends first: nothing filled in would help.
    if (required) return (check?.cause === 'starting' ? undefined : check?.cause && blockerWords(check)?.tip) ?? asMarked(required)
    // A file alone is no proof that a first stroke left anything selected.
    if (tool?.type === 'mask' && atOnce(c) && (pending || !checks.checked || !check)) return '正在检查选区…'
    // What was checked before the last change says nothing of what is set now.
    if (pending) return undefined
    if (same !== undefined || !checks.checked) return same
    if (check?.blocker !== undefined) {
      if (check.cause === 'starting') return `${check.blocker}…`
      return check.cause === undefined ? asMarked(check.blocker) : blockerWords(check)?.tip
    }
    return undefined
  }

  /** `text`, why the button is off, as the way to mark in hand has it: with 选择对象 there is nothing to paint. */
  function asMarked(text: string): string {
    const marks = tool && c?.data.settings[tool.key]
    return selects && marks?.type === 'mask' && marks.required === text ? `点选要${c?.data.verb ?? c?.data.name}的对象` : text
  }

  const isStarting = useTakesLong(page.starting) && !isBusy(run)
  const busy = isStarting || (!instant && isBusy(run))
  // A crop tells what its frame keeps as it is dragged and at once when it is let go; the check answers a moment later.
  const dragged = useDraggedCrop()
  const cut = tool?.type === 'crop' ? (inputSize(links, checks.checks, step.id) ?? link.in) : undefined
  const turned = turnOf(c?.data.settings ?? {}, settings)
  const keeps = cut && cropSize(dragged === undefined ? turnCrop(settings[field!] as Crop | null, turned) : dragged, turnSize(cut, turned))
  const settled = dragged === undefined && !pending && checks.checked
  const size = settled ? (check?.output ?? keeps) : (keeps ?? check?.output)
  const resized = size && (cut || (link.in && (size.width !== link.in.width || size.height !== link.in.height)))
  const foot = (
    <>
      {reason}
      {isStarting ? (
        <span className="run-estimate">准备中</span>
      ) : busy ? (
        <Progress store={store} page={page} />
      ) : fetching?.working && fetching.bar ? (
        <Percent label={fetching.bar.label} share={fetching.bar.value / fetching.bar.max} />
      ) : (
        mayRun && !instant && !lost && c?.enabled && price && <Estimate estimate={price} {...price} />
      )}
      {!busy && resized && (
        <Stat label="尺寸" mono>
          {size.width} × {size.height}
        </Stat>
      )}
    </>
  )
  const action = isStarting ? (
    <StopAction onStop={undefined} />
  ) : busy ? (
    mayRun && <BusyAction store={store} page={page} />
  ) : !mayRun || !c?.enabled ? undefined : fetching?.working ? (
    <StopAction onStop={fetching.stop} />
  ) : fetching ? (
    <Bright
      store={store}
      icon={<Download />}
      label={fetchWord(fetching, goes ? `${fetching.verb}并${c.data.verb ?? c.data.name}` : undefined)}
      about={fetchTip(fetching)}
      onPress={() => {
        fetching.start()
        page.do.wait(goes)
      }}
    />
  ) : instant ? (
    <Bright store={store} icon={<Check />} label="完成" keys="putToolAway" onPress={() => page.do.putAway()} />
  ) : (
    <StoppedOr store={store} id={page.node}>
      {lost ? (
        <Bright
          store={store}
          icon={<Again />}
          label={waitLabel(lost)}
          about={waitTip(lost)}
          off={lost.away && blockedTip('off', awayTip(lost))}
          onPress={() => void api.reconnect(lost.id).catch(act.failed)}
        />
      ) : (
        <Bright
          store={store}
          icon={<Spark />}
          label={c.data.verb ?? c.data.name}
          about={[asked && offerWords(asked), again && stopped && ORDERS_AGAIN].filter(Boolean).join('\n') || undefined}
          off={why}
          price={price}
          onPress={() => void page.do.run({ ...price?.places, ...asked?.places }).catch(act.failed)}
        />
      )}
    </StoppedOr>
  )
  const shown = reason || busy || action || (!busy && resized)

  const change = (each: (s: Step) => Step[]) => act.setSteps(store, page.node, stepsOf(page.doc).flatMap(each))
  const back = c ? resets(c, settings) : {}
  const menu =
    mayEdit && !busy && (page.own || Object.keys(back).length > 0)
      ? (close: () => void) => (
          <>
            {page.own && (
              <MenuAction
                icon={step.on ? <Off /> : <Eye />}
                label={step.on ? '停用' : '启用'}
                onPick={() => {
                  close()
                  change((s) => [s.id === step.id ? { ...s, on: !s.on } : s])
                }}
              />
            )}
            {Object.keys(back).length > 0 && (
              <MenuAction
                icon={<Again />}
                label="还原设置"
                onPick={() => {
                  close()
                  page.set.now(back)
                }}
              />
            )}
          </>
        )
      : undefined
  return (
    <PagePanel
      store={store}
      page={page}
      {...(c && { icon: stepIcon(c) })}
      name={stepName(kinds, step.kind)}
      context={<span className="edit-context">{stepContext(page, links, kinds)}</span>}
      menu={menu}
      {...(shown && { foot, action })}
    >
      {told && (
        <LackingLine lacking={told}>
          <Said text={told.problem?.detail} />
        </LackingLine>
      )}
      <PictureResults store={store} page={page} mayEdit={mayEdit} />
      {note && <p className="quiet">{note}</p>}
      {c?.enabled ? (
        <fieldset className="edit-fields" disabled={!mayEdit}>
          <StepBody
            store={store}
            page={page}
            c={c}
            settings={settings}
            check={check}
            mayEdit={mayEdit}
            mayRun={mayRun}
            paid={!!price && !costless(price)}
          />
        </fieldset>
      ) : (
        <MissingStep
          store={store}
          plugin={step.kind.slice(0, step.kind.indexOf(':'))}
          {...(mayEdit && { onRemove: () => change((s) => (s.id === step.id ? [] : [s])) })}
        />
      )}
    </PagePanel>
  )
}

/** Whether the picture's run is of `step` alone, as a tool that works at once starts one with every change. */
const ofStep = ({ run }: EditPage, step: Step): boolean =>
  run?.kind === 'steps' && (run.state === 'queued' ? !run.paused : run.state === 'running' && (!run.step || run.step.id === step.id))

function StepBody({
  store,
  page,
  c,
  settings,
  check,
  mayEdit,
  mayRun,
  paid,
}: {
  store: Store
  page: EditPage
  c: StepDef
  settings: Settings
  check: StepCheck | undefined
  mayEdit: boolean
  mayRun: boolean
  /** What its button runs costs. */
  paid: boolean
}) {
  const { link, hand, set } = page
  const tool = toolIn(c)
  // The picture the tool is on already says enough for the fields while a step before is to run first.
  const frame = link?.in
  const input = link ? inputSize(frames(page.p).links, page.checks.checks, link.step.id) : null
  const size = input ?? (frame ? { width: frame.width, height: frame.height, duration: frame.duration } : null)
  const settled = stepSchema.shape.settings
  // In hand, a tool has its own ways: over the picture for a mask, and for a frame here in the panel.
  const area =
    tool && (!hand || (hand.fix && tool.type === 'mask')) ? (
      <Area
        page={page}
        c={c}
        tool={tool}
        settings={settings}
        mayEdit={mayEdit}
        hint={hinted(c.data, settings, check, store.state.backend)}
      />
    ) : hand && mayRun && marksAlone(c) ? (
      <EachMark verb={c.data.verb ?? c.data.name} paid={paid} />
    ) : undefined
  return (
    <>
      {/* A form of its own for each step and tool: the words of the next take the keys, and those of the last end with it. */}
      <StepSettings
        key={link?.step.id}
        store={store}
        step={c}
        settings={settings}
        input={size && { ...size, kind: mediaOf(page.doc) }}
        check={check}
        models={store.state.backend}
        own={act.ownModel(store, page.p.recipe)}
        {...(area ? { area } : {})}
        onChange={(next) => set.now(settled.parse(next))}
        onType={(next, composing) => !composing && set.typed(settled.parse(next))}
        onLeave={set.left}
      />
      {check?.note && <p className="quiet">{check.note}</p>}
    </>
  )
}

/** Whether the tool in hand works on each mark as soon as it is made, which it does only for nothing. */
function EachMark({ verb, paid }: { verb: string; paid: boolean }) {
  const label = `选好后立即${verb}`
  const isOn = useWorksAtOnce()
  return (
    <div className="field">
      <span className="label">选区</span>
      <span className="step-switch">
        {label}
        {paid ? (
          <Unavailable look="ui-switch" reason="unsupported" label={label} why="付费的运行需要手动开始">
            <span className="ui-switch-thumb" />
          </Unavailable>
        ) : (
          <Switch checked={isOn} label={label} onChange={workAtOnce} />
        )}
      </span>
    </div>
  )
}

/** The size a small picture of an area is drawn in, in px. */
const STILL = { w: 120, h: 67 }

/** The part a step has of its picture, small: the mask on it, the frame kept or the border added; and the way to change it. */
function Area({
  page: { link, hand, do: acts },
  c,
  tool,
  settings,
  mayEdit,
  hint,
}: {
  page: EditPage
  c: StepDef
  tool: NonNullable<ReturnType<typeof toolIn>>
  settings: Settings
  mayEdit: boolean
  /** Whether the model may change what is round the mask too, where that is to be said. */
  hint: boolean | undefined
}) {
  const mask = maskIn(c, settings)
  const field = c.data.settings[tool.key]
  const crop = tool.type === 'crop' ? (settings[tool.key] as Crop | null) : null
  const pad = tool.type === 'pad' ? (settings[tool.key] as Sides) : { left: 0, top: 0, right: 0, bottom: 0 }
  const frame = link?.in
  const still = frame && stillOf(frame)
  // A whole picture kept, or none marked, is no part to show.
  const any = tool.type === 'mask' ? mask !== null : tool.type === 'crop' ? crop !== null : tool.type === 'pad'
  const [w, h] = frame ? [frame.width + pad.left + pad.right, frame.height + pad.top + pad.bottom] : [1, 1]
  const by = Math.min(STILL.w / w, STILL.h / h)
  return (
    <div className="field">
      <span className="label">{tool.type === 'mask' ? '选区' : field && 'title' in field ? field.title : c.data.name}</span>
      <span className="edit-area">
        {any && still && (
          <span className={`edit-area-still ${tool.type}`} style={{ width: w * by, height: h * by }}>
            <img
              src={thumbUrl(still)}
              alt=""
              draggable={false}
              style={{ left: pad.left * by, top: pad.top * by, width: frame.width * by, height: frame.height * by }}
            />
            {mask !== null && <img className="edit-area-mask" src={assetUrl(mask)} alt="" draggable={false} />}
            {crop && (
              <i style={{ left: `${crop.x * 100}%`, top: `${crop.y * 100}%`, width: `${crop.w * 100}%`, height: `${crop.h * 100}%` }} />
            )}
          </span>
        )}
        {mayEdit && (
          <button className="edit-action quiet" aria-pressed={hand?.fix === true} onClick={acts.fix}>
            <Pencil />
            {any || tool.type === 'trim' ? '修改' : '添加'}
          </button>
        )}
      </span>
      {mask !== null && hint !== undefined && <p className="quiet">{hint ? '选区只作提示，周围也可能改动' : '只改动选区内'}</p>}
    </div>
  )
}
