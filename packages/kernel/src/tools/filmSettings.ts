/** Series settings and the revisions individual shots follow. Files are always borrowed from the open project. */
import { equal } from '@picreation/core'
import { z } from 'zod'
import { entityKinds, filmId, filmRecords, type Entity, type OpenFilm } from '../shared/film'
import { KernelError } from '../shared/rpc'
import {
  compatibleReference,
  currentRevision,
  isFrozen,
  newSetting,
  olderShots,
  revised,
  withCurrent,
  withLatest,
  withPicture,
  withReference,
} from '../shared/settingPictures'
import { withNamedShots } from '../shared/shotNames'
import { asked } from './asked'
import { filmAt, filmFields, filmSource, saveFilm, sawFilmCard, type FilmAt, type FilmToolsOptions } from './filmContext'
import { sourceField } from './filmSound'
import { handle } from './handles'
import type { ToolContext, ToolRegistry } from './registry'

const setting = asked('设定', handle('b'))
const name = filmRecords.entity.shape.name
const words = {
  add: '添加设定',
  change: '修改设定',
  revise: '保存新版本',
  use: '选用版本',
  picture: '设为主图',
  attach: '添加参考',
  detach: '移除参考',
  update: '更新镜头设定',
  delete: '删除设定',
}
const fields = {
  notes: asked('说明', z.string().optional()),
  avoid: asked('避免项', z.string().optional()),
  variant: asked('变体', z.string().optional()),
  pictures: asked(
    '参考素材',
    z.array(sourceField).optional().describe('All assets, cards or materials in order, main first. Audio for voices.'),
  ),
}
const input = z.strictObject({
  episode: filmFields.episode,
  operations: asked(
    '设定修改',
    z
      .array(
        z.union([
          z.strictObject({
            op: asked('操作', z.literal('add'), { words }),
            kind: asked('类型', z.enum(entityKinds), {
              words: { character: '角色', place: '场景', prop: '道具', style: '风格', voice: '声音', world: '世界观' },
            }),
            name: asked('名称', name),
            bindNamed: asked(
              '用于提到它的镜头',
              z.boolean().optional().describe('Bind to existing shots mentioning it across the series.'),
            ),
            ...fields,
          }),
          z.strictObject({
            op: asked('操作', z.enum(['change', 'revise']), { words }),
            setting,
            name: asked('名称', name.optional()),
            ...fields,
          }),
          z.strictObject({ op: asked('操作', z.literal('use'), { words }), setting, version: asked('版本', handle('v')) }),
          z.strictObject({
            op: asked('操作', z.enum(['picture', 'attach', 'detach']), { words }),
            setting,
            asset: sourceField,
          }),
          z.strictObject({
            op: asked('操作', z.literal('update'), { words }),
            setting,
            allEpisodes: asked('所有剧集', z.boolean().optional()),
          }),
          z.strictObject({ op: asked('操作', z.literal('delete'), { words }), setting }),
        ]),
      )
      .min(1),
  ),
})

type Input = z.infer<typeof input>
type Edit = Input['operations'][number]

function sourceOf(ctx: ToolContext, entity: Entity, asset: string) {
  const source = filmSource(ctx, asset)
  const { bus } = ctx.session
  if (
    bus.document.nodes[asset] &&
    !sawFilmCard(ctx, asset) &&
    bus.writerBut(ctx.actor, 'nodes', asset, ctx.handles.readAt([asset])) !== undefined &&
    !equal(ctx.handles.seen(asset), bus.document.nodes[asset])
  )
    throw new KernelError('conflict', 'The source card changed. Call inspect_item again before using its picture.')
  if (!compatibleReference(entity, source)) {
    const kind = entity.kind === 'voice' ? 'audio' : 'image'
    throw new KernelError('invalid', `This setting takes ${kind} files. Call read_film for a matching asset.`)
  }
  return source
}

function withoutSetting(film: OpenFilm, entity: Entity): OpenFilm {
  const episodes = film.episodes.map((episode) => ({
    ...episode,
    shots: episode.shots.map((shot) => ({ ...shot, references: shot.references.filter((ref) => ref.entityId !== entity.id) })),
  }))
  return { ...film, episodes, entities: film.entities.filter((one) => one !== entity) }
}

