/** Ordered storyboard work. A private draft resolves names after each operation; only the final transaction reaches the project. */
import { CommandBus, equal, type Change, type ProjectDocument } from '@picreation/core'
import type { MediaKind } from '@picreation/plugin-api'
import { z } from 'zod'
import { OWNER } from '../auth'
import { editShots } from '../commands'
import { chooseModel, selectedOffering } from '../computeTarget'
import { othersPictures } from '../othersPictures'
import { filmId, readFilm, type Episode } from '../shared/film'
import type { ComputeTarget } from '../shared/creation'
import { canMake, fitChange, initialSampling, modelBlocker, runBlocker, takes, type Offering, type Role } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { lengthText, withLength } from '../shared/shotLength'
import { shotAt } from '../shared/shotPlaces'
import { boardRecipe, shotRecipe } from '../shared/shotRecipe'
import { cardsOf, shotVersions } from '../shared/shots'
import { readShots, storyShot, type Shot } from '../shared/shotTable'
import type { StoryShot } from '../shared/story'
import { referenceChoices, shotDisplayNumber } from '../shared/storyboard'
import { cardsTakenOut, type shotEdit } from '../shotCommands'
import { takesFrom, type Act } from './acts'
import { asked } from './asked'
import {
  filmAt,
  filmFields,
  knowsCard,
  sawFilmCard,
  shotIn,
  toldOfCards,
  writeFilm,
  type FilmAt,
  type FilmToolsOptions,
} from './filmContext'
import { handle } from './handles'
import { plural } from './read'
import type { ToolContext, ToolRegistry } from './registry'

const words = {
  add: '添加镜头',
  change: '修改镜头',
  length: '修改时长',
  split: '拆分镜头',
  join: '与下一镜合并',
  move: '移动镜头',
  delete: '删除镜头',
  replace: '替换分镜',
  bind: '设置镜头参考',
  use: '选用结果',
  card: '添加画面卡片',
}
const op = <T extends keyof typeof words>(name: T) => asked('操作', z.literal(name), { words })
const number = z.union([z.string(), z.int().nonnegative()])
const named = z
  .union([handle('h'), z.string().regex(/^\d+$/), z.int().nonnegative(), z.strictObject({ number: asked('镜号', z.string().min(1)) })])
  .describe('Shot handle, unique displayed number, or {number: "A-7"} for a non-numeric label.')
