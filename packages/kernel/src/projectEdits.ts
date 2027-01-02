import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import {
  builtinCommands,
  CommandBus,
  equal,
  type Actor,
  type Change,
  type Effect,
  type Invocation,
  type NodeRecord,
  type Outcome,
  type ProjectDocument,
  type StepNews,
} from '@picreation/core'
import type { ModelEntry } from '@picreation/plugin-api'
import { accountOf, actorOf } from './auth'
import { appCommands } from './commands'
import { stepsProblem } from './editSteps'
import { shownAnew, watchFilm } from './filmWatch'
import type { NodeTypes } from './nodeTypes'
import { authorizer, type Grants } from './permissions'
import { folderThere, type Project } from './project'
import type { RunOrigin } from './runs'
import type { SessionBackends } from './session'
import type { History, Request, SaveState } from './shared/api'
import type { Principal } from './shared/auth'
import { holdsOthersShots } from './shared/board'
import { sameGeneration } from './shared/delivery'
import { choicesNamed } from './shared/exported'
import { filmId, filmPlace, readFilm, type Episode } from './shared/film'
import { followCut } from './shared/followCut'
import {
  IMAGE,
  NOTHING_OFFERED,
  readImage,
  recipeSchema,
  singleInput,
  stepChain,
  type GridAxis,
  type ImageParams,
  type Offering,
  type Provenance,
  type Recipe,
  type Result,
} from './shared/image'
import { pathFree, pathFreeRecipe, refHash, renamedRecipe, type ChoiceKind, type CurrentIds } from './shared/models'
import { invalidParams } from './shared/nodeTypes'
import { readiness } from './shared/readiness'
import { inWords, UNKNOWN } from './shared/reason'
import { resolveRefs } from './shared/refs'
import { callOf, isSame, mapCalls, usedOf, type Output, type StepCallRecord } from './shared/steps'
import { newTakes, otherLength } from './shared/takes'
import type { StoredCut } from './shared/timeline'
import { keepWordsOnUndo } from './shotCommands'
import { currentBatch } from './tools/documentActions'
import { keepProtectedCut, undoCutProblem, undoTarget, visitTurn } from './undo'

/** How long after the project could not be saved it is saved again. */
const SAVE_AGAIN_MS = 10_000

/** What each command does to the project, by id; the field types only name undo steps, so none are needed here. */
const EFFECTS = new Map<string, Effect>([...builtinCommands, ...appCommands(() => null)].map((c) => [c.id, c.effect]))

/** A picture or edit result made after the card was created may already have been paid for. */
function hasMadeSince(node: NodeRecord, made: NodeRecord | undefined): boolean {
  const current = readImage(node)
  if (!current) return false
  const before = readImage(made)
  const had = before?.results ?? []
  // Recognition can leave the image unchanged. Compare the same result identities as crash recovery, not just files.
  for (const [i, result] of current.results.entries()) {
    const previous = had[i]
    if (previous && sameGeneration(previous, result)) continue
    if (!had.some((r) => sameGeneration(r, result))) return true
  }
  const outputs = new Set(Object.values(before?.outputs ?? {}).map((r) => r.asset))
  return Object.values(current.outputs).some((r) => !outputs.has(r.asset))
}

/** A choice names a whole variant, not just its file. A field-wise merge must not mix it with a later choice. */
function canRestoreChoice({ before, after }: Change, writes: readonly Change[], project: Pick<Project, 'peekAsset'>): boolean {
  if (!before || !after || !('params' in before) || !('params' in after) || before.type !== IMAGE || after.type !== IMAGE) return true
  if (before.params.outputs === after.params.outputs) return true
  const current = readImage(before)
  const next = readImage(after)
  if (!current || !next) return true
  for (const [id, selected] of Object.entries(next.outputs)) {
    const prior = current.outputs[id]
    if (!prior || equal(prior, selected)) continue
    const choice = writes.findLast(({ before: was, after: left }) => {
      if (!was || !left || !('params' in was) || !('params' in left)) return false
      const a = (was.params as ImageParams).outputs?.[id]
      const b = (left.params as ImageParams).outputs?.[id]
      return a?.made?.kept && b?.made?.kept && !isSame(a, b)
    })
    if (!choice?.after || !('params' in choice.after)) continue
    const expected = (choice.after.params as ImageParams).outputs[id]!
    if (!isSame(prior, expected) || !equal(prior.variants, selected.variants)) return false
    const uses = (p: ImageParams, { variants: _variants, ...result }: Output, recorded: Change['before']) => {
      const link = stepChain(p).find((item) => item.step.id === id)
      if (!link || link.step.kind !== expected.made.step.kind || !recorded || !('params' in recorded)) return false
      // The turn can itself switch the step on or change what feeds it. A later edit doing so must still stand.
      const saved = recorded.params as ImageParams
      if (saved.steps?.find((s) => s.id === id)?.on !== link.step.on) return false
      let used = link.used
      if (link.input !== expected.made.input) {
        if (stepChain(saved).find((item) => item.step.id === id)?.input !== link.input) return false
        used = usedOf(link.output, expected.made.input, callOf(link.step))
      }
      return equal(used, result) && project.peekAsset(result.asset) && (!result.poster || project.peekAsset(result.poster))
    }
    if (!uses(current, prior, writes.at(-1)?.after) || !uses(next, selected, writes[0]?.before)) return false
  }
  return true
}

