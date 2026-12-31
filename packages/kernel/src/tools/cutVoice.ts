/** Prepare editable speech recipes. The run tools alone may send the script or incur a charge. */
import { z } from 'zod'
import { OWNER } from '../auth'
import { castVoices } from '../film/performanceVoice'
import { SOUND_STRIP } from '../mediaFiles'
import type { KernelParts } from '../parts'
import type { BackendInfo } from '../shared/api'
import type { VoiceCue } from '../shared/filmCreation'
import { voiceCues } from '../shared/creationVoice'
import { cardRects, defaultRecipe, fitRecipe, IMAGE, initialSampling, speechModels, type ImageParams } from '../shared/image'
import { NODE_SIZE, placeAround } from '../shared/layout'
import { fieldPatch } from '../shared/modelFields'
import { voiceRoleProblem, voiceValues } from '../shared/performanceVoice'
import { voiceRoleSchema } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import type { Cut } from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutTarget } from './cut'
import { MAX_TEXT } from './dispatcher'
import { write } from './edit'
import type { ToolContext, ToolRegistry } from './registry'

const words = z
  .string()
  .trim()
  .min(1)
  .refine((text) => !text.includes('\0'), '不能含空字符')
const label = words.max(128)
const script = words.max(4000)
const line = z.strictObject({
  cue: words.max(256).describe('A voiceCues id from read_cut.'),
  text: script.optional().describe('Only the words to speak, e.g. the approved translation. Defaults to the cue text.'),
  speaker: label.optional().describe('Override the role for this cue.'),
  voice: words.max(512).optional().describe('One preset id per uncast speaker, or auto. No reference audio.'),
  emotion: words.max(512).optional().describe('Override acting direction, never part of the spoken text.'),
  speed: voiceRoleSchema.shape.speed,
  pauseMs: voiceRoleSchema.shape.pauseMs,
  breath: voiceRoleSchema.shape.breath,
})
const input = z.strictObject({
  ...cutTarget,
  model: words
    .max(512)
    .optional()
    .describe('A ready text-to-speech model at the selected location. Omit to use the saved model of each cast speaker.'),
  lines: z
    .array(line)
    .min(1)
    .max(50)
    .refine((rows) => new Set(rows.map((row) => row.cue)).size === rows.length, '同一句只能选择一次'),
})

export function registerCutVoice(registry: ToolRegistry, parts: KernelParts): void {
  registry.register({
    name: 'prepare_cut_voice',
    does: ['canvas.paste'],
    title: '准备配音候选',
    description:
      'Copy the live target and voiceCues ids from read_cut. Create one editable audio card per line, without generating or changing the cut. ' +
      'Honors the cut’s saved cast, including per-speaker models. Change fixed voices with performanceVoice cast first. ' +
      'Get approval via propose_plan before generate on the picture handles, then wait_for_run. Refresh read_cut, use search_cut_media ' +
      'for finished takes and compose_cut localize with only returned speed values. Apply returned pauseMs/breath with performanceVoice ' +
      'phrase at a word boundary on the placed dialogue. Controls already handled by the model are not returned for post-processing.',
    effect: 'edit',
    input,
    source: 'builtin',
    async run(args, ctx) {
      const info = parts.backends.info(ctx.account ?? OWNER)
      const active = activeCutFor(ctx, { views: parts.views, catalog: () => info })
      checkCutTarget(active, args)
      if (parts.current() !== ctx.session) throw new KernelError('conflict', '项目已切换，请重新读取剪辑')
      const { cut, episode } = active
      const { candidates, result } = voiceCards(info, cut, voiceCues(cut, episode), args)
      // Leave room for each new handle and the revision. Never create cards the caller cannot identify after truncation.
      if (JSON.stringify(result).length + result.lines.length * 18 + 32 > MAX_TEXT)
        throw new KernelError('invalid', '配音清单过长，请分批准备')
      const ids = pasteSoundCards(
        ctx,
        candidates.map(({ params }) => params),
      )
      ids.forEach((id, i) => (result.lines[i]!.picture = ctx.handles.of('p', id)))
      ctx.cardProgress?.(`画布 · 准备 ${ids.length} 句配音`, ids[0]!, '新建独立配音卡，保留时间线原声，尚未提交生成')
      return { text: JSON.stringify({ ...result, rev: ctx.session.bus.rev }) }
    },
  })
}

export function pasteSoundCards(ctx: ToolContext, cards: ImageParams[]) {
  const sizes = cards.map(({ recipe, results }) => {
    const { width, height } = recipe ?? results[0]!
    return { w: NODE_SIZE, h: (NODE_SIZE * height) / width }
  })
  const positions = placeAround(sizes, { x: 0, y: 0 }, cardRects(ctx.session.bus.document))
  const nodes = cards.map((params, i) => ({ key: String(i), type: IMAGE, position: positions[i]!, params }))
  const { ids } = write(ctx, 'canvas.paste', { nodes, edges: [] }, []) as { ids: string[] }
  ctx.handles.saw(ids, ctx.session.bus)
  return ids
}