const shot = asked('镜头', named)
const after = named.nullable().describe('After this shot, or null for first.')
const seconds = z.number().min(0.01).nullable().describe('Seconds to hold the shot to, or null to follow video or dialogue again.')
const fields = {
  number: asked('镜号', number.optional()),
  action: asked('画面', z.string().optional()),
  camera: asked('运镜', z.string().optional()),
  size: asked('景别', z.string().optional()),
  source: asked('原文', z.string().optional()),
  people: asked('人物', z.string().optional()),
  scene: asked('场景', z.string().optional()),
  sound: asked('声音', z.string().optional().describe('Dialogue as Speaker: words, one per line.')),
  references: asked('参考说明', z.string().optional()),
  images: asked('参考图', z.array(handle('p')).optional().describe('Still cards to wire as references on new cards.')),
  seconds: asked('时长（秒）', seconds.optional()),
}
const row = z.strictObject(fields)
const operation = z.discriminatedUnion('op', [
  z.strictObject({ op: op('add'), ...fields, after: asked('插入位置', after.optional()) }),
  z.strictObject({ op: op('change'), shot, ...fields }),
  z.strictObject({ op: op('length'), shot, seconds: asked('时长（秒）', seconds) }),
  z.strictObject({ op: op('split'), shot, at: asked('拆分位置', z.int().positive().describe('UTF-16 offset within action.')) }),
  z.strictObject({ op: op('join'), shot }),
  z.strictObject({ op: op('move'), shot, after: asked('移到', after) }),
  z.strictObject({ op: op('delete'), shot }),
  z.strictObject({
    op: op('replace'),
    shots: asked('新分镜', z.array(row).optional()),
    text: asked('分镜表或原文', z.string().optional().describe('Markdown, TSV, or one shot per line.')),
    script: asked('按剧本逐行拆分', z.literal(true).optional().describe('Copy nonblank script lines to an empty storyboard.')),
    rev: asked('剧本修订号', z.int().nonnegative().optional().describe('With script only: the rev from write_script or read_film.')),
  }),
  z.strictObject({
    op: op('bind'),
    shot,
    setting: asked('设定', handle('b')),
    version: asked('设定版本', handle('v').nullable().optional().describe('Omit for current, null to unbind.')),
  }),
  z.strictObject({ op: op('use'), shot, asset: asked('结果', handle('a')), card: asked('卡片', handle('p').optional()) }),
  z.strictObject({
    op: op('card'),
    shot,
    output: asked('生成类型', z.enum(['image', 'video']), { words: { image: '图片', video: '视频' } }),
    from: asked('首帧', handle('p').optional().describe('Animate this still as a video. Omit for text to video.')),
    model: asked('模型', z.string().min(1).optional()),
  }),
])
const input = z.strictObject({ episode: filmFields.episode, operations: asked('分镜修改', z.array(operation).min(1)) })
type Input = z.infer<typeof input>
type Operation = z.infer<typeof operation>
type Step = z.infer<typeof shotEdit>
type Board = Omit<z.infer<typeof editShots.args>, 'cards'> & {
  cards: Extract<z.infer<typeof editShots.args>['cards'][number], { recipe: unknown }>[]
}
type Card = Omit<Extract<Operation, { op: 'card' }>, 'shot'> & { shot: string }

/** What the answer says of a card that somebody else added to the shot meanwhile. */
const THERE =
  'was added by someone else meanwhile, so no other was made. Use it, read_film shows what it has, or ask again for another version.'

const invalid = (message: string) => new KernelError('invalid', message)

/** An omitted field stays as it was. Changing the source leaves no claim that it was selected at the old caret. */
function withWords(shot: StoryShot, fields: z.infer<typeof row>, doc: ProjectDocument): StoryShot {
  const { number, images, seconds: _seconds, ...text } = fields
  const next = Object.assign({ ...shot }, text, { number: number === undefined ? shot.number : String(number) })
  if (images) {
    const available = new Set(referenceChoices(doc).map((image) => image.id))
    if (images.some((id) => !available.has(id))) throw invalid('Use still cards that show an image. Check them with inspect_item.')
    next.imageIds = [...new Set(images)]
  }
  if (next.source !== shot.source) delete next.anchor
  return next
}

function rows(
  edit: Extract<Operation, { op: 'replace' }>,
  episode: Episode,
  at: FilmAt,
  ctx: ToolContext,
  add: (fields: z.infer<typeof row>) => StoryShot,
  newId: () => string,
) {
  if ([edit.shots, edit.text, edit.script].filter((value) => value !== undefined).length !== 1)
    throw invalid('For replace give exactly one of shots, text (shot table or lines), or script: true.')
  if (edit.rev !== undefined && !edit.script) throw invalid('Give rev only with script: true.')
  if (edit.shots) return edit.shots.map(add)
  const { script, shots } = episode.story
  if (edit.script) {
    if (!script.trim()) throw invalid('No script to split. Call read_film to check the episode or pass structured shots to replace.')
    if (shots.length || at.episode.story.shots.length)
      throw invalid('This storyboard already has shots. Call read_film and edit them individually to keep existing work.')
    // The script is an input, not a field we write, so the ordinary overwrite check cannot guard it.
    const id = filmId('story', episode.id)
    const written = ctx.session.bus.writtenAt('nodes', id)
    const known = ctx.handles.seen(id)?.params['script']
    if (
      (edit.rev !== undefined && (edit.rev < written || edit.rev > at.rev)) ||
      (known === undefined ? written > ctx.handles.readAt([id]) : known !== script)
    )
      throw new KernelError('conflict', 'The script changed. Call read_film for the current script and shots before splitting.')
  }
  let parsed: { shots: Shot[]; leftOut: string[] }
  try {
    parsed = readShots(edit.text ?? script, edit.script ? 'lines' : 'auto')
  } catch (error) {
    if (!(error instanceof Error)) throw error
    throw invalid(`${error.message}. Check the table or pass structured shots to replace.`)
  }
  return parsed.shots.map((fields) => storyShot(newId(), fields))
}