function linkedModels(recipe: Recipe | null, results?: Result[]): Set<string> | undefined {
  let models: Set<string> | undefined
  const inputs = (r: Recipe | null | undefined) => {
    const studio = r?.creation?.studio
    if (studio?.spec.kind !== 'scene3d') return
    for (const m of studio.media) if (m.mesh) (models ??= new Set()).add(m.mesh)
  }
  inputs(recipe)
  if (results)
    for (const r of results) {
      if (r.mesh) (models ??= new Set()).add(r.mesh)
      inputs(r.made?.recipe)
    }
  return models
}

/** A model can disappear between adoption and paste. Don't prevent unrelated edits to a card already missing one. */
function meshProblem(changes: readonly Change[], project: Pick<Project, 'peekAsset'>): string | null {
  for (const { before, after } of changes) {
    if (!after || !('params' in after) || after.type !== IMAGE) continue
    const was = before && 'params' in before && before.type === IMAGE ? before : undefined
    // NodeTypes.check has validated the new params. Only a new card brings history from outside the project:
    // on existing cards even an incomplete result must survive recovery from the runs journal.
    const { recipe, results } = after.params as ImageParams
    if (was && (was.params['recipe'] === recipe || recipe?.creation?.studio?.spec.kind !== 'scene3d')) continue
    const added = linkedModels(recipe, was ? undefined : results)
    if (!added) continue
    const previous = was && recipeSchema.safeParse(was.params['recipe'])
    const kept = previous?.success ? linkedModels(previous.data) : undefined
    for (const id of added) {
      if (!kept?.has(id) && !project.peekAsset(id)) return invalidParams('图片', '项目缺少 3D 模型，请恢复模型文件或重新生成后再试')
    }
  }
  return null
}

interface ProjectEditsOptions {
  project: Pick<Project, 'document' | 'dir' | 'save' | 'saved' | 'peekAsset'>
  backends: Pick<SessionBackends, 'current' | 'starting' | 'steps'>
  newId: () => string
  grants: Grants
  nodeTypes: NodeTypes
  accountNeeded: boolean
  onStep(step: StepNews): void
  awaits(node: string): boolean
  onResult(call: string, before: ProjectDocument, after: ProjectDocument): void
  save: (state: SaveState) => void
  error: (error: unknown) => void
}

/** The cuts that the film records `ids` are, or are comments on, by the ids of their own records. */
const cutsOf = (ids: readonly string[], { nodes }: ProjectDocument): string[] => {
  const cuts = ids.flatMap((id) => {
    const place = filmPlace(id)
    if (place?.type === 'cut') return [id]
    const cut = place?.type === 'review' && nodes[id]?.params['cutId']
    return typeof cut === 'string' ? [filmId('cut', place!.episode!, cut)] : []
  })
  return [...new Set(cuts)]
}

/**
 * The cuts, by their records' ids, under which a step that wrote the nodes `ids` changes something: every one where it is
 * of the rest of the film, which whatever works on a cut has read too, else those whose shots last another time in the document
 * `after` it. Another picture alone takes nothing from work on a cut (`shared/takes.ts`).
 */
