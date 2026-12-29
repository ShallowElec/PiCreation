/** Inspect the post-fader programme locally. No recordings leave the machine; recognized words require a separate decision. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { equal } from '@picreation/core'
import { z } from 'zod'
import { requireScope } from '../auth'
import { intersects } from '../film/composite'
import { NoFfmpeg } from '../film/ffmpeg'
import { hasGain, renderStems, type FilmRuntime } from '../film/render'
import { transcribe } from '../film/transcribe'
import { playingSound } from '../film/workingSound'
import { jailed, jailedTo, ownersOnly } from '../jail'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import { filmService, rendering, resolveAsset } from '../routes/film'
import { privateText } from '../shared/creationMedia'
import { editEvents } from '../shared/editEvents'
import { mediaKindOf } from '../shared/mediaId'
import { itemId, rangeSchema, type FilmRange } from '../shared/productionFields'
import { isFull, NO_ROOM } from '../shared/reason'
import { travel } from '../shared/retime'
import { KernelError, type CallContext } from '../shared/rpc'
import { wordsIn } from '../shared/shotLength'
import { parseSubtitles, placeSourceCues } from '../shared/subtitles'
import { audible, audioTracks, detached, endOf, filmLength, playedCut, type PlayedCut, type PlayedSound } from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutTarget } from './cut'
import { cutOwner } from './cutDelivery'
import { MAX_TEXT } from './dispatcher'
import type { ToolContext, ToolRegistry } from './registry'

const input = z
  .strictObject({
    ...cutTarget,
    range: rangeSchema.optional(),
    eventId: z.string().min(1).max(64).optional(),
    track: z.enum(audioTracks).optional(),
    soundId: itemId.optional(),
    transcribe: z
      .enum(['auto', 'zh', 'en'])
      .optional()
      .describe('Ask before returning local Whisper text for exactly one complete dialogue soundId. No subtitles written.'),
  })
  .refine(({ range, eventId }) => !!range !== !!eventId, 'Choose exactly one of range or eventId.')
  .refine(({ track, soundId }) => !track || !soundId, 'Choose at most one of track or soundId.')

type Args = z.infer<typeof input>
type Track = (typeof audioTracks)[number]
const db = (amplitude: number) => (amplitude ? Math.round(2000 * Math.log10(amplitude)) / 100 : null)
const silence = 10 ** (-60 / 20)
const dialogueGate = 10 ** (-45 / 20)

/** Bound each finding independently so even rapid oscillations cannot crowd out an isolated overload. */
function spans() {
  const report = { frames: 0, ranges: [] as FilmRange[], omitted: 0 }
  let last: FilmRange | undefined
  function add(frame: number) {
    report.frames++
    if (last?.end === frame) last.end++
    else {
      last = { start: frame, end: frame + 1 }
      if (report.ranges.length < 10) report.ranges.push(last)
      else report.omitted++
    }
  }
  return { add, report }
}

function meter() {
  let total = 0,
    peak = 0,
    energy = 0,
    high = 0
  let peakFrame: number | null = null,
    firstFrame: number | null = null,
    lastFrame: number | null = null
  return {
    add(sample: number) {
      energy += sample * sample
      high = Math.max(high, Math.abs(sample))
    },
    frame(frame: number, samples: number) {
      if (!Number.isFinite(energy)) throw new KernelError('invalid', '声音包含无效采样')
      if (high > peak) {
        peak = high
        peakFrame = frame
      }
      total += energy
      const rms = Math.sqrt(energy / samples)
      if (rms >= silence) {
        firstFrame ??= frame
        lastFrame = frame
      }
      const result = { rms, peak: high }
      energy = high = 0
      return result
    },
    report(samples: number) {
      return { peakDbfs: db(peak), peakFrame, rmsDbfs: db(Math.sqrt(total / samples)), firstFrame, lastFrame }
    },
  }
}