/**
 * The model a new card starts on: `model` when asked for, else `usual` if it takes inputs in `roles`, else another that
 * does; undefined when none does. Where `compute` limits the turn, none that does is refused instead.
 */
export function newCardModel(
  offering: Offering,
  compute: ComputeTarget | undefined,
  { output, model }: { output: MediaKind; model?: string | undefined },
  usual: string,
  roles: readonly Role[],
): string | undefined {
  if (compute) return chooseModel(offering, compute, { output, model }, usual, roles)
  if (model) return model
  const works = ({ id }: { id: string }) => canMake(offering, id, output) && !modelBlocker(offering, id, roles)
  return (offering.models.find((one) => one.id === usual && works(one)) ?? offering.models.find(works))?.id
}

/** Fit to an offered model and then to the shot's shape and length, exactly as in the storyboard and recipe bar. */
function prepareCards(ctx: ToolContext, options: FilmToolsOptions, at: FilmAt, doc: ProjectDocument, cards: Card[]): Board['cards'] {
  if (!cards.length) return []
  const offering = ctx.compute ? selectedOffering(at.offering, ctx.compute) : at.offering
  const account = ctx.account ?? OWNER
  // As the page's own button does: what a person's new picture draws several of is one here, and more come from its card.
  const usual = { ...options.newRecipe('', account), count: 1 }
  const available = new Set(referenceChoices(doc).map(({ id }) => id))
  return cards.map(({ shot, output, from, model }) => {
    const place = shotAt(doc.nodes, shot)
    if (!place || place.episode.id !== at.episode.id) throw invalid('This shot was removed. Request a card for a remaining shot.')
    if (from && output !== 'video') throw invalid('Use from for a video first frame, or set images on the shot for references.')
    const inputs = from ? [from] : place.shot.imageIds
    if (inputs.some((id) => !available.has(id))) throw invalid('A reference is not a still. Check inspect_item or generate it first.')
    const roles = inputs.map(() => (from ? ('first' as const) : ('reference' as const)))
    const initial = output === 'image' ? boardRecipe(doc, at.episode, usual, offering) : usual
    const works = (id: string) => canMake(offering, id, output) && !modelBlocker(offering, id, roles)
    const listed = (id: string) => offering.models.some((one) => one.id === id)
    const chosen = newCardModel(offering, ctx.compute, { output, model }, initial.model, roles)
    if (
      (model && (!listed(model) || !works(model))) ||
      (!chosen && roles.length && offering.models.some((m) => canMake(offering, m.id, output)))
    )
      throw invalid(`No matching ${output} model for these inputs. Call find_models and choose a compatible model.`)
    // Like the page, let a person put a shot on the canvas before they have a model or any prompt.
    const fitted = fitChange(initial, { output, ...(chosen && { model: chosen }) }, offering)
    const recipe = shotRecipe(doc, shot, initialSampling(fitted, offering, {}, at.offering.models), offering)
    return { shot, recipe, ...(from && { first: from }) }
  })
}