function changed(film: OpenFilm, entity: Entity, edit: Edit, ctx: ToolContext, options: FilmToolsOptions, now: number): OpenFilm {
  const replace = (next: Entity) => ({ ...film, entities: film.entities.map((one) => (one === entity ? next : one)) })
  const nodes = ctx.session.bus.document.nodes
  if (edit.op === 'delete') return withoutSetting(film, entity)
  if (edit.op === 'use') {
    if (!entity.revisions.some(({ id }) => id === edit.version))
      throw new KernelError('not-found', 'That version is not of this setting. Call read_film for its versions.')
    return replace({ ...entity, current: edit.version })
  }
  if (edit.op === 'update') {
    const episodes = edit.allEpisodes ? film.episodes.map(({ id }) => id) : [film.activeEpisode]
    return withLatest(film, entity.id, { episodes })
  }
  let next: Entity
  if ('asset' in edit) {
    const source = sourceOf(ctx, entity, edit.asset)
    if (edit.op === 'picture') return withPicture(film, nodes, entity.id, source, options.newId(), now)
    next = withReference(entity, source, edit.op === 'attach')
  } else {
    const before = currentRevision(entity)
    const references = edit.pictures
      ? [...new Map(edit.pictures.map((id) => sourceOf(ctx, entity, id)).map((file) => [file.asset, file])).values()]
      : before.references
    next = revised(entity, {
      notes: edit.notes ?? before.notes,
      avoid: edit.avoid ?? before.avoid,
      variant: edit.variant ?? before.variant,
      references,
    })
    if (edit.name !== undefined) next = { ...next, name: edit.name }
  }
  const after = currentRevision(next)
  const before = currentRevision(entity)
  const fork = edit.op === 'revise' || (!equal(before, after) && isFrozen(film, nodes, entity))
  if (fork) next = revised({ ...entity, name: next.name }, after, options.newId(), now)
  const result = replace(next)
  return (fork && edit.op !== 'revise') || (!before.references.length && after.references.length) ? withCurrent(result, entity.id) : result
}

export function registerFilmSettings(registry: ToolRegistry, options: FilmToolsOptions): void {
  const selected = new WeakMap<Input, FilmAt>()
  registry.register<Input>({
    name: 'edit_settings',
    title: '编辑设定',
    description:
      'Edit the cast, places, props, style, world and voices in one step. Change keeps a version already used by shots and forks it when needed; revise always forks. Picture promotes an asset, attach/detach adds/removes a reference. Use chooses an existing version. Update advances bound shots in this episode (or allEpisodes); edit_shots binds individual shots.',
    source: 'builtin',
    effect: 'edit',
    does: ['film.save'],
    input,
    targets(args, ctx) {
      const at = filmAt(ctx, options, args)
      selected.set(args, at)
      const targets = new Set<string>()
      for (const edit of args.operations) {
        const sources = 'asset' in edit ? [edit.asset] : 'pictures' in edit ? (edit.pictures ?? []) : []
        for (const id of sources) if (at.doc.nodes[id] || id.startsWith('$')) targets.add(id)
        if (edit.op === 'add') {
          if (edit.bindNamed) for (const episode of at.film.episodes) targets.add(filmId('story', episode.id))
          continue
        }
        targets.add(filmId('entity', edit.setting))
        if (edit.op === 'use') continue
        // Include the actual episode and shot records in the consent digest, not just the series-wide setting.
        const episodes = edit.op === 'update' && !edit.allEpisodes ? [at.episode] : at.film.episodes
        for (const episode of episodes) {
          if (edit.op === 'update') targets.add(filmId('episode', episode.id))
          for (const shot of episode.shots) {
            if (!shot.references.some((ref) => ref.entityId === edit.setting)) continue
            targets.add(filmId('shot', episode.id, shot.id))
          }
        }
      }
      return [...targets]
    },
    async run(args, ctx) {
      const at = selected.get(args) ?? filmAt(ctx, options, args)
      let film = at.film
      const touched = new Set<string>()
      for (const edit of args.operations) {
        const entity =
          edit.op === 'add'
            ? newSetting(options.newId(), edit.kind, edit.name, options.newId(), at.now)
            : film.entities.find(({ id }) => id === edit.setting)
        if (!entity) throw new KernelError('not-found', 'This setting no longer exists. Call read_film for the current settings.')
        if (edit.op === 'add') film = { ...film, entities: [...film.entities, entity] }
        film = changed(film, entity, edit, ctx, options, at.now)
        if (edit.op === 'add' && edit.bindNamed) film = withNamedShots(film, entity.id)
        touched.add(entity.id)
      }
      await saveFilm(ctx, at, film)
      const lines = [...touched].map((id) => {
        const handle = ctx.handles.of('b', id)
        const entity = film.entities.find((one) => one.id === id)
        if (!entity) return `Removed ${handle}.`
        const { open, others } = olderShots(film, id)
        const left = open + others ? ` ${open} shots here and ${others} elsewhere still use another version.` : ''
        return `${handle}: ${ctx.handles.of('v', entity.current)} (${currentRevision(entity).references.length} references).${left}`
      })
      return { text: lines.join('\n') }
    },
  })
}
