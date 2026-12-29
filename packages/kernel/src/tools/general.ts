/** The catalogue tools share the page's handlers. Each line is a call of its own to the dispatcher, not a grant to a batch. */
import { equal, isPlainObject, type Change, type Effect, type ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { isSecret } from '../activityChanges'
import { EFFECT_SCOPE, refusal } from '../auth'
import { chooseModel, computeRefusal, matchesCompute, selectedOffering } from '../computeTarget'
import { othersPictures } from '../othersPictures'
import { givenArgs, ownFolder } from '../ownFolder'
import { nameIn } from '../plain'
import { ADMIN_CALLS } from '../shared/admin'
import { CALLS } from '../shared/api'
import { workerCalls } from '../shared/calls/worker'
import { risksOf, type CatalogueEntry } from '../shared/catalogue'
import { GATEWAY_CALLS } from '../shared/gateway'
import { readImage } from '../shared/image'
import type { AddedMaterial, MaterialEntry, MaterialsPage } from '../shared/materials'
import { modelTitle } from '../shared/models'
import type { QuestionLine } from '../shared/question'
import { worded } from '../shared/reason'
import { KernelError, parseArgs, type CallTable } from '../shared/rpc'
import type { SpendRequest, Spender } from '../spend'
import { agentHistory } from '../undo'
import { actions, personOnly, registerFindAction, resultIndex, resultLookup, settingCall } from './actionIndex'
import { importArgs } from './actionImports'
import { billing, installs, locationTitle, takesFrom, type Act } from './acts'
import { batchResults } from './batchResults'
import { asked, ASKED_KEYWORD } from './asked'
import { Waits } from './consent'
import { commandArgs, documentAction, previewCommand, rollbackActions, suppliesStudioFiles, withDocumentActions } from './documentActions'
import type { Overwrites } from './fresh'
import { longWork } from './longWork'
import { once } from './once'
import { pageInputs } from './pageActions'
import { publicResult, registerReadApp } from './readApp'
import type { JsonSchema, ToolContext, ToolDef, ToolRegistry, ToolResult } from './registry'
import { beforeRuns, checkGeneration, missingFor, runHandles } from './run'

export type Invoke = (entry: CatalogueEntry, args: unknown, ctx: ToolContext) => Promise<unknown>

type Run = Omit<SpendRequest, keyof Spender>
export interface ActionCall {
  def: ToolDef
  nth: number
  document: ProjectDocument
  args: unknown
  schema: JsonSchema
  /** Named positional arguments for the person; the digest still uses the actual ids. */
  gives?: QuestionLine['gives']
  historyRev?: number
  wroteDocument?: boolean
  spent?: Cost[]
  secret: boolean
  check: boolean
  run?: Run
  preview?: unknown
  result?: unknown
  failure?: ActionAnswer
  repeated?: true
  materialsKept?: number
}

export interface ActionAnswer {
  status: 'done' | 'failed' | 'waiting' | 'skipped' | 'check' | 'undone' | 'partial'
  result?: unknown
  reason?: string
}

const line = z.strictObject({
  id: asked('操作', z.string().min(1)),
  args: asked('参数', z.unknown().meta({ writeOnly: true })),
  as: asked(
    '结果名称',
    z
      .string()
      .min(1)
      .regex(/^[^.]+$/)
      .optional(),
  ),
  once: asked('请求号', z.string().min(1).meta({ writeOnly: true }).optional()),
})
const input = z.strictObject({
  lines: asked('操作', z.array(line).min(1)),
  check: asked('仅预览', z.literal(true).optional()),
  all: asked('出错时撤销文档修改', z.literal(true).optional()),
})
type Batch = z.infer<typeof input>
type Line = z.infer<typeof line>

const tables: Partial<Record<CatalogueEntry['source'], CallTable>> = {
  call: CALLS,
  gateway: GATEWAY_CALLS,
  worker: workerCalls,
  admin: ADMIN_CALLS,
}

function available(id: string): CatalogueEntry {
  const entry = actions().get(id)
  if (!entry) throw new KernelError('invalid', 'Not a catalogue action. Use find_action to look it up.')
  if (Object.hasOwn(personOnly, id)) throw new KernelError('forbidden', personOnly[id]!)
  return entry
}

/** A command's effect is its least scope. A page call may have stricter requirements of its own. */
export function checkReach(entry: CatalogueEntry, ctx: Pick<ToolContext, 'principal'>): void {
  const needs = entry.scope ?? EFFECT_SCOPE[entry.effect ?? 'edit']
  if (ctx.principal && !refusal(ctx.principal, needs)) return
  const scope = typeof needs === 'string' ? needs : needs[0]
  const tier = { view: '查看', edit: '编辑', run: '可生成', own: '全部', admin: '全部', sites: '浏览器扩展' }[scope]
  throw new KernelError('forbidden', `${entry.id} needs ${tier} (${scope}). Ask the person to raise this connection’s reach.`)
}

/** Parse a run as its page handler does, but spend as this agent, never as a person at a page. */
function running(id: string, args: unknown, ctx: ToolContext, document: ProjectDocument): Run | undefined {
  const node = (value: string) => (Object.hasOwn(document.nodes, value) ? value : ctx.handles.id('p', value, id))
  if (id === 'run') {
    const [nodes, options] = parseArgs(CALLS.run, args)
    // A page grant only covers a budget estimate. An agent's approval must cover the actual recipe and destination.
    if (options?.grant !== undefined || options?.planned !== undefined)
      throw new KernelError('invalid', 'Create the pictures first, then run their ids or use a $ reference. Page grants are not accepted.')
    return { ...options, kind: 'generate', nodes: nodes.map(node) }
  }
  if (id === 'continueRuns') {
    const [nodes, options] = parseArgs(CALLS.continueRuns, args)
    return { ...options, kind: 'held', nodes: nodes.map(node) }
  }
  if (id === 'runSteps') {
    const [value, until, options] = parseArgs(CALLS.runSteps, args)
    const target = node(value)
    return {
      kind: 'steps',
      nodes: [target],
      ...(until !== undefined && until !== null && { until }),
      ...(options?.free && { free: true }),
      ...(options?.again && { again: true }),
      ...(options?.shown && { shown: { [target]: options.shown } }),
    }
  }
  return undefined
}

const historyCalls = new Set(['undo', 'redo', 'undoTask', 'undoTurn'])

/** An action may have tuple arguments: the third argument of saveCredential must never be shown, even on failure. */
function privateInput(entry: CatalogueEntry): boolean {
  return (
    entry.source === 'upload' || ['saveCredential', 'savePluginSetting', 'downloadModel', 'reproduceExample', 'siteStep'].includes(entry.id)
  )
}

/** Positional secrets have no field name for the normal question redactor. Keep them separate from what is agreed to. */
function forQuestion(id: string, args: unknown, secret: boolean) {
  if (!secret || !Array.isArray(args)) return { input: args }
  if (id === 'savePluginSetting') {
    const [plugin, field, value] = args as [string, string, unknown]
    return { 插件: plugin, 设置: field, ...(isSecret(field) ? {} : { 新值: value }), input: args }
  }
  if (id === 'reproduceExample') return { 模型: args[0], 示例: args[1], input: args }
  if (id === 'downloadModel') {
    const [{ offer, files, group }] = args as [{ offer: string; files?: string[]; group?: string }]
    return { 模型: offer, 文件: files, 分组: group, input: args }
  }
  return { input: args }
}

/** Work that outlives its initiating call must store a safe result for wait_for_run, not just return a safe handle. */
function invokePublic(invoke: Invoke, entry: CatalogueEntry, args: unknown, ctx: ToolContext) {
  return longWork(entry, args, ctx, async () => {
    try {
      const result = await invoke(entry, args, ctx)
      if (entry.id === 'queryMaterials' && Array.isArray(args) && args[0].in === 'results' && (result as MaterialsPage).total === 0)
        return publicResult(entry.id, { ...(result as MaterialsPage), hint: resultIndex })
      if (entry.id === 'selectObject' && result && typeof result === 'object' && 'why' in result)
        throw new KernelError(
          'refused',
          `Not selected. Check the new price before trying again: ${JSON.stringify(publicResult(entry.id, result))}`,
        )
      return publicResult(entry.id, result)
    } catch (error) {
      if (!privateInput(entry) || entry.source === 'upload' || error instanceof Waits) throw error
      // An asynchronous failure can otherwise repeat the private input in the job, long after the tool returned.
      throw new KernelError(error instanceof KernelError ? error.code : 'internal', `${entry.title}失败，请检查输入和目标`)
    }
  })
}

function validated(entry: CatalogueEntry, args: unknown, ctx: ToolContext, document?: ProjectDocument): unknown {
  const { source, id } = entry
  if (source === 'command') return commandArgs(entry, args, ctx, document)
  if (id === 'addMaterials' && Array.isArray(args) && Array.isArray(args[0]) && args[0].some(suppliesStudioFiles))
    throw new KernelError('invalid', 'Use edit_studio with project handles, then add the generated result instead of raw studio files.')
  if (source === 'upload' || source === 'shell' || source === 'page') {
    const schema = source === 'upload' ? importArgs : pageInputs[id]
    const parsed = schema?.safeParse(args ?? {})
    if (!parsed?.success) throw new KernelError('invalid', `Check ${id}'s arguments with find_action.`)
    return parsed.data
  }
  const def = tables[source]?.[id]
  if (!def) throw new KernelError('invalid', 'No handler for this action. Look it up with find_action.')
  const own = source === 'call' && ownFolder(ctx.principal)
  const parsed = def.args.safeParse(own ? givenArgs(own, id, args) : args)
  if (!parsed.success) {
    const why = privateInput(entry) ? '' : ` ${z.prettifyError(parsed.error)}`
    throw new KernelError('invalid', `Check ${id}'s argument list with find_action.${why}`)
  }
  // The route accepts the original client representation, including paths relative to the person's own folder.
  return args
}

interface Draft {
  document: ProjectDocument
  since: number
  newId: () => string
  spent: Cost[]
  result?: unknown
}

/** Only the visible names, never local paths, upload details or arbitrary setting values, belong on a task's receipt. */
function actionTitle({ id, title }: CatalogueEntry, args: unknown, ctx: ToolContext): string {
  const label = (value: string) => nameIn(ctx.session.activity?.cut(value) ?? value)
  if (id === 'node.create' && isPlainObject(args) && isPlainObject(args.params)) {
    const name = args.params['name']
    if (typeof name === 'string' && name.trim()) return `${title}「${label(name)}」`
  }
  if (!Array.isArray(args)) return title
  switch (id) {
    case 'saveCredential':
      return `给 ${label(args[0])} ${args[2] ? '存一个密钥' : '清除密钥'}`
    case 'renameProject':
      return `重命名项目为「${label(args[0])}」`
    case 'saveCollection':
      return args[0].name ? `${title}「${label(args[0].name)}」` : title
    default:
      return title
  }
}

function locationChoice(args: unknown, ctx: ToolContext) {
  const [model, backend] = parseArgs(CALLS.runOn, args)
  const info = ctx.offering?.()
  const offered = info?.models.find((m) => m.id === model && m.backend === backend)
  const place = info?.backends.find((b) => b.id === backend)
  const billed = place?.billed ? place.name : ctx.billed?.(backend)
  const label = (value: string) => nameIn(ctx.session.activity?.cut(value) ?? value)
  const name = label(offered?.name && offered.name !== model ? offered.name : modelTitle([], [], { model, refs: [] }))
  const where = label(place?.name ?? billed ?? backend)
  return {
    title: offered ? locationTitle(name, where) : `将「${name}」的运行引擎设为「${where}」`,
    gives: [
      { title: '模型', value: name },
      { title: '运行于', value: where },
    ],
    known: billed !== undefined || ctx.billed ? billing(billed) : undefined,
  }
}

/** Catalogue commands can add cards and replace recipes without going through the specialised tools. */
function checkCompute(ctx: ToolContext, id: string, args: unknown, changes: Change[]): void {
  const { compute } = ctx
  if (!compute) return
  if (id === 'colabGenerate' && compute !== 'cloud') throw computeRefusal(compute)
  if (id === 'runOn') {
    const [model, backend] = parseArgs(CALLS.runOn, args)
    if (!selectedOffering(ctx.offering?.(), compute, backend).models.some((m) => m.id === model)) throw computeRefusal(compute)
  }
  if (id === 'selectObject') {
    const [, , at] = parseArgs(CALLS.selectObject, args)
    if (
      at &&
      !matchesCompute(
        ctx.offering?.().backends.find((b) => b.id === at.on),
        compute,
      )
    )
      throw computeRefusal(compute)
  }
  let offering: ReturnType<typeof selectedOffering> | undefined
  for (const { before, after } of changes) {
    if (!after || !('params' in after)) continue
    const recipe = readImage(after)?.recipe
    if (!recipe || (before && 'params' in before && equal(recipe, readImage(before)?.recipe))) continue
    offering ??= selectedOffering(ctx.offering?.(), compute)
    chooseModel(offering, compute, recipe)
  }
}

function prepare(line: Line, nth: number, ctx: ToolContext, draft: Draft | undefined, invoke: Invoke): ActionCall {
  const check = draft !== undefined
  const requested = available(line.id)
  checkReach(requested, ctx)
  const call = requested.source === 'setting' ? settingCall(requested, line.args) : line
  const entry = requested.id === call.id ? requested : available(call.id)
  if (entry !== requested) checkReach(entry, ctx)
  const { id, source } = entry
  const before = draft?.document ?? ctx.session.bus.document
  const args = validated(entry, call.args, ctx, before)
  const machine = id === 'savePreferences' && Array.isArray(args) && ('remoteMachines' in args[0] || 'pluginsNoticed' in args[0])
  if (machine) checkReach({ ...entry, scope: 'admin' }, ctx)
  const command = source === 'command'
  const run = running(id, args, ctx, before)
  const changes = command ? previewCommand(entry, args, ctx, draft) : []
  checkCompute(ctx, id, args, changes)
  if (check && run?.kind === 'generate') checkGeneration(ctx, run.nodes, run.anew, before)
  const hint = source === 'page' || source === 'shell' || source === 'worker' || id === 'agentPrompt'
  const history = historyCalls.has(id)
  const preview = history ? agentHistory(ctx.session.bus, ctx.actor, id, args) : undefined
  const fix = id === 'applyFix' && Array.isArray(args) ? ctx.session.runs.fix(String(args[0]), Number(args[1])) : undefined
  const targets =
    preview?.targets ??
    run?.nodes ??
    (fix && Array.isArray(args) ? [String(args[0])] : [...new Set(changes.filter((c) => c.table === 'nodes' && c.before).map((c) => c.id))])
  const secret = privateInput(entry)
  const plugin = id === 'runPluginCommand' && Array.isArray(args) ? ctx.pluginEffect?.(String(args[0])) : undefined
  const location = id === 'runOn' ? locationChoice(args, ctx) : undefined
  const free = run?.free || location?.known?.not?.includes('money')
  const pays = !hint && !free && (risksOf(entry, args).includes('money') || plugin === 'run')
  if (pays) checkReach({ ...entry, scope: 'run' }, ctx)
  if (pays && !line.once && !check) throw new KernelError('invalid', `Give ${id} a once key and reuse it on retry.`)
  const effect: Effect = history ? 'destructive' : pays || run ? 'run' : (entry.effect ?? (entry.undo === 'look' ? 'read' : 'edit'))
  const title = location?.title ?? actionTitle(requested, args, ctx)
  const schema: JsonSchema = {
    type: 'object',
    properties: { input: { [ASKED_KEYWORD]: { title: '参数' }, ...(secret && { writeOnly: true }) } },
  }
  // A navigation hint cannot run the command, spend, or send its arguments to the page.
  const act: Act = { does: hint ? { title, undo: 'look', risks: [] } : entry.id, args }
  if (location?.known) act.known = [location.known]
  if (preview?.facts.length) act.known = [{ also: ['overwrite'], facts: preview.facts }]
  if (id === 'machineDownload' || fix?.fix.action.kind === 'machineDownload') {
    const target = fix?.fix.action.kind === 'machineDownload' ? fix.fix.action.machine : Array.isArray(args) ? String(args[0]) : ''
    act.known = [{ also: ['send'], facts: [`如需登录，会把模型网站的登录信息发到机器「${nameIn(target)}」`] }]
  }
  if (
    (id === 'trashProject' && !ctx.principal?.account) ||
    (id === 'cancel' && Array.isArray(args) && ctx.session.runs.origin(String(args[0]))?.actor === ctx.actor)
  )
    act.known = [{ not: ['interrupt'] }]
  if (command && ctx.principal?.account) {
    act.known = [takesFrom(othersPictures(before, { command: id, args }, ctx.principal.account))]
  }
  const materials = id === 'addMaterials' && Array.isArray(args) ? (args[0] as MaterialEntry[]) : undefined
  const def: ToolDef = {
    source: 'builtin',
    name: `action:${id}`,
    title: hint ? `指给你看：${title}` : title,
    description: entry.note ?? title,
    does: [id],
    input: z.unknown(),
    effect: hint ? 'read' : effect,
    admin: machine || requested.scope === 'admin' || entry.scope === 'admin',
    targets: () => targets,
    about: () => (targets.length ? `${id}:${targets.join(',')}` : id),
    async acts(_, current) {
      // Looking up even a still can index other projects' videos. An upload or path can need a newer FFmpeg for HEIC.
      if (materials?.every((item) => 'result' in item)) return [{ ...act, known: [installs(await current.missing('ffmpeg'))] }]
      if (!run) return [act]
      return [{ ...act, spends: run, known: [installs(await missingFor(current, run.nodes, before))] }]
    },
    ...(command && { would: () => ({ changes, rest: {} }) }),
    async run(_, current) {
      let ran = false
      const start = async () => {
        ran = true
        current.signal.throwIfAborted()
        if (!current.stands()) throw new KernelError('refused', 'The mode changed. Submit this line again for review.')
        checkCompute(current, id, args, changes)
        if (run) {
          if (run.kind === 'generate') checkGeneration(current, run.nodes, run.anew)
          const since = Date.now()
          const prior = beforeRuns(current, run.nodes)
          await current.spend(run)
          return { runs: runHandles(current, run.kind, run.nodes, since, prior) }
        }
        if (command) return documentAction(entry, args, current)
        if (preview && current.session.bus.rev !== preview.rev)
          throw new KernelError('conflict', 'The history changed. Read the project again before undoing.')
        if (fix && fix.fix.action.kind !== 'machineDownload') {
          const since = Date.now()
          const prior = beforeRuns(current, targets)
          await invokePublic(invoke, entry, args, current)
          return { runs: runHandles(current, fix.kind, targets, since, prior) }
        }
        if (plugin && Array.isArray(args) && current.pluginEffect?.(String(args[0])) !== plugin)
          throw new KernelError('conflict', 'The plugin command changed. Check it again with find_action.')
        return invokePublic(invoke, entry, args, current)
      }
      const result = pays && line.once ? await once(current, line.once, id, run ?? args, start) : await start()
      if (!ran) prepared.repeated = true
      if (materials && Array.isArray(result)) {
        const kept = new Set<string>()
        let failed = 0
        let project = false
        for (const [index, item] of (result as AddedMaterial[]).entries()) {
          if ('id' in item) kept.add(item.id)
          else {
            failed++
            project ||= 'result' in materials[index]!
          }
        }
        if (kept.size) prepared.materialsKept = kept.size
        if (failed) {
          const text = `添加素材：${result.length - failed} 项成功，${failed} 项失败。`
          prepared.failure = {
            status: failed === result.length ? 'failed' : 'partial',
            result,
            reason: `${text} Check each reason and retry only failed items.${project ? ` ${resultLookup}` : ''}`,
          }
          return { text, isError: true }
        }
      }
      prepared.result = result
      return { text: title }
    },
  }
  const input = preview ? { args, rev: preview.rev } : (run ?? args)
  const prepared: ActionCall = {
    def,
    nth,
    document: before,
    args: forQuestion(id, input, secret),
    ...(location && { gives: location.gives }),
    schema,
    secret,
    check,
    ...(draft && { spent: draft.spent }),
    ...(preview && { historyRev: preview.rev }),
    ...(run && { run }),
  }
  return prepared
}

/** A path reads only properties returned by an earlier line, never the prototype of a value. */
function resolve(value: unknown, named: ReadonlyMap<string, ActionAnswer>, pending: Set<string>): unknown {
  if (typeof value !== 'object' || value === null) return value
  if ('$' in value && typeof value.$ === 'string' && Object.keys(value).length === 1) {
    const [key, ...path] = value.$.split('.')
    const answer = named.get(key!)
    if (!answer) throw new KernelError('invalid', 'A $ reference must name an earlier line’s as field.')
    if (answer.status !== 'done') {
      pending.add(key!)
      return undefined
    }
    let part = answer.result
    for (const field of path) {
      if (part === null || typeof part !== 'object' || !Object.hasOwn(part, field))
        throw new KernelError('invalid', `No such result field in ${key}. Read the result before using it.`)
      part = (part as Record<string, unknown>)[field]
    }
    return part
  }
  let copy: Record<string, unknown> | unknown[] | undefined
  for (const [key, item] of Object.entries(value)) {
    const next = resolve(item, named, pending)
    if (next === item) continue
    copy ??= Array.isArray(value) ? value.slice() : { ...value }
    if (Array.isArray(copy)) copy[Number(key)] = next
    else Object.defineProperty(copy, key, { value: next, enumerable: true, writable: true, configurable: true })
  }
  return copy ?? value
}

async function batch({ lines, check, all }: Batch, ctx: ToolContext, invoke: Invoke): Promise<ToolResult> {
  const named = new Map<string, ActionAnswer>()
  // Neither a deleted card's $ reference nor a literal id copied from another preview can name a new card.
  const draft: Draft | undefined = check
    ? { document: ctx.session.bus.document, since: ctx.session.bus.rev, newId: () => `preview-${randomUUID()}`, spent: [] }
    : undefined
  const answers: (ActionAnswer & { id: string })[] = []
  const mixed = new Set<number>()
  let failed = 0
  const execute = async () => {
    for (const [index, item] of lines.entries()) {
      const { id, as } = item
      if (failed) {
        answers.push({ id, status: 'skipped', reason: `Line ${failed} failed.` })
        continue
      }
      let answer: ActionAnswer
      try {
        ctx.signal.throwIfAborted()
        if (as && named.has(as)) throw new KernelError('invalid', 'Use a different as name for each result.')
        const pending = new Set<string>()
        const args = resolve(item.args, named, pending)
        if (draft) delete draft.result
        if (pending.size) {
          const entry = available(id)
          checkReach(entry, ctx)
          answer = { status: check ? 'check' : 'skipped', reason: `Needs the result of ${[...pending].join(', ')} first.` }
        } else {
          const prepared = prepare({ ...item, args }, index + 1, ctx, draft, invoke)
          answer = await ctx.action!(prepared)
          if (prepared.wroteDocument && actions().get(id)?.source !== 'command' && !historyCalls.has(id)) mixed.add(index)
        }
      } catch (error) {
        if (ctx.signal.aborted) answer = { status: 'failed', reason: 'Stopped.' }
        else {
          if (!(error instanceof KernelError)) throw error
          const { message, detail } = worded(error)
          answer = { status: 'failed', reason: [message, detail].filter(Boolean).join(': ') }
        }
      }
      if (answer.status === 'failed' || answer.status === 'partial') failed = index + 1
      if (as)
        named.set(as, draft && answer.status === 'check' && draft.result !== undefined ? { status: 'done', result: draft.result } : answer)
      answers.push({ id, ...answer })
    }
  }
  let conflict: Overwrites | undefined
  if (check) await execute()
  else
    await withDocumentActions(ctx, async (group) => {
      const { mark } = group
      try {
        await execute()
      } catch (error) {
        if (all) await rollbackActions(ctx, mark)
        throw error
      }
      if (all && failed) {
        let reason: string | undefined
        try {
          const { held } = await rollbackActions(ctx, mark)
          if (held.length) reason = `Kept cards with newer edits or runs: ${held.join(', ')}. Read them with read_app.`
        } catch (error) {
          if (!(error instanceof KernelError)) throw error
          reason = `Rollback failed: ${error.message}`
        }
        for (const [index, row] of answers.entries()) {
          if (row.status !== 'done') continue
          if (mixed.has(index)) {
            row.status = 'partial'
            row.reason = reason ?? 'Undid the document changes only. Any work outside the document was not undone.'
          } else if (actions().get(row.id)?.source === 'command' || historyCalls.has(row.id)) {
            row.status = reason ? 'partial' : 'undone'
            if (reason) row.reason = reason
            else delete row.result
          }
        }
      }
      conflict = group.conflict
    })
  return batchResults(ctx, answers, failed, conflict)
}

export function registerGeneral(registry: ToolRegistry, invoke: Invoke): void {
  registerFindAction(registry)
  registerReadApp(registry, (entry, args, ctx) => {
    checkReach(entry, ctx)
    const given = validated(entry, args, ctx)
    // read_app selects a path before scrubbing a session; walking the entire document here would defeat paging.
    if (entry.id === 'session') return invoke(entry, given, ctx)
    return invokePublic(invoke, entry, given, ctx)
  })
  registry.register({
    name: 'do_actions',
    title: '执行操作',
    source: 'builtin',
    effect: 'destructive',
    input,
    description:
      'Run catalogue lines in order. Use find_action for args. Name a result with as and refer to it as {"$":"name.path"}. Give each spend a once key, reused on retry. check previews only; keep $ references, never copy temporary preview ids. all undoes this call’s document edits on failure. Retry only waiting lines after approval, never completed lines.',
    does: [...actions().keys()].filter((id) => !Object.hasOwn(personOnly, id)),
    acts: () => [],
    run: (args, ctx) => batch(args, ctx, invoke),
  })
}