/** No session, storage, generation or grants on this draft. The real bus checks the net result again before committing. */
function plan(args: Input, ctx: ToolContext, options: FilmToolsOptions) {
  const at = filmAt(ctx, options, args)
  const draft = new CommandBus([editShots], {
    document: at.doc,
    newId: options.newId,
    onListenerError(error) {
      throw error
    },
  })
  const changed = new Set<string>()
  draft.subscribe(({ changes }) => {
    for (const change of changes) if (change.table === 'nodes') changed.add(change.id)
  })
  const affected = new Set<string>()
  const steps: Step[] = []
  const removing: string[] = []
  const requested: Card[] = []
  const sources = new Set<string>()
  const episode = at.episode.id
  const story = filmId('story', episode)
  const seen = ctx.handles.seen(story)?.params['shots'] as StoryShot[] | undefined
  const current = () => readFilm(draft.document.nodes).film.episodes.find((one) => one.id === episode)!
  const shown: Record<string, unknown>[] = []
  const act = (args: Board) => {
    const outcome = draft.execute({ actor: ctx.actor, command: editShots.id, args })
    if (!outcome.ok) throw invalid(`${outcome.message}. Call read_film to check the shot and adjust the operation.`)
    return outcome.result as { ids: string[] }
  }
  const step = (edit: Step) => {
    const gone =
      'delete' in edit
        ? cardsTakenOut(draft.document, 'shot.delete', edit.delete)
        : 'replace' in edit
          ? cardsTakenOut(draft.document, 'shot.replace', edit.replace)
          : []
    act({ episode, steps: [edit], cards: [], removing: gone })
    steps.push(edit)
    removing.push(...gone)
  }
  const add = (fields: z.infer<typeof row>) => {
    const fresh = withWords(storyShot(options.newId()), fields, draft.document)
    return fields.seconds == null ? fresh : withLength(fresh, lengthText(fields.seconds))
  }
  for (const edit of args.operations) {
    const now = current()
    const label = (row: StoryShot) => shotDisplayNumber(row, now.story.shots.indexOf(row))
    const find = (name: z.infer<typeof named>) => {
      const value = typeof name === 'object' ? name.number : String(name)
      const byNumber = (list: StoryShot[]) => list.filter((row, i) => shotDisplayNumber(row, i) === value)
      if (typeof name === 'string' && now.story.shots.some((one) => one.id === name)) return shotIn(now, name)
      // Numbered positions can move even when this call only binds a setting or adds a card and never writes the story.
      // Compare the two starting orders, not the order after this batch's own preceding operations.
      if (
        seen &&
        !equal(
          byNumber(seen).map((one) => one.id),
          byNumber(at.episode.story.shots).map((one) => one.id),
        )
      )
        throw new KernelError('conflict', 'This shot number changed. Call read_film and use its current shot handle.')
      if (typeof name !== 'object') return shotIn(now, value)
      const found = byNumber(now.story.shots)
      if (found.length !== 1) throw invalid('No unique shot has this number. Call read_film for a shot handle.')
      return found[0]!
    }
    const display: Record<string, unknown> = { ...edit }
    if ('after' in edit && edit.after != null) display['after'] = label(find(edit.after))
    shown.push(display)
    if ('images' in edit) for (const image of edit.images ?? []) sources.add(image)
    if (edit.op === 'add') {
      const { op: _op, after, ...fields } = edit
      const row = add(fields)
      step({ add: row, ...(after !== undefined && { after: after === null ? null : find(after).id }) })
      affected.add(row.id)
      continue
    }
    if (edit.op === 'replace') {
      const shots = rows(edit, now, at, ctx, add, options.newId)
      step({ replace: { episode, shots } })
      for (const shot of shots) {
        affected.add(shot.id)
        for (const image of shot.imageIds) sources.add(image)
      }
      continue
    }
    const row = find(edit.shot)
    const shot = row.id
    display['shot'] = label(row)
    affected.add(shot)
    switch (edit.op) {
      case 'change': {
        const { op: _op, shot: _shot, ...fields } = edit
        const next = withWords(row, fields, draft.document)
        if (!equal(row, next)) step({ change: next })
        if (edit.seconds !== undefined) step({ length: { shot, seconds: edit.seconds } })
        break
      }
      case 'length':
        step({ length: { shot, seconds: edit.seconds } })
        break
      case 'move':
        step({ move: { shot, after: edit.after === null ? null : find(edit.after).id } })
        break
      case 'split': {
        const id = options.newId()
        step({ split: { shot, id, at: edit.at } })
        affected.add(id)
        break
      }
      case 'join':
        step({ join: { shot } })
        break
      case 'delete':
        step({ delete: { shots: [shot] } })
        break
      case 'bind': {
        const setting = at.film.entities.find((one) => one.id === edit.setting)
        if (!setting) throw invalid('This setting is gone. Call read_film for the current settings.')
        const revision = edit.version === undefined ? setting.current : edit.version
        display['setting'] = setting.name
        if (revision !== null) display['version'] = setting.revisions.findIndex((one) => one.id === revision) + 1
        step({ bind: { shot, entity: setting.id, revision } })
        break
      }
      case 'use': {
        const all = shotVersions(draft.document, shot)
        const versions = all.filter(({ result, card }) => result.asset === edit.asset && (!edit.card || card === edit.card))
        if (!versions.length) throw invalid('No such result for this shot. Call read_film with full: true for its versions.')
        if (new Set(versions.map(({ card }) => card)).size > 1) throw invalid('That result is on several cards. Give the card handle too.')
        const card = versions[0]!.card
        display['card'] = card
        display['asset'] = `第 ${all.indexOf(versions[0]!) + 1} 个结果`
        step({ use: { shot, card, asset: edit.asset } })
        sources.add(card)
        break
      }
      case 'card':
        requested.push({ ...edit, shot })
        break
    }
  }
  const cards = prepareCards(ctx, options, at, draft.document, requested)
  for (const card of cards) {
    const inputs = card.first ? [card.first] : shotAt(draft.document.nodes, card.shot)!.shot.imageIds
    for (const id of inputs) sources.add(id)
  }
  const ready: string[] = []
  if (cards.length) {
    const preview = act({ episode, steps: [], cards, removing: [] })
    for (const [i, id] of preview.ids.entries()) {
      const { recipe } = cards[i]!
      const { model, output } = recipe
      if (!at.offering.models.some((m) => m.id === model) || !canMake(at.offering, model, output)) {
        ready.push(`unrun. Choose a model for ${output} with find_models and edit_recipes.`)
        continue
      }
      const length =
        output !== 'video'
          ? ''
          : takes(at.offering, recipe).duration
            ? `, ${recipe.duration} s of video`
            : ', video length set by the workflow'
      const why = runBlocker(draft.document, id, at.offering)
      ready.push(`unrun${length}. ${why ? `${why}. Edit the shot or its recipe first.` : 'Call generate.'}`)
    }
  }
  const board: Board = { episode, steps, removing, cards }
  const targets = new Set([filmId('story', episode), ...sources, ...removing])
  for (const id of changed) if (at.doc.nodes[id]) targets.add(id)
  for (const row of args.operations) if (row.op === 'bind') targets.add(filmId('entity', row.setting))
  const changes = (): Change[] =>
    [...changed].map((id) => {
      const before = at.doc.nodes[id]
      const after = draft.document.nodes[id]
      return { table: 'nodes', id, ...(before && { before }), ...(after && { after }) }
    })
  const final = current().story.shots
  return { at, board, changes, targets: [...targets], sources, affected, final, ready, shown }
}