function cutsOver(ids: readonly string[], now: ProjectDocument, after: () => ProjectDocument): string[] {
  const { nodes } = now
  const { episodes } = readFilm(nodes).film
  const those = (is: (episode: Episode, cut: StoredCut) => boolean) =>
    episodes.flatMap((episode) => episode.cuts.flatMap((cut) => (is(episode, cut) ? [filmId('cut', episode.id, cut.id)] : [])))
  const films = ids.filter((id) => filmPlace(id))
  // Else only a card of a shot has any part in a cut, and one that is not here may have been such a card.
  if (!films.length && !ids.some((id) => !nodes[id] || nodes[id].params['shotId'] !== undefined)) return []
  const then = after()
  if (films.some((id) => shownAnew(id, then, now) === undefined)) return those(() => true)
  const plays = (doc: ProjectDocument, episode: Episode, cut: StoredCut) => followCut(doc, episode, cut, NOTHING_OFFERED)
  return those((episode, cut) => {
    const { clips } = plays(now, episode, cut)
    const takes = newTakes(plays(now, episode, cut), plays(then, episode, cut))
    return !takes || clips.some(({ id, source }) => takes.has(id) && otherLength(source, takes.get(id)!.source))
  })
}

export class ProjectEdits {
  readonly bus: CommandBus
  readonly documentId = randomUUID()
  readonly accountNeeded: boolean
  readonly #project: ProjectEditsOptions['project']
  readonly #backends: ProjectEditsOptions['backends']
  readonly #onResult: ProjectEditsOptions['onResult']
  #closed = false
  readonly save: (retrying?: boolean) => void
  #lastWrite = Promise.resolve()
  /** What waits for the document as it is now to be on disk, once a write of it failed; the next that succeeds has it too. */
  readonly #unwritten = new Set<() => void>()
  /** How the project's file stands, as last told the pages, for a page that opens after. */
  #saved: SaveState = { state: 'saved' }

