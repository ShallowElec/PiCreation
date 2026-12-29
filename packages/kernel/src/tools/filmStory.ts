/** Script and storyboard work as the person sees it: the open episode, with its own version history. */
import type { Change } from '@picreation/core'
import { z } from 'zod'
import { emptyEpisode, filmId, filmRecords, replaceEpisode, type Episode } from '../shared/film'
import { KernelError } from '../shared/rpc'
import { storyBackup } from '../shared/storyboard'
import { asked } from './asked'
import { filmAt, filmFields, saveFilm, type FilmAt, type FilmToolsOptions } from './filmContext'
import { registerFilmSettings } from './filmSettings'
import { registerFilmShots } from './filmShots'
import { handle } from './handles'
import type { ToolRegistry } from './registry'

const passage = z.string().min(1).describe('Exact text in the script as left by the preceding operation, including any line breaks.')
const occurrence = asked('第几处', z.int().positive().optional().describe('From 1. Required only if the passage occurs more than once.'))
const text = asked('正文', z.string())
const title = asked('场景名称', z.string().optional().describe('Scene name without enclosing quotes. Omit to keep it.'))
const words = { put: '写入', replace: '替换', append: '追加', save: '保存版本', restore: '恢复版本' }
const op = <T extends keyof typeof words>(name: T) => asked('操作', z.literal(name), { words })
const script = z.strictObject({
  episode: filmFields.episode,
  newEpisode: asked('新建剧集', filmRecords.episode.shape.name.optional().describe('Write a new, empty episode instead of the open one.')),
  operations: asked(
    '剧本修改',
    z
      .array(
        z.union([
          z.strictObject({
            op: op('put'),
            title,
            text: text.describe('Script body only, without the scene heading. Keep line breaks for shot splitting.'),
            keepHeading: asked('保留同名首段', z.literal(true).optional().describe('Keep an intentional repeat of the scene name.')),
          }),
          z.strictObject({ op: op('replace'), passage: asked('原文', passage), occurrence, text }),
          z.strictObject({ op: op('append'), passage: asked('插在原文后', passage.optional()), occurrence, text }),
          z.strictObject({ op: op('save'), name: asked('版本名', filmRecords['story-version'].shape.name) }),
          z.strictObject({ op: op('restore'), version: asked('剧本版本', handle('v')) }),
        ]),
      )
      .min(1),
  ),
})
type Script = z.infer<typeof script>

/** Only an independently named scene can identify a heading. An isolated quote alone can be dialogue. */
function separateHeadings(args: Script, existing: Episode['story'] | undefined): void {
  for (const change of args.operations) {
    if (change.op !== 'put' || !change.title || change.keepHeading) continue
    const heading = /^([^\r\n]+)\r?\n[ \t]*\r?\n(?=\s*\S)/.exec(change.text)
    if (heading?.[1] === change.title && !existing?.script.startsWith(heading[0])) change.text = change.text.slice(heading[0].length)
  }
}

function passageEnd(script: string, passage: string, occurrence?: number): number {
  let start = -1
  for (let n = 0; n < (occurrence ?? 1); n++) {
    start = script.indexOf(passage, start + 1)
    if (start === -1) throw new KernelError('not-found', 'Passage not found. Call read_film for the current script and quote it exactly.')
  }
  if (occurrence === undefined && script.indexOf(passage, start + 1) !== -1)
    throw new KernelError('invalid', 'This passage occurs more than once. Give occurrence (from 1) or quote a longer passage.')
  return start + passage.length
}