/** A cue says when to look for signal, not that someone spoke. Do not count bound subtitles as a second speaker. */
function schedule(cut: PlayedCut, range: FilmRange, soundId?: string) {
  const cues = new Uint8Array(range.end - range.start)
  for (const sound of cut.sounds) {
    if (sound.track !== 'dialogue' || (soundId && sound.id !== soundId)) continue
    const end = Math.min(range.end, endOf(sound))
    for (let at = Math.max(range.start, sound.start); at < end; at++) {
      const i = at - range.start
      cues[i] = cues[i] ? 2 : 1
    }
  }
  if (!cut.muted.includes('captions'))
    for (const cue of cut.captions) {
      if (cue.lane || !cue.text.trim() || (soundId && cue.soundId !== soundId)) continue
      const end = Math.min(range.end, endOf(cue))
      for (let at = Math.max(range.start, cue.start); at < end; at++) cues[at - range.start] ||= 1
    }
  return cues
}

function measure(cut: PlayedCut, range: FilmRange, stems: { track: Track; data: Buffer }[], isolated?: Track, soundId?: string) {
  // Boundaries are absolute: at 29 fps even the sample count of a single frame depends on its position.
  const at = (frame: number) => Math.round((frame * 48_000) / cut.fps)
  const origin = at(range.start)
  const samples = (at(range.end) - origin) * 2
  const buses = stems.map(({ track, data }) => {
    if (data.length !== samples * 4) throw new KernelError('unavailable', '声音片段不完整')
    return { track, data, level: meter() }
  })
  const mix = meter()
  const quiet = spans(),
    clip = spans(),
    overlap = spans(),
    masking = spans()
  const activity = spans(),
    gaps = spans(),
    plannedOverlap = spans()
  const cues = !isolated || isolated === 'dialogue' ? schedule(cut, range, soundId) : undefined
  let expectedFrames = 0
  let worst: { frame: number; dialogueDbfs: number; backgroundDbfs: number; marginDb: number } | undefined
  let from = 0
  for (let frame = range.start; frame < range.end; frame++) {
    const to = (at(frame + 1) - origin) * 2
    const count = to - from
    let background = 0
    // Sum the aligned samples, not their dB values. Preserve both stereo channels, cancellation and headroom above 0 dBFS.
    for (let i = from; i < to; i++) {
      let voice = 0,
        bed = 0
      for (const bus of buses) {
        const value = bus.data.readFloatLE(i * 4)
        bus.level.add(value)
        if (bus.track === 'dialogue') voice = value
        else bed += value
      }
      mix.add(voice + bed)
      background += bed * bed
    }
    from = to
    const { rms, peak } = mix.frame(frame, count)
    if (rms < silence) quiet.add(frame)
    if (peak >= 1 - 1 / 32768) clip.add(frame)
    let active = 0,
      dialogue = 0
    for (const bus of buses) {
      const measured = bus.level.frame(frame, count).rms
      if (measured >= silence) active++
      if (bus.track === 'dialogue') dialogue = measured
    }
    if (active > 1) overlap.add(frame)
    const planned = cues?.[frame - range.start]
    if (planned) {
      expectedFrames++
      if (planned > 1) plannedOverlap.add(frame)
      if (dialogue < dialogueGate) gaps.add(frame)
    }
    if (dialogue < dialogueGate) continue
    activity.add(frame)
    const bed = Math.sqrt(background / count)
    if (bed >= dialogue * 10 ** (-6 / 20)) {
      masking.add(frame)
      const marginDb = db(dialogue / bed)!
      if (!worst || marginDb < worst.marginDb) worst = { frame, dialogueDbfs: db(dialogue)!, backgroundDbfs: db(bed)!, marginDb }
    }
  }
  return {
    level: mix.report(samples),
    buses: Object.fromEntries(buses.map(({ track, level }) => [track, level.report(samples)])),
    silence: quiet.report,
    clippingRisk: clip.report,
    speech: cues
      ? {
          expectedFrames,
          coveredFrames: expectedFrames - gaps.report.frames,
          signal: activity.report,
          gaps: gaps.report,
          scheduledOverlap: plannedOverlap.report,
        }
      : null,
    busOverlap: isolated ? null : overlap.report,
    maskingRisk: isolated ? null : { ...masking.report, worst },
    evidence:
      'Local pre-codec stereo at 48 kHz. Absolute [start,end) frames. RMS below -60 dBFS = quiet; null level = digital zero. Clipping risk = sample peak at 16-bit full scale or above, not true peak. Omitted counts additional ranges; narrow the request to inspect.',
    limits:
      'Coverage compares scheduled dialogue or non-title captions with dialogue-bus RMS >= -45 dBFS (includes camera). Masking risk: background within 6 dB of that signal or louder. Overlap and gaps may be intentional. Levels do not verify words, intelligibility or performance. Optional transcription is of the source trim, not the mix. transcribe_cut writes captions.',
  }
}