  constructor(options: ProjectEditsOptions) {
    const { project, backends, newId, grants, nodeTypes, accountNeeded, onStep, awaits, save: tell, error: report } = options
    this.#project = project
    this.#backends = backends
    this.#onResult = options.onResult
    this.accountNeeded = accountNeeded
    const { nodes, edges } = project.document
    const commands = appCommands(
      (kind) => backends.steps.contribution(kind),
      (asset) => project.peekAsset(asset) !== null,
    )
    const authorize = authorizer(grants)
    this.bus = new CommandBus([...builtinCommands, ...commands], {
      newId,
      idFor: (request) => createHash('sha256').update(request).digest('hex').slice(0, 32),
      document: { nodes: Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, nodeTypes.migrate(node)])), edges },
      onListenerError: report,
      onStep,
      batch: currentBatch,
      // A caller may still hold this bus after the project switched. Only internal work may finish writing.
      authorize: (by, command) =>
        this.#closed && by.actor !== 'system' && command.effect !== 'read' ? '项目正在关闭' : authorize(by, command),
      singleInput,
      canRestore: (change, writes) => canRestoreChoice(change, writes, project),
      check: (changes, doc, historyFrom) =>
        nodeTypes.check(changes, doc) ??
        undoCutProblem(changes, doc, historyFrom) ??
        meshProblem(changes, project) ??
        stepsProblem(changes, (step) => backends.steps.settingsProblem(step)),
      basis: (node) => nodeTypes.basis(node),
      restate: (node) => nodeTypes.restate(node),
      prose: (node) => nodeTypes.prose(node),
      shown: (node, doc) => nodeTypes.shown(node, doc),
      holds: (node, made, maker, beside) =>
        keepProtectedCut(node, made) ||
        holdsOthersShots(this.bus.document, node, beside) ||
        (/^(?:agent|external):/.test(maker) && (hasMadeSince(node, made) || awaits(node.id))),
    })
    watchFilm(this.bus)
    keepWordsOnUndo(this.bus)

    const saveState = (state: SaveState) => {
      this.#saved = state
      tell(state)
    }
    // Saves run one after another, each writing the whole document, so the last to finish says how the file stands.
    let saving = 0
    let again: NodeJS.Timeout | undefined
    const settled = (state: SaveState) => {
      if (--saving > 0) return
      saveState(state)
      // Whoever made room on the disk need not change the project as well.
      if (state.state === 'failed' && !this.#closed) again = setTimeout(() => this.save(true), SAVE_AGAIN_MS).unref()
    }
    this.save = (retrying = false) => {
      clearTimeout(again)
      const write = project.save(this.bus.document)
      // It took the place of one that waits, which tells how the write went.
      if (write === this.#lastWrite) return
      this.#lastWrite = write
      if (saving++ === 0 && !retrying) saveState({ state: 'saving' })
      void write.then(
        () => {
          for (const then of this.#unwritten) then()
          this.#unwritten.clear()
          settled({ state: 'saved' })
        },
        (error: unknown) => {
          settled({ state: 'failed', reason: inWords(error, accountNeeded) ?? UNKNOWN })
          report(error)
        },
      )
    }
  }

  get closed(): boolean {
    return this.#closed
  }

  close(): void {
    this.#closed = true
  }

  /** Whether the project's file has the changes, as the pages were last told on `save`. */
  get saved(): SaveState {
    return this.#saved
  }

  /**
   * Why the project's file lacks the last changes, in words, once one more try to write them failed as well; undefined
   * when it has them. A project closed without them loses them.
   */
  async unsaved(): Promise<string | undefined> {
    await this.#project.saved()
    if (this.#saved.state === 'failed') {
      this.save(true)
      await this.#project.saved()
    }
    if (this.#saved.state !== 'failed') return undefined
    const { reason } = this.#saved
    const { dir } = this.#project
    // One that cannot be told of, as on a disk that does not answer, may be there.
    if (!(await folderThere(dir).catch(() => true))) return `找不到文件夹「${basename(dir)}」，可能已删除或磁盘已断开`
    return reason === UNKNOWN ? '检查项目文件夹是否可以写入' : reason
  }

  /** Capture the write at dispatch time. A later successful save must not turn this write's failure into an acknowledgement. */
  written(rev: number): Promise<void> {
    if (rev !== this.bus.rev) throw new Error('项目版本已更改')
    return this.#lastWrite
  }

  /** The steps the undo and redo of `actor`, at a page of the person `account`, would take (`undoTarget`). */
  history(actor: Actor = 'user', account?: string): History {
    const target = undoTarget(actor, this.stepAccount(account).account)
    const cuts = (way: 'undo' | 'redo') => {
      const ids = this.bus.nodesOf(way, target)
      return [cutsOf(ids, this.bus.document), cutsOver(ids, this.bus.document, () => this.bus.documentAfter(way, target))] as const
    }
    const [[undoCuts, undoOver], [redoCuts, redoOver]] = [cuts('undo'), cuts('redo')]
    return {
      undo: this.bus.undoLabelOf(target),
      undoRev: this.bus.undoRevOf(target),
      ...(undoCuts.length && { undoCuts }),
      ...(undoOver.length && { undoOver }),
      redo: this.bus.redoLabelOf(target),
      redoRev: this.bus.redoRevOf(target),
      ...(redoCuts.length && { redoCuts }),
      ...(redoOver.length && { redoOver }),
    }
  }

  /**
   * What a command for the person `account` adds to its invocation, so its step is kept under them: their account on
   * a server's kernel, which undoes by person (`undoTarget`); nothing elsewhere, where undo is as it always was.
   */
  stepAccount(account: string | undefined): Pick<Invocation, 'account'> {
    return this.accountNeeded && account !== undefined ? { account } : {}
  }

  /** Does `then` once the project's file has the document as it is now. */
  onDisk(then: () => void): void {
    void this.#lastWrite.then(then, () => this.#unwritten.add(then))
  }

  /** What the command `id` does to the project, which decides the scope a page needs to send it; undefined for none such. */
  effectOf(id: string): Effect | undefined {
    return EFFECTS.get(id)
  }

  /**
   * Runs a request from a page of `principal`'s, as them (`actorOf`) and for their person (`accountOf`); undefined is
   * an in-process caller, which is the owner. It has no default: a step left without its person on a server's kernel
   * is one nobody's undo takes.
   */
  execute({ command, args, baseRev, documentId, id, visit }: Request, principal: Principal | undefined): Outcome {
    // This project's revision would tell the sender of another nothing, or that what it sent earlier was not done there.
    if (documentId !== undefined && documentId !== this.documentId) return { ok: false, code: 'stale', message: '项目已切换', rev: -1 }
    const by = { ...(principal?.acting ?? { actor: actorOf(principal) }), ...this.stepAccount(accountOf(principal)) }
    const outcome = this.bus.execute({
      command,
      args,
      ...by,
      ...(baseRev === undefined ? {} : { baseRev }),
      ...(id === undefined ? {} : { id }),
      ...(visit === undefined ? {} : { turn: visitTurn(visit) }),
    })
    // A save sent again after a failed write changes nothing, so no broadcast has it written.
    if (command === 'film.save' && outcome.ok && this.#saved.state === 'failed') this.save()
    return outcome
  }

  /** Redoes as `actor`, for the person `account`, what `history(actor, account)` names; with `step`, only that one (`Travel.step`). */
  redo(actor: Actor, baseRev?: number, account?: string, grant?: string, step?: number): Outcome {
    const travel = {
      actor,
      ...(baseRev === undefined ? {} : { baseRev }),
      ...(step === undefined ? {} : { step }),
      ...(grant && { grant }),
    }
    const target = undoTarget(actor, this.stepAccount(account).account)
    if (target === undefined) return this.bus.redo(travel)
    return 'account' in target ? this.bus.redoByAccount(target.account, travel) : this.bus.redoByActor(actor, travel)
  }

  /**
   * Puts in place, in each picture's recipe, the refs a choice of the backends `info` now answers to, as once the file
   * a reproduced or imported picture was waiting on has downloaded. It is the app's doing, not a step to undo. A picture
   * with no refs is left as it is, and so is a model picked since. A grid cell's LoRA axis that names a LoRA ref, as a
   * server's kernel leaves one whose path it dropped (`pathFreeRecipe`), follows it to the choice it is put in place as.
   * A step's model and a ControlNet that an export named by its file's name alone, which no ref stands for, are named
   * as the choice of that name (`choicesNamed`), once every backend has reported: the name may be the id of a choice a
   * backend still starting offers, and it cannot be undone.
   */
  fillRefs(info: Offering, models: ModelEntry[]): void {
    for (const [id, node] of this.#backends.starting() ? [] : Object.entries(this.bus.document.nodes)) {
      const p = readImage(node)
      const changed = p && choicesNamed(p, info, (kind) => this.#backends.steps.contribution(kind))
      if (changed && Object.keys(changed).length) this.system(id, changed)
    }
    for (const [id, node] of Object.entries(this.bus.document.nodes)) {
      const p = readImage(node)
      if (!p?.recipe?.refs.length) continue
      const { recipe } = p
      // The model ref stands for the recipe's model only while the recipe keeps the name the import gave it, or the id
      // of the ref's hash, as a shared recipe names the file. A model picked since stays even once no backend offers it,
      // so the ref goes, with the fill that writes the recipe.
      const ref = recipe.refs.find((r) => r.kind === 'model')
      const picked =
        ref !== undefined && recipe.model !== ref.name.trim() && (ref.sha256 === undefined || refHash(recipe.model) !== ref.sha256)
      const ready = readiness(picked ? { ...recipe, refs: recipe.refs.filter((r) => r !== ref) } : recipe, info, models, [])
      if (!ready || !('needs' in ready) || !ready.fill) continue
      const outcome = this.bus.execute({ command: 'image.setRecipe', args: { id, recipe: ready.fill }, actor: 'system' })
      if (!outcome.ok) throw new Error(outcome.message)
      const { model } = ready.fill
      const axis = (a: GridAxis): GridAxis => {
        if (a.kind !== 'lora') return a
        const ref = recipe.refs.find((r) => r.kind === 'lora' && r.name === a.id)
        const now = ref && resolveRefs([ref], info, models, model).loras[0]?.id
        return now ? { ...a, id: now } : a
      }
      const gridAxes = p.gridAxes?.map(axis)
      if (gridAxes?.some((a, i) => a !== p.gridAxes?.[i])) this.system(id, { gridAxes })
    }
  }

  /**
   * Names the models each picture uses by the ids `SessionBackends.current` gives for the ids they had: those of a
   * project made while each backend named a file its own way, or before the library hashed the file. That is the model,
   * LoRAs, VAE and ControlNet of its recipe and of the recipes and provenance its results were made with, and the models its edit steps
   * and their outputs name. An id no backend knows stays, so the recipe shows the model it needs. It is the app's doing,
   * not a step to undo, and changes nothing once every id is current. What was made changes with what it was made
   * from, so a picture or a step that was current stays current.
   *
   * A server's session keeps no path in the project, which every member who opens it is sent: an id no backend knows
   * that holds one, from before the server's ids were path-free or from a project made on someone's own machine, is
   * named as the picture knows its file instead (`pathFree`), its grid axes too. One that comes to a name alone then
   * reads as an import names a file it cannot find (`pathFreeRecipe`), so the picture says what it lacks. That waits
   * until every backend has reported: the id may be one a backend still starting offers, and it cannot be undone.
   */
  renameModels(): void {
    const known: CurrentIds = (kind, id) => this.#backends.current(kind, id)
    const named = (models: Provenance['models'], current: CurrentIds): Provenance['models'] => {
      const renamed = models.map((m) => {
        const now = current(m.kind, m.id)
        return now && now !== m.id ? { ...m, id: now } : m
      })
      return renamed.every((m, i) => m === models[i]) ? models : renamed
    }
    const server = this.accountNeeded && !this.#backends.starting()
    for (const [id, node] of Object.entries(this.bus.document.nodes)) {
      const p = readImage(node)
      if (!p) continue
      const current: CurrentIds = server ? (kind, model) => known(kind, model) ?? pathFree(kind, model, p) : known
      const kept = (kind: ChoiceKind, model: string) => known(kind, model) !== undefined
      const renamed = (r: Recipe) => (server ? pathFreeRecipe(renamedRecipe(r, known), p, kept) : renamedRecipe(r, known))
      const recipe = p.recipe && renamed(p.recipe)
      const results = p.results.map((r) => {
        if (!r.made) return r
        const made = renamed(r.made.recipe)
        const models = r.made.provenance && named(r.made.provenance.models, current)
        if (made === r.made.recipe && models === r.made.provenance?.models) return r
        const provenance = r.made.provenance && models ? { ...r.made.provenance, models } : undefined
        return { ...r, made: { ...r.made, recipe: made, ...(provenance ? { provenance } : {}) } }
      })
      const steps = p.steps.map((step) => {
        const settings = this.renamedSettings(step.kind, step.settings, current)
        return settings === step.settings ? step : { ...step, settings }
      })
      const renamedCall = (call: StepCallRecord) => {
        const settings = this.renamedSettings(call.kind, call.settings, current)
        return settings === call.settings ? call : { ...call, settings }
      }
      const outputs = Object.fromEntries(Object.entries(p.outputs).map(([step, o]) => [step, mapCalls(o, renamedCall)]))
      const axis = (a: GridAxis): GridAxis => {
        if (a.kind !== 'lora') return a
        const now = current('lora', a.id)
        return now && now !== a.id ? { ...a, id: now } : a
      }
      const gridAxes = server ? p.gridAxes?.map(axis) : p.gridAxes
      const changed = {
        ...(recipe !== p.recipe ? { recipe } : {}),
        ...(results.some((r, i) => r !== p.results[i]) ? { results } : {}),
        ...(steps.some((s, i) => s !== p.steps[i]) ? { steps } : {}),
        ...(Object.entries(outputs).some(([step, o]) => o !== p.outputs[step]) ? { outputs } : {}),
        ...(gridAxes?.some((a, i) => a !== p.gridAxes?.[i]) ? { gridAxes } : {}),
      }
      if (Object.keys(changed).length) this.system(id, changed)
    }
  }

  /** A step's `settings`, each model a model field names by an id it had before named by its id now (`current`); `settings` itself when none is. */
  renamedSettings(kind: string, settings: StepCallRecord['settings'], current: CurrentIds): StepCallRecord['settings'] {
    const fields = this.#backends.steps.contribution(kind)?.settings ?? {}
    let renamed = settings
    for (const [key, field] of Object.entries(fields)) {
      const id = settings[key]
      // '' leaves the model to the app.
      if (field.type !== 'model' || typeof id !== 'string' || !id) continue
      const now = current('model', id)
      if (now && now !== id) renamed = { ...renamed, [key]: now }
    }
    return renamed
  }

  /**
   * Has picture `node` say who started the run it is getting, on a server, where the person who made a picture is not
   * always the one looking at it.
   */
  startedBy(node: string, origin: RunOrigin | undefined): void {
    if (!this.accountNeeded || origin?.account === undefined) return
    this.system(node, { startedBy: { account: origin.account, name: origin.accountName ?? origin.account } }, origin.call)
  }

  /** Stores what a run made. It is the app's doing, not an edit: undo takes back the edits around a run, never the run. */
  system(node: string, params: object, call?: string): void {
    const before = this.bus.document
    const outcome = this.bus.execute({ command: 'node.setParams', args: { id: node, params }, actor: 'system' })
    if (!outcome.ok) throw new Error(outcome.message)
    if (call !== undefined) this.#onResult(call, before, this.bus.document)
  }
}
