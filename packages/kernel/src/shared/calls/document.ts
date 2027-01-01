/** Calls on the open project's document and its runs. */
import type { Outcome, Undone } from '@picreation/core'
import type { Cost, JobStatus } from '@picreation/plugin-api'
import { z } from 'zod'
import { risks, risksBy } from '../actions'
import type { ActivityChange } from '../activity'
import type { PipelineInfo, Session } from '../api'
import { imageParamsSchema, inputSchema, recipeSchema } from '../image'
import { shownPriceSchema, shownSchema, type JobCheck } from '../places'
import { listedSchema, toolSchema, type StepCheck } from '../steps'
import { call, nodeId, nodeIds, type CallTable } from '../rpc'

/**
 * A write the person at a page was asked about first, such as an undo that would delete what someone edited since or a
 * deletion of someone else's pictures, and did not agree to (or did not answer): nothing changed.
 */
export type Declined = { ok: false; code: 'declined'; message: string; rev: number }

/**
 * An edit of a film the project has since `rev`, but could not write to its file, with why and what the system said of it.
 * Sent again under its `id`, it is tried once more.
 */
export type Unsaved = { ok: false; code: 'unsaved'; message: string; detail?: string | undefined; rev: number }

/** What an undo by the person at a page comes to. */
export type UndoOutcome = Outcome | Declined

/** The result of an undo that took back a turn of the person's 小派 as their newest step. */
export interface TurnUndone extends Undone {
  turn: string
  /** Its runs cost money, which no undo gives back. */
  paid?: true
}

/**
 * An undo of parts of 活动 that did not happen as someone has changed the same since: which fields, from what the undone
 * steps left there to what is there now, and as `card` each card it would delete that someone has edited.
 */
export type EditedSince = { ok: false; code: 'edited'; message: string; edits: ActivityChange[]; rev: number }

/** The revision the page last saw; a write based on an older one is refused. */
const baseRev = z.int().nonnegative().optional()

/** The one step an undo or a redo is for, by the revision it last wrote at. */
const step = z.strictObject({ step: z.int().positive() }).optional()

/** A command a page runs, without the actor, which the kernel fills in. */
export const request = z.strictObject({ command: z.string().min(1), args: z.unknown(), baseRev })

/** A click on a picture to select an object: where, as shares of its width and height, and whether it adds or excludes. */
const objectPoint = z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), include: z.boolean() })
export type ObjectPoint = z.infer<typeof objectPoint>

/** Why a click was not sent to a place that asks more than was agreed to, with what one costs there now, where that is known. */
export interface Dearer {
  why: string
  cost?: Cost
}

/** A picture about to be added with the inputs of picture `on` and a recipe of its own. */
const planned = z.strictObject({ on: nodeId, recipe: recipeSchema, price: shownPriceSchema.optional() })