const unverified = (reason: string) => ({ status: 'unverified' as const, reason })
const normalized = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, '')

/** Whisper hears the selected trim at source speed. Map its actual timestamps back through the played speed curve. */
async function recognize(request: Parameters<typeof transcribe>[0], sound: PlayedSound, cut: PlayedCut) {
  let parsed
  try {
    parsed = parseSubtitles(await transcribe(request))
  } catch (error) {
    request.signal.throwIfAborted()
    if (error instanceof KernelError && error.code !== 'unavailable') throw error
    if (isFull(error)) throw error
    return unverified('未取得有效的识别结果，请检查本机 Whisper 基础模型、FFmpeg 转写支持及对白素材')
  }
  const { placed } = placeSourceCues(parsed.cues, sound, cut.fps, true, sound.frames, true)
  if (parsed.skipped || placed.length !== parsed.cues.length) return unverified('识别时间码不完整，未比对原文')
  const cues = placed.map(({ start, frames, text }) => ({ start: sound.start + start, end: sound.start + start + frames, text }))
  const heard = cues.map((c) => c.text).join(' ')
  if (privateText.test(heard)) return unverified('识别结果可能包含敏感信息，未发送文字')
  const original = sound.transcript?.trim()
  const reference =
    original ||
    cut.captions
      .filter((c) => !c.lane && c.soundId === sound.id && intersects(c, { start: sound.start, end: endOf(sound) }))
      .sort((a, b) => a.start - b.start)
      .map((c) => wordsIn(c.text).join(' ') || c.text)
      .join(' ')
  const expected = normalized(reference)
  return {
    status: 'recognized' as const,
    cues,
    reference: original ? 'transcript' : expected ? 'boundCaptions' : null,
    normalizedMatch: expected ? expected === normalized(heard) : null,
    limits: 'Source-speed Whisper estimate mapped to cut frames. Match ignores case, spacing and punctuation, not a human verdict.',
  }
}