export function voiceCards(info: BackendInfo, cut: Cut, cues: VoiceCue[], args: Pick<z.infer<typeof input>, 'lines' | 'model'>) {
  const byId = new Map(cues.map((cue) => [cue.id, cue]))
  const saved = new Map(cut.cast?.map((role) => [role.speaker, role]))
  const lines = args.lines.map(({ cue, ...changes }) => {
    const source = byId.get(cue)
    if (!source) throw new KernelError('not-found', '所选台词不在当前剪辑中，请重新读取 voiceCues')
    const text = script.safeParse(changes.text ?? source.text)
    if (!text.success) throw new KernelError('invalid', '请为每句填写 1 到 4000 个字符的配音稿，不能含空字符')
    const speaker = changes.speaker ?? source.speaker
    const role = saved.get(speaker)
    const model = role?.model ?? args.model
    if (!model) throw new KernelError('invalid', `请为「${speaker}」选择配音模型或先保存角色设定`)
    if (
      role &&
      ((args.model && args.model !== model) ||
        (changes.voice && changes.voice !== 'auto' && changes.voice.toLowerCase() !== role.voice.toLowerCase()))
    )
      throw new KernelError('conflict', `「${speaker}」已有不同的模型或音色，请先修改角色配音设定`)
    return {
      ...source,
      ...role,
      ...changes,
      speaker,
      text: text.data,
      model,
      voice: role?.voice ?? changes.voice,
    }
  })
  const notices = new Set<string>()
  const models = speechModels(info)
  const groups = Map.groupBy(lines, (item) => item.model)
  const setups = new Map(
    [...groups].map(([id, batch]) => {
      const model = models.find((m) => m.id === id)
      if (!model) throw new KernelError('unavailable', '请先选择可运行的文字配音模型和运行位置，不能使用音乐模型')
      const plugin = info.backends.find((b) => b.id === model.backend)!.plugin
      const fields = new Map(model.fields?.map((f) => [f.id, f]))
      const roles = castVoices(model, cues, batch, cut.cast)
      const catalog = { models: [model], backends: info.backends }
      const base = initialSampling(
        defaultRecipe({ ...SOUND_STRIP, count: 1, model: model.id, tier: model.tiers[0] ?? '' }, catalog),
        catalog,
      )
      if ([...roles.values()].includes('auto')) notices.add('模型使用默认音色，不能保证不同台词音色一致。')
      return [id, { model, plugin, fields, roles, catalog, base }]
    }),
  )
  const candidates = lines.map(({ id: cue, text, speaker, emotion, speed, pauseMs, breath, start, frames, model: id }) => {
    const { model, plugin, fields, roles, catalog, base } = setups.get(id)!
    const voice = roles.get(speaker)!
    const role = { speaker, model: id, voice, emotion, speed, pauseMs, breath }
    const values = voiceValues(role, model)
    const problem = voiceRoleProblem(role, model, values)
    if (problem) throw new KernelError('invalid', `「${speaker}」的配音参数无效：${problem}`)
    const duration = Math.max(1, Math.min(60, frames / cut.fps))
    let recipe = fitRecipe({ ...base, output: 'audio', speech: { backend: model.backend, plugin }, prompt: text, duration }, catalog)
    const playback = speed !== undefined && speed !== 1 && values.speed === undefined
    const pause = !!pauseMs && values.pauseMs === undefined
    const inhale = !!breath && values.breath === undefined
    if (playback) notices.add('模型不支持语速，请在放入时间线时使用返回的播放倍率。')
    if (emotion && !values.emotion) notices.add('模型不支持情绪控制，表演提示仅保留在候选卡名称中。')
    if (pause) notices.add('请在配音放入对白轨后选择断句点，使用返回的停顿和气声参数；停顿不超过录音时长的一半。')
    for (const [key, value] of Object.entries(values)) {
      recipe = { ...recipe, ...fieldPatch(recipe, plugin, model.id, fields.get(key)!, value) }
    }
    const name = [
      '配音',
      speaker,
      emotion,
      playback && `${speed}×`,
      pause && `停顿 ${pauseMs} 毫秒`,
      inhale && `气声 ${breath}`,
      `${start} 帧`,
    ]
      .filter(Boolean)
      .join(' · ')
    const params: ImageParams = { name, recipe, results: [], current: 0, size: NODE_SIZE, steps: [], outputs: {} }
    return {
      params,
      line: {
        cue,
        speaker,
        voice,
        emotion,
        start,
        frames,
        ...(groups.size > 1 && { model: id }),
        ...(playback && { speed }),
        ...(pause && { pauseMs }),
        ...(inhale && { breath }),
      },
    }
  })
  const result = {
    ...(groups.size === 1 && { model: lines[0]!.model }),
    notices: [...notices],
    lines: candidates.map(({ line }) => ({ ...line, picture: '' })),
  }
  return { candidates, result }
}