export const documentCalls = {
  session: call({ scope: 'view', offline: 'refresh' }).returns<Session>({ plumbing: 'What a page starts from' }),
  /**
   * Runs a command as the person at the keyboard; the kernel fills in the actor, so a page cannot claim another. Its
   * scope is only the least: the command's effect also needs `edit` (edit, destructive) or `run`. On a server's
   * kernel, deleting pictures someone else started, or results of them, asks the person first. Sent again under its `id`
   * after no answer came, a command is run once (`Invocation.id`). The commands a page sends with one `visit`, a new id
   * each time the person goes into a field, undo as one step, however often they paused; so do a mark and the run it
   * starts by itself, whose visit is their edit step's id.
   */
  execute: call(
    'view',
    request.extend({
      documentId: z.string().min(1).optional(),
      id: z.string().min(1).max(64).optional(),
      visit: z.string().min(1).max(64).optional(),
    }),
  ).returns<Outcome | Declined | Unsaved>({ plumbing: 'Carries a document command, each an action of its own' }),
  /**
   * Takes back the person's newest step (`undoTarget`), or brings back what they last took back of an agent's; where that
   * deletes what someone else edited since, it asks them first. With `step`, the revision the step the page means last
   * wrote at (`History.undoRev`), it is refused as `other_step` when it would take back another.
   */
  undo: call({ scope: 'edit', offline: 'each' }, baseRev, step).returns<UndoOutcome>({
    title: '撤销',
    at: 'canvas',
    risks: [],
    undo: { by: 'redo' },
  }),
  /** Does again what the person's `undo` took back last; with `step` (`History.redoRev`), only that, as `undo` does. */
  redo: call({ scope: 'edit', offline: 'each' }, baseRev, step).returns<Outcome>({
    title: '重做',
    at: 'canvas',
    risks: [],
    undo: { by: 'undo' },
  }),
  /** Takes back the newest step of `turn` wherever it is in history, leaving later steps, and asks as `undo` does. */
  undoTurn: call('edit', z.string().min(1)).returns<UndoOutcome>({ title: '撤销这一轮', at: 'agent', risks: [], undo: { by: 'undo' } }),
  /**
   * Takes back all that `task`, an agent's turn or task, did to the document, wherever it is in history, as one step of
   * the person's who asks, which their undo brings back; with `cards`, all it did to those. A card that still shows a
   * picture the task made in the place of another shows that one again. There is no undo of one call of a
   * task: its calls are one step. It answers `edited` where someone has changed the same since, which `edited` then answers
   * with the revision it was told at: `keep` that, or `replace` it by what was there before; it is `edited` again when any
   * of it was changed after that revision. A task from before the project was opened has no step any more
   * (`ActivityView.steps`): there is `nothing_to_undo`.
   */
  undoTask: call(
    'edit',
    z.strictObject({
      task: z.string().min(1).meta(risks()),
      cards: z.array(z.string().min(1)).min(1).max(5_000).optional().meta(risks()),
      edited: z
        .strictObject({
          choice: z.enum(['keep', 'replace']).meta(risksBy({ keep: [], replace: ['overwrite'] })),
          rev: z.int().nonnegative().meta(risks()),
        })
        .optional(),
    }),
  ).returns<UndoOutcome | EditedSince>({ title: '撤销 Agent 的修改', at: 'agent', risks: 'fields', undo: { by: 'undo' } }),
  /**
   * Starts the pictures, asking the person at this page first when they would take the project past its budget; a run
   * not agreed to is refused and nothing starts. `planned` pictures, about to be added, are weighed with them as one,
   * so a set declined is never added; the grant returned starts those, once added, without asking again about the
   * budget. A picture with a job that was lost (`OpenRequest.reconnects`) waits for that, at no cost, unless `anew`
   * orders another. `shown` is, by picture, where the page said its edit steps go, as `runSteps` takes it, and `prices`
   * what it said making the picture itself costs, with a `grant` too: a run stops before a picture whose price is another
   * by then, or was not shown, and names it, once for all of these that would. With `missing`, for shots of a film that
   * have no picture yet, one whose shot has got one by the time its turn comes, or gets it of another card, is left out
   * and costs nothing.
   */
  run: call(
    { scope: 'run', spending: '生成' },
    nodeIds,
    z
      .strictObject({
        planned: z.array(planned).optional(),
        grant: z.string().optional(),
        anew: z.literal(true).optional(),
        missing: z.literal(true).optional(),
        shown: z.record(z.string(), shownSchema).optional(),
        prices: z.record(z.string(), shownPriceSchema).optional(),
      })
      .optional(),
  ).returns<{ grant?: string }>({
    title: '生成',
    at: 'canvas',
    risks: ['money', 'send', 'code'],
    undo: 'none',
    note: '在云端平台上运行时会花钱，提示词和输入图会发给平台；视频和本机引擎缺少运行环境（如 FFmpeg）时会先下载安装',
  }),
  cancel: call('run', nodeId).returns({
    title: '取消生成',
    at: 'queue',
    risks: ['interrupt'],
    undo: 'none',
    note: '平台上已经开始的任务可能仍会计费',
  }),
  /**
   * Restarts what does not answer that runs on it were called off (`RunState.unanswered`), which ends whatever else it
   * does; nothing once it has answered after all.
   */
  restartEngine: call('run').returns({
    title: '重新启动引擎',
    at: 'queue',
    risks: ['interrupt'],
    undo: 'none',
    note: '只重启没有响应取消的引擎，它正在做的其他任务也会中断',
  }),
  /**
   * Lets the runs of these pictures go that were held after a restart (`RunState.paused`), those the caller started; on
   * a server, someone else's stays held, as it spends their money. It asks past the budget as `run` does, weighing each
   * at what is left of it. `shown` and `prices` are, as `run` takes them, what the page said it costs, of a run that was
   * held to none as it was started (`RunState.asks`).
   */
  continueRuns: call(
    { scope: 'run', spending: '生成' },
    nodeIds,
    z
      .strictObject({
        shown: z.record(z.string(), shownSchema).optional(),
        prices: z.record(z.string(), shownPriceSchema).optional(),
      })
      .optional(),
  ).returns({
    title: '继续',
    at: 'queue',
    risks: ['money', 'send', 'code'],
    undo: { by: 'cancel' },
    note: '重启后暂停的任务从这里继续，花费和生成时一样；视频和本机引擎缺少运行环境（如 FFmpeg）时会先下载安装',
  }),
  /** Goes on waiting for the job of one of the caller's open requests (`OpenRequest.reconnects`), at no cost. */
  reconnect: call('run', z.uuid()).returns({
    title: '重新连接',
    at: 'queue',
    risks: ['code'],
    undo: 'none',
    note: '继续等待已提交的任务，不会再次计费；取回后接着运行免费的编辑步骤，缺少运行环境（如 FFmpeg）时会先下载安装',
  }),
  /** Asks the platform where the job of an open request stands, and fetches what it made when it is done. */
  checkRequest: call('run', z.uuid()).returns<JobStatus>({
    title: '查询平台',
    at: 'queue',
    risks: ['code'],
    undo: 'none',
    note: '任务已完成时，结果会一并取回；取回后接着运行免费的编辑步骤，缺少运行环境（如 FFmpeg）时会先下载安装',
  }),
  dismissRequest: call('run', z.uuid()).returns({
    title: '移出列表',
    at: 'queue',
    risks: ['purge'],
    undo: 'none',
    note: '平台上的任务不会取消，可能仍在计费；还没取回的结果之后也取不回了',
  }),
  /** Writes the open requests down again, once that failed (`OpenRequest.unsaved`). */
  saveRequests: call('run').returns({ title: '重新保存', at: 'queue', risks: [], undo: 'none', note: '把还没有保存的任务记录再保存一次' }),
  /**
   * Runs a picture's edit steps that are out of date, in order, up to the step id given, all of them for null, as one run of
   * that picture; `cancel` stops it. With `again`, the step given runs even when it is current, and its results join
   * those it has. It asks past the budget as `run` does. With `free`, as an instant run of a step that takes a moment
   * sends it, it spends nothing and asks nothing: it ends before the first of the steps that calls an engine or costs
   * anything, or cannot run. `shown` is where the page said each step goes and what it costs there (`StepCheck`), by its id, which is
   * all the person agreed to, nothing when left out: a step that would cost more by now, there or elsewhere, fails,
   * saying what. With the place a run waiting for an engine offers instead (`EngineWait`), that run gives way to this one
   * once it may start.
   */
  runSteps: call(
    { scope: 'run', spending: '运行' },
    nodeId,
    z.string().nullish(),
    z
      .strictObject({
        free: z.literal(true).optional(),
        again: z.literal(true).optional(),
        shown: shownSchema.optional(),
      })
      .optional(),
  ).returns({
    title: '运行编辑步骤',
    at: 'canvas',
    risks: ['money', 'send', 'code'],
    undo: 'none',
    note: '在云端平台上运行时会花钱，图片会发给平台；视频和本机引擎缺少运行环境（如 FFmpeg）时会先下载安装',
  }),
  /**
   * Whether the node's picture would run as it is now, or with `recipe` instead of its own, and about how long it would
   * take and what it would cost.
   */
  check: call('view', nodeId, recipeSchema.optional()).returns<JobCheck>({
    plumbing: 'Shows whether a picture can run and its price before 生成',
    of: 'run',
  }),
  /** The same of a picture that is only being written: `recipe`, fed in their roles by the pictures its `inputs` name. */
  checkNew: call(
    'view',
    recipeSchema,
    z.array(inputSchema.omit({ asset: true })),
    imageParamsSchema.pick({ shotId: true, cast: true, castOut: true }).optional(),
  ).returns<JobCheck>({ plumbing: 'Shows the same of a picture not added yet', of: 'run' }),
  /**
   * What the node's picture would run as now, read-only, with no paths or credentials in it; see PipelineInfo. With a
   * result's index, what made that result: the recipe and the input pictures it was made from.
   */
  pipeline: call('view', nodeId, z.int().min(0).optional()).returns<PipelineInfo>({
    title: '查看提交内容',
    at: 'canvas',
    risks: [],
    undo: 'look',
  }),
  /**
   * Puts what the node's picture would run as now into its engine's own editor, such as a workflow into ComfyUI's list,
   * and answers the address of the engine's page to open. Nothing is uploaded or paid for; it needs `run`, as it writes
   * into the engine.
   */
  engineEdit: call('run', nodeId).returns<{ url: string }>({
    title: '在引擎中打开',
    at: 'canvas',
    risks: ['overwrite'],
    undo: 'none',
    note: '在引擎里存一份这张图的工作流，换掉之前存的同名那份，再打开它的页面',
  }),
  /**
   * What each of a picture's edit steps would do as it is now: why it cannot run, the size it makes, what its engine
   * calls would cost and who runs them. With a `tool`, the steps up to where it works, and last the one it would add;
   * with `anew`, as they would be after a run that makes the picture first.
   */
  checkSteps: call('view', nodeId, z.strictObject({ tool: toolSchema.optional(), anew: z.literal(true).optional() }).optional()).returns<
    StepCheck[]
  >({ plumbing: 'Shows what each edit step would do and its price', of: 'runSteps' }),
  /**
   * Selects the object at `points` of the project's picture `asset` by the engine task `segment`, for a mask step's
   * object tool: the id of a new asset, a gray mask of the object (white) at the picture's size. With no points it has
   * the engine look at the picture before the first click, where one of this machine would answer for nothing, and there
   * is no mask. Given a place, that one selects, as one that costs does only when the person chose it (`SMALL_TOOLS`).
   * Where it asks more than the prices given with it, nothing is sent, and the answer is why, with what it asks now.
   */
  selectObject: call({ scope: 'edit', spending: '选择' }, z.string(), z.array(objectPoint).max(64), listedSchema.optional()).returns<
    string | null | Dearer
  >({
    title: '选择对象',
    at: 'canvas',
    risks: ['money', 'send'],
    undo: 'look',
    note: '得到的蒙版要另外存进步骤；选了云端模型时会花钱，图片会发给平台',
  }),
  /**
   * The depth map of the project's picture `asset`, gray, the nearest white, as the id of an asset: what a layout input
   * that is a photo is followed by. An engine reads it the first time it is asked for; refused, with what is lacking,
   * while none can.
   */
  depthMap: call('edit', z.string()).returns<string>({ plumbing: 'The card shows the depth of its 构图 picture by itself, at no cost' }),
} satisfies CallTable