function written(at: FilmAt, args: Script, options: FilmToolsOptions): Episode {
  if (args.newEpisode && args.episode) throw new KernelError('invalid', 'Choose an episode or give newEpisode, not both.')
  const episode = args.newEpisode ? emptyEpisode(options.newId(), args.newEpisode) : at.episode
  const history = [...episode.history]
  let story = episode.story
  // Back up the whole storyboard too. The first edit, not each passage, starts a version of its own.
  const keep = (name?: string) => {
    const created = Math.max(at.now, (history.at(-1)?.created ?? -1) + 1)
    history.push(storyBackup(story, options.newId(), created, name))
  }
  let kept = !!args.newEpisode
  for (const change of args.operations) {
    if (change.op === 'save') {
      keep(change.name)
      kept = true
      continue
    }
    if (!kept) keep()
    kept = true
    if (change.op === 'put') story = { ...story, title: change.title ?? story.title, script: change.text }
    else if (change.op === 'restore') {
      const saved = history.find((item) => item.id === change.version)
      if (!saved) throw new KernelError('not-found', 'No such script version in this episode. Call read_film for its versions.')
      story = saved.story
    } else {
      if (!change.passage && change.occurrence !== undefined)
        throw new KernelError('invalid', 'Give the passage to locate, or omit occurrence to append at the end.')
      const before = story.script
      const end = change.passage ? passageEnd(before, change.passage, change.occurrence) : before.length
      const start = change.op === 'replace' ? end - change.passage.length : end
      story = { ...story, script: before.slice(0, start) + change.text + before.slice(end) }
    }
  }
  return { ...episode, story, history }
}

export function registerFilmStory(registry: ToolRegistry, options: FilmToolsOptions): void {
  registry.register<Script>({
    name: 'write_script',
    title: '编辑剧本',
    description:
      'Write an episode in order, keeping the previous script and storyboard as one version. Put replaces all text, replace changes one exact passage, append inserts after it or at the end (include your own newlines). Save names a snapshot; restore brings back its shots too. Use edit_shots for the storyboard.',
    source: 'builtin',
    effect: 'edit',
    does: ['film.save'],
    input: script,
    targets(args, ctx) {
      const episode = args.newEpisode ? undefined : filmAt(ctx, options, args).episode
      // Resolve on the dispatcher's parsed copy before both direct calls and plans bind approval to these fields.
      separateHeadings(args, episode?.story)
      return episode ? [filmId('story', episode.id)] : []
    },
    would(args, ctx) {
      const at = filmAt(ctx, options, args)
      const next = written(at, args, options)
      const id = filmId('story', next.id)
      const before = at.doc.nodes[id]
      const change: Change = {
        table: 'nodes',
        id,
        ...(before && { before }),
        after: { id, type: 'story', position: { x: 0, y: 0 }, params: next.story },
      }
      const operations = args.operations.map((item) =>
        item.op === 'restore' ? { ...item, version: at.episode.history.find(({ id }) => id === item.version)?.name } : item,
      )
      return { changes: [change], rest: { ...args, episode: args.newEpisode ? undefined : at.episode.name, operations } }
    },
    async run(args, ctx) {
      const at = filmAt(ctx, options, args)
      const next = written(at, args, options)
      const film = args.newEpisode ? { ...at.film, episodes: [...at.film.episodes, next] } : replaceEpisode(at.film, next)
      const rev = await saveFilm(ctx, at, film)
      const episode = ctx.handles.of('e', next.id)
      const versions = next.history.slice(args.newEpisode ? 0 : at.episode.history.length).map(({ id }) => ctx.handles.of('v', id))
      const saved = versions.length ? ` Saved versions: ${versions.join(', ')}.` : ''
      const lines =
        !next.story.shots.length && next.story.script.trim()
          ? `\nIf asked for one shot per line, call edit_shots directly: ${JSON.stringify({ episode, operations: [{ op: 'replace', script: true, rev }] })}`
          : ''
      return {
        text: `Episode ${episode}: ${next.story.script.length} characters.${saved}${lines}`,
        ...(args.newEpisode && { createdEpisode: { episode: next.id, cut: next.activeCut } }),
      }
    },
  })
  registerFilmShots(registry, options)
  registerFilmSettings(registry, options)
}