const action = {
  add: 'film.save',
  change: 'film.save',
  split: 'film.save',
  bind: 'film.save',
  length: 'shot.setLength',
  move: 'shot.move',
  join: 'shot.join',
  use: 'shot.use',
  delete: 'shot.delete',
  replace: 'shot.replace',
  card: 'canvas.paste',
}

export function registerFilmShots(registry: ToolRegistry, options: FilmToolsOptions): void {
  // The dispatcher passes the same parsed arguments to the question and the write. Neither replans after consent.
  const drafts = new WeakMap<Input, ReturnType<typeof plan>>()
  const planned = (args: Input, ctx: ToolContext) => {
    let draft = drafts.get(args)
    if (!draft) drafts.set(args, (draft = plan(args, ctx, options)))
    return draft
  }
  registry.register<Input>({
    name: 'edit_shots',
    title: '编辑分镜',
    description:
      'For one shot per script line on an empty board, call directly with {"operations":[{"op":"replace","script":true}]} and include the supplied rev. Each nonblank line becomes action and source in order, punctuation intact. ' +
      "Edit in one undo step by handle or unique number. Join merges the next shot; delete and replace take linked cards and clips too. Bind one setting at a time. Card adds an unrun picture or video to the storyboard's frame on the canvas, optionally from a still, with the model this storyboard used last unless you name one. Pass all p handles to one generate call. For a shot that has an unrun card already, generate that card instead; a shot that somebody gave one since you read it answers with that. Use selects a generated result.",
    source: 'builtin',
    effect: 'edit',
    does: [...new Set([editShots.id, ...Object.values(action)])],
    input,
    targets(args, ctx) {
      const later = args.operations.flatMap((op) => (op.op === 'card' && op.from?.startsWith('$') ? [op.from] : []))
      return later.length ? later : planned(args, ctx).targets
    },
    acts(args, ctx) {
      const { at, board } = planned(args, ctx)
      const account = ctx.session.stepAccount(ctx.account).account
      const theirs = account && board.removing.length ? othersPictures(at.doc, { command: editShots.id, args: board }, account) : []
      const doing: Act[] = [{ does: editShots.id, known: [takesFrom(theirs)] }]
      const ids = new Set(args.operations.map(({ op }) => action[op]))
      if (args.operations.some((op) => op.op === 'change' && op.seconds !== undefined)) ids.add('shot.setLength')
      return doing.concat([...ids].map((does) => ({ does })))
    },
    would(args, ctx) {
      const { changes, at, shown } = planned(args, ctx)
      return { changes: changes(), rest: { episode: at.episode.name, operations: shown } }
    },
    async run(args, ctx) {
      const { at, board, sources, affected, final, ready } = planned(args, ctx)
      const { bus } = ctx.session
      const models = [...new Set(board.cards.map(({ recipe }) => recipe.model))]
      if (models.length) {
        const kept = new Map(await Promise.all(models.map(async (id) => [id, await options.keptSource(id, ctx.account ?? OWNER)] as const)))
        const current = ctx.compute && selectedOffering(options.catalog(ctx.account ?? OWNER), ctx.compute)
        for (const { recipe } of board.cards) {
          if (current && ctx.compute) chooseModel(current, ctx.compute, recipe)
          const source = kept.get(recipe.model)
          if (source?.model === recipe.model) recipe.source = source
        }
      }
      for (const id of sources) {
        const changed = bus.writerBut(ctx.actor, 'nodes', id, ctx.handles.readAt([id])) !== undefined
        if (
          at.doc.nodes[id] !== bus.document.nodes[id] ||
          (changed && !sawFilmCard(ctx, id) && !equal(ctx.handles.seen(id), bus.document.nodes[id]))
        )
          throw new KernelError('conflict', 'A source changed. Call inspect_item or read_film again before using it.')
      }
      const { nodes } = bus.document
      // Of a shot that got its card since the agent last looked, that one is to be used: another would be paid for as well.
      const cards = board.cards.map((card) =>
        cardsOf(nodes, card.shot).some(({ id }) => knowsCard(ctx, id)) ? card : { ...card, missing: true as const },
      )
      const { ids } = (await writeFilm(ctx, at, editShots.id, { ...board, cards })) as { ids: string[] }
      toldOfCards(ctx, ids)
      const lines = final.flatMap(({ id }) => (affected.has(id) ? [ctx.handles.of('h', id)] : []))
      const made = ids.map(
        (id, i) => `${ctx.handles.of('h', board.cards[i]!.shot)}: ${ctx.handles.of('p', id)} ${nodes[id] ? THERE : ready[i]}`,
      )
      return { text: [`${plural(final.length, 'shot')}.${lines.length ? ` Edited: ${lines.join(', ')}.` : ''}`, ...made].join('\n') }
    },
  })
}