export function registerCutListen(
  registry: ToolRegistry,
  parts: KernelParts,
  processes: ProcessSupervisor,
  present: (caller: CallContext) => boolean,
): void {
  const options = { views: parts.views, catalog: (account: string) => parts.backends.info(account) }
  const { runtime, room } = filmService(parts, processes)
  const runner = rendering(processes, { id: 'picreation.cut-listen', quiet: true, nice: 10 })
  function current(args: Args, ctx: ToolContext) {
    const by = cutOwner(ctx)
    ownersOnly(by.principal, '检查剪辑声音')
    if (
      !ctx.client ||
      by.client !== ctx.client ||
      by.principal?.kind === 'agent' ||
      !present(by) ||
      (!parts.views.of(ctx.client) && parts.views.active(ctx.account!))
    )
      throw new KernelError('forbidden', '请从当前账号的项目页检查声音')
    if (args.transcribe) {
      requireScope(by.principal, 'run')
      if (by.remote || !ctx.textRecipient) throw new KernelError('refused', '请在本机选择接收识别文字的对话模型')
    }
    if (parts.current() !== ctx.session) throw new KernelError('conflict', '项目已切换，请重新读取剪辑')
    const now = activeCutFor(ctx, options)
    checkCutTarget(now, args)
    return now
  }
  function selection(args: Args, ctx: ToolContext) {
    const before = current(args, ctx)
    const cut = playedCut(before.cut)
    const { soundId, eventId } = args
    const event = eventId ? editEvents(cut, before.episode).find((item) => item.id === eventId) : undefined
    if (eventId && !event) throw new KernelError('not-found', '未找到当前剪辑事件，请重新读取事件')
    const range = event ? { start: event.start, end: event.end } : args.range!
    if (range.end > filmLength(cut) || range.end <= range.start) throw new KernelError('invalid', '声音范围超出剪辑')
    if (range.end - range.start > 30 * cut.fps) throw new KernelError('invalid', '每次最多检查 30 秒，请缩小 range 分段检查')
    const item = soundId ? playingSound(cut, soundId) : undefined
    if (item && (!intersects(item, range) || detached(before.cut).has(item.id)))
      throw new KernelError('invalid', '请选择检查范围内的声音，已分离的原声请用声音片段 ID')
    const track = item ? ('track' in item ? item.track : 'dialogue') : args.track
    const sound = item && 'track' in item && item.track === 'dialogue' ? item : undefined
    if (args.transcribe && (!sound || sound.start !== range.start || endOf(sound) !== range.end))
      throw new KernelError('invalid', '识别时须指定单条对白 soundId 和完整播放区间，可直接使用对应的 eventId')
    return { before, cut, event, range, item, track, sound, recipient: ctx.textRecipient }
  }
  // A follow-shot can change independently of the saved revision. Pin the exact selection the owner saw.
  const pending = new WeakMap<ToolContext, ReturnType<typeof selection>>()
  registry.register({
    name: 'listen_range',
    does: [],
    title: '测量剪辑声音',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'read',
    input,
    description:
      'Owner only. Copy the read_cut target. Measure the local post-fader programme over exactly one absolute range [start,end) or read_edit_events eventId, up to 30 seconds. Optionally isolate one track or soundId (timeline sound, attached video or overlay), respecting mute and solo. Returns levels, quiet, overload, dialogue coverage and masking risks. No media sent. Optional transcribe requires local run permission, a complete dialogue soundId and explicit approval to send recognized words, never the recording. No timeline writes or remote ASR.',
    confirm(args, ctx) {
      if (!args.transcribe) return
      const selected = selection(args, ctx)
      const { range, cut, recipient } = selected
      const sound = selected.sound!
      const label = privateText.test(sound.source.name) ? '' : sound.source.name.slice(0, 100)
      pending.set(ctx, selected)
      return {
        title: '允许离线识别这条对白并将识别文字发给小派？',
        scope: 'own',
        danger: true,
        details: [
          { type: 'fact', label: '接收模型', value: recipient! },
          { type: 'fact', label: '剪辑范围', value: `${cut.name} · 第 ${range.start + 1} 至 ${range.end} 帧（${cut.fps} 帧/秒）` },
          {
            type: 'fact',
            label: '对白片段',
            value: `第 ${cut.sounds.filter((s) => s.track === 'dialogue').indexOf(sound) + 1} 条 · ${label || '对白原声'}（${args.transcribe}）`,
          },
          {
            type: 'text',
            text: '本机按原速识别这段对白的混音前原声（含调低音量的部分），与工程记录或关联字幕比对。仅发送识别文字、时间码和检查结论，不发送录音或工程原文，不改动字幕。',
          },
        ],
        accept: '识别并发送文字',
        decline: '不识别',
      }
    },
    async run(args, ctx) {
      const selected = args.transcribe ? pending.get(ctx) : selection(args, ctx)
      pending.delete(ctx)
      if (!selected) throw new KernelError('refused', '未获准识别对白')
      const { before, cut, event, range, item, track, sound, recipient } = selected
      const { session } = ctx
      const { rev, episodeId, cutId, soundId } = args
      const by = cutOwner(ctx)
      const check = () => {
        const now = current(args, ctx)
        if (now.document !== before.document || !equal(now.cut, before.cut) || recipient !== ctx.textRecipient)
          throw new KernelError('conflict', '剪辑或接收模型已更改，请重新核对')
      }
      if (args.transcribe) check()
      const tracks = track
        ? [track]
        : audioTracks.filter(
            (t) => t === 'dialogue' || (audible(cut, t) && cut.sounds.some((s) => s.track === t && intersects(s, range) && hasGain(s))),
          )
      const clip = soundId ?? event?.item
      const target = { episodeId, cutId, rev, frame: event?.frame ?? range.start, ...(clip && { clip }) }
      ctx.progress('剪辑 · 测量声音', target)
      return session.alongside(async (ending) => {
        const deadline = AbortSignal.timeout(90_000)
        const signal = AbortSignal.any([ctx.signal, ending, deadline])
        const resolve = resolveAsset(session)
        const inputs = new Set<string>()
        let voiceSource: string | undefined
        // A project container must never be interpreted as a playlist. Input options reset at every -i, including premixes.
        const local = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,wav,mp3']
        try {
          await room()
          const tools = await runtime(signal, false)
          check()
          const safe: FilmRuntime = {
            ...tools,
            process: {
              run(spec) {
                if (!present(by)) throw new KernelError('forbidden', '请从当前账号的项目页检查声音')
                if (parts.current() !== session || session.bus.rev !== rev) throw new KernelError('conflict', '项目已更改，请重新读取剪辑')
                const args =
                  spec.command === tools.ffprobe
                    ? [...local, ...spec.args]
                    : spec.args.flatMap((arg, i) => (arg === '-i' && inputs.has(spec.args[i + 1]!) ? [...local, arg] : arg))
                return runner.run({ ...spec, args })
              },
            },
          }
          const dir = await mkdtemp(join(parts.temp, 'picreation-listen-'))
          try {
            const files = await renderStems(
              {
                cut: before.cut,
                dir,
                signal,
                room,
                runtime: safe,
                pcm: { range, ...(soundId && { soundId }) },
                async resolve(asset) {
                  signal.throwIfAborted()
                  const file = await resolve(asset)
                  const kind = mediaKindOf(asset)
                  if (!file || (kind !== 'video' && kind !== 'audio')) return
                  const path = await jailedTo(session.project.dir, await jailed(by.principal, file))
                  inputs.add(path)
                  if (sound?.source.asset === asset) voiceSource = path
                  return path
                },
              },
              tracks,
            )
            const stems = []
            for (const file of files) stems.push({ track: file.track, data: await readFile(file.path, { signal }) })
            const result = measure(cut, range, stems, track, soundId)
            const scope = soundId ? 'sound' : track ? 'track' : 'programme'
            const summary = {
              rev,
              range,
              fps: cut.fps,
              scope,
              ...(track && { track, muted: !audible(cut, track) || (!!item && !hasGain(item)) }),
              ...result,
            }
            if (!args.transcribe || !sound) return { text: JSON.stringify(summary) }
            check()
            ctx.progress('剪辑 · 离线核对台词', target)
            let transcription
            if (sound.retime?.reverse || travel(sound, sound.frames) > 30 * cut.fps)
              transcription = unverified('倒放或原速超过 30 秒的对白不支持识别，台词未验证')
            else if (!voiceSource || !result.speech?.signal.frames) transcription = unverified('未测得足够的对白信号，台词未验证')
            else
              transcription = await recognize(
                {
                  source: voiceSource,
                  sound,
                  fps: cut.fps,
                  language: args.transcribe,
                  models: parts.library.dir,
                  temp: dir,
                  signal,
                  runtime: async () => safe,
                },
                sound,
                cut,
              )
            const text = JSON.stringify({ ...summary, transcription })
            return {
              text: text.length <= MAX_TEXT ? text : JSON.stringify({ ...summary, transcription: unverified('识别结果过长，未发送文字') }),
            }
          } finally {
            await rm(dir, { recursive: true, force: true })
            check()
            signal.throwIfAborted()
          }
        } catch (error) {
          if (ctx.signal.aborted || ending.aborted) throw new KernelError('refused', '已取消声音检查')
          if (deadline.aborted) throw new KernelError('unavailable', '声音检查超时，请缩小范围或选择单一轨道')
          if (error instanceof NoFfmpeg || (error instanceof KernelError && ['conflict', 'forbidden', 'refused'].includes(error.code)))
            throw error
          // Export diagnostics can contain source names and decoder paths. They do not belong in a model response.
          if (error instanceof KernelError && error.code === 'not-found')
            throw new KernelError('not-found', '找不到声音素材，请重新关联素材')
          throw new KernelError('unavailable', isFull(error) ? NO_ROOM : '无法测量声音，请检查素材和本机 FFmpeg')
        }
      })
    },
  })
}
