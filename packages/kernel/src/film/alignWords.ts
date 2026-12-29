import { lstat, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { AlignWordsOp } from '../shared/alignWords'
import type { ProductionResult } from '../shared/production'
import type { WordTiming } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { parseSubtitles, placeCues, placeSourceCues } from '../shared/subtitles'
import { spokenWords } from '../shared/textAnimation'
import { endOf, laidOut, playedCut, type Caption, type PlayedCaption } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import { playingSound, soundFile } from './workingSound'
type Time = { start: number; end: number }
type Word = Time & { text: string }
type Recording = Awaited<ReturnType<typeof soundFile>>
const key = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, '')
const seconds = z.number().min(0).max(10_000_000)
const row = z.object({ word: z.string().max(256), start: seconds, end: seconds })
const list = z.array(z.unknown()).max(20_000)
const rows = z.object({ words: list })
const segments = z.object({ segments: list })

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new KernelError('invalid', '无法读取逐词时间 JSON')
  }
}

function readWords(value: string): Word[] {
  const text = value.trim()
  let words: Word[]
  if (text.startsWith('[') || text.startsWith('{')) {
    const data = json(text)
    const blocks = segments.safeParse(data)
    const entries = Array.isArray(data)
      ? [{ words: data }]
      : rows.safeParse(data).success
        ? [data]
        : blocks.success
          ? blocks.data.segments
          : []
    words = []
    for (const entry of entries) {
      const parsed = rows.safeParse(entry)
      if (!parsed.success) throw new KernelError('invalid', '需要逐词时间 words，不能用整句的时间代替')
      for (const item of parsed.data.words) {
        const word = row.safeParse(item)
        if (!word.success) throw new KernelError('invalid', '每个词需要 word、start 和 end，时间单位为秒')
        words.push({ text: word.data.word.trim(), start: word.data.start, end: word.data.end })
      }
    }
  } else {
    // A normal subtitle cue only times a sentence. It must not become guessed individual word times.
    let parsed: ReturnType<typeof parseSubtitles>
    try {
      parsed = parseSubtitles(text)
    } catch {
      throw new KernelError('invalid', '请选择逐词 JSON 或每条只有一个字词的 SRT / VTT 文件')
    }
    if (parsed.skipped || /<\d[\d:.]*>/u.test(text)) throw new KernelError('invalid', '请把每个字词放在独立的 SRT / VTT 时间段内')
    const tokenizer = new Intl.Segmenter('zh', { granularity: 'word' })
    words = parsed.cues
    for (const word of words) {
      if (word.text.length > 256 || Array.from(tokenizer.segment(word.text)).filter((part) => part.isWordLike).length !== 1)
        throw new KernelError('invalid', 'SRT / VTT 每条只能有一个字词，不能用整句的时间代替')
    }
  }
  let last = 0
  for (const word of words) {
    if (word.text.length > 256 || /\S\s+\S/u.test(word.text) || !key(word.text))
      throw new KernelError('invalid', '请为每个字词分别提供时间')
    if (word.start < last || word.end <= word.start || !Number.isFinite(word.end))
      throw new KernelError('invalid', '逐词时间须递增，不能重叠或为空')
    last = word.end
  }
  return words
}

/** Only timed tokens enter the alignment. A partial recognition is not a licence to fill gaps by interpolation. */
const transcript = z.object({
  transcription: z.array(
    z.object({
      tokens: z.array(
        z.object({
          text: z.string(),
          id: z.int(),
          t_dtw: z.number().optional(),
          offsets: z.object({ from: z.number(), to: z.number() }).optional(),
        }),
      ),
    }),
  ),
})

async function recognize(input: ProductionInput, id: string, language: string): Promise<{ audio: Recording; words: Word[] }> {
  if (!input.local) throw new KernelError('refused', '只能在本机使用 whisper-cli 对齐对白')
  const { signal, dir } = input
  const model = join(input.models, 'whisper', 'ggml-base.bin')
  const file = await lstat(model).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!file?.isFile() || !file.size)
    throw new KernelError('unavailable', '模型库缺少 whisper/ggml-base.bin，请先添加本地模型或导入逐词时间')
  const runtime = await input.runtime()
  const cli = { name: 'Whisper', command: 'whisper-cli', signal, cwd: dir, log: { skip: true as const } }
  const options = new Set([
    '--model',
    '--file',
    '--language',
    '--no-gpu',
    '--output-json-full',
    '--output-file',
    '--max-len',
    '--split-on-word',
    '--dtw',
  ])
  const help = await runtime.process
    .run({
      ...cli,
      args: ['--help'],
      timeoutMs: 10_000,
      onLine: (_, line) => {
        for (const option of line.match(/--[\w-]+/gu) ?? []) options.delete(option)
      },
    })
    .catch(() => {
      signal.throwIfAborted()
      throw new KernelError('unavailable', '未找到可运行的本地 whisper-cli，请检查安装或导入逐词时间')
    })
  signal.throwIfAborted()
  if (help.code !== 0 || options.size)
    throw new KernelError('unavailable', '本地 whisper-cli 不支持 DTW 逐词时间，请检查版本或导入逐词时间')
  const audio = await soundFile(input, id)
  const output = join(dirname(audio.path), 'alignment')
  const pcm = output + '.wav'
  await input.room(Math.ceil((32_000 * audio.frames) / input.cut.fps) + 8_000_000)
  const decoded = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    args: ['-nostdin', '-v', 'error', '-i', audio.path, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', pcm],
  })
  signal.throwIfAborted()
  if (decoded.code !== 0) throw new KernelError('unavailable', '无法为本地对白识别准备声音')
  input.progress(0.25)
  const result = await runtime.process.run({
    ...cli,
    args: [
      '--model',
      model,
      '--file',
      pcm,
      '--language',
      language,
      '--no-gpu',
      '--dtw',
      'base',
      '--max-len',
      '1',
      '--split-on-word',
      '--output-json-full',
      '--output-file',
      output,
    ],
  })
  signal.throwIfAborted()
  const unavailable = new KernelError('unavailable', '本地 Whisper 没有返回可用的词时，请检查模型和对白')
  if (result.code !== 0) throw unavailable
  const path = output + '.json'
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw unavailable
    throw error
  })
  if (!info.isFile() || info.size > 8_000_000) throw unavailable
  const parsed = transcript.safeParse(json(await readFile(path, { encoding: 'utf8', signal })))
  if (!parsed.success) throw unavailable
  const words: Word[] = []
  for (const segment of parsed.data.transcription) {
    let part: Word | undefined
    for (const token of segment.tokens) {
      if (token.id >= 50257 || !key(token.text) || !token.offsets) continue
      // The DTW anchors are centiseconds; token offsets in the JSON are milliseconds.
      const anchor = (token.t_dtw ?? -1) * 10
      // A build can accept --dtw but emit only segment-derived offsets. Those are not acoustic anchors.
      if (anchor < 0 || anchor >= token.offsets.to) continue
      const start = anchor / 1000
      const end = token.offsets.to / 1000
      // Rejoin subword pieces without inventing boundaries inside a token carrying several Han characters.
      if (part && !/^\s/u.test(token.text) && !/\p{Script=Han}/u.test(part.text + token.text)) {
        part.text += token.text
        part.end = end
      } else {
        part = { text: token.text, start, end }
        words.push(part)
      }
    }
  }
  if (!words.length) throw unavailable
  return { audio, words }
}

/** Measure only 10 ms voice-band energy windows in the retimed audio, not an array of PCM samples. */
async function energy(input: ProductionInput, audio: Recording) {
  const runtime = await input.runtime()
  const field = 'lavfi.astats.Overall.RMS_level'
  const filters = [
    'highpass=f=90',
    'lowpass=f=7000',
    'asetnsamples=n=480:p=0',
    'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level',
    `ametadata=mode=print:key=${field}:file=-`,
  ]
  const values: number[] = []
  const count = Math.ceil((100 * audio.frames) / input.cut.fps)
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal: input.signal,
    args: ['-nostdin', '-v', 'error', '-i', audio.path, '-af', filters.join(','), '-frames:a', String(count), '-f', 'null', '-'],
    onLine(stream, line) {
      if (stream !== 'stdout' || !line.startsWith(field + '=') || values.length >= count) return
      values.push(10 ** (Number(line.slice(field.length + 1)) / 20) || 0)
    },
  })
  input.signal.throwIfAborted()
  if (result.code !== 0 || !values.length) throw new KernelError('unavailable', '无法测量对白起音，请检查声音和 FFmpeg')
  return values
}

/** Keep real pauses; if a continuous phrase lacks enough measurable attacks, leave the cue alone. */
function attacks(levels: number[], from: number, to: number, count: number): Time[] {
  let peak = 0
  for (let i = from; i < to; i++) peak = Math.max(peak, levels[i]!)
  const gate = Math.max(0.001, peak * 0.07)
  const bursts: Time[] = []
  for (let i = from; i < to; i++) {
    if (levels[i]! < gate) continue
    const last = bursts.at(-1)
    if (last && i - last.end < 4) last.end = i + 1
    else bursts.push({ start: i, end: i + 1 })
  }
  const speech = bursts.filter(({ start, end }) => end - start >= 3)
  if (!speech.length) return []
  const breaks = speech.slice(1).map(({ start }, i) => {
    const end = speech[i]!.end
    return { start, end, score: start - end }
  })
  if (breaks.filter((gap) => gap.score >= 12).length >= count) return []
  if (speech.length < count) {
    // A local valley followed by an attack can separate adjacent syllables with no complete silence.
    for (const { start, end } of speech) {
      for (let i = start + 6; i < end - 6; i++) {
        const low = levels[i]!
        if (low > levels[i - 1]! || low >= levels[i + 1]!) continue
        let before = 0
        let after = 0
        for (let j = 1; j <= 6; j++) {
          before = Math.max(before, levels[i - j]!)
          after = Math.max(after, levels[i + j]!)
        }
        const flank = Math.min(before, after)
        if (flank > 2 * low && flank >= gate) breaks.push({ start: i, end: i, score: 1 - low / flank })
      }
    }
  }
  const chosen: Time[] = []
  for (const gap of breaks.sort((a, b) => b.score - a.score)) {
    if (chosen.length === count - 1) break
    if (!chosen.some((other) => Math.abs(other.start - gap.start) < 6)) chosen.push(gap)
  }
  if (chosen.length !== count - 1) return []
  chosen.sort((a, b) => a.start - b.start)
  return Array.from({ length: count }, (_, i) => ({
    start: chosen[i - 1]?.start ?? speech[0]!.start,
    end: chosen[i]?.end ?? speech.at(-1)!.end,
  }))
}

/** Force the known cue through the observed word sequence. Maximizing matched text lets a stray repeated ASR token
 * lose to a longer exact sequence. Only original word boundaries can match, never e.g. "he" inside "the". */
function match(cue: PlayedCaption, parts: ReturnType<typeof spokenWords>, heard: Word[]): WordTiming[] {
  const n = parts.length
  const m = heard.length
  if (!m) return []
  if (n * m > 2_000_000) throw new KernelError('invalid', '单条字幕的字词过多，请拆分后再对齐')
  const ends = new Map<number, number>()
  let text = ''
  const offsets = parts.map(({ from, to }, i) => {
    if (i && parts[i - 1]!.to < from) text += ' '
    const offset = text.length
    text += key(cue.text.slice(from, to))
    ends.set(text.length, i + 1)
    return offset
  })
  const through = (i: number, word: string) => {
    const at = offsets[i]!
    return text.startsWith(word, at) ? ends.get(at + word.length) : undefined
  }
  const stride = m + 1
  const score = new Uint16Array((n + 1) * stride)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const at = i * stride + j
      const end = through(i, heard[j]!.text)
      score[at] = Math.max(score[at + 1]!, score[at + stride]!, end ? end - i + score[end * stride + j + 1]! : 0)
    }
  }
  const times: WordTiming[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    const word = heard[j]!
    const end = through(i, word.text)
    const best = score[i * stride + j]!
    if (end && best === end - i + score[end * stride + j + 1]!) {
      const start = Math.max(cue.start, word.start)
      const until = Math.min(endOf(cue), word.end)
      if (until > start) times.push({ from: parts[i]!.from, to: parts[end - 1]!.to, start: start - cue.start, end: until - cue.start })
      i = end
      j++
    } else if (best === score[i * stride + j + 1]) j++
    else i++
  }
  return times
}

export async function alignWords(input: ProductionInput, op: AlignWordsOp): Promise<ProductionResult> {
  const { cut, signal } = input
  const { fps } = cut
  signal.throwIfAborted()
  if (cut.locked.includes('captions')) throw new KernelError('refused', '字幕轨已锁定')
  const layout = laidOut(cut)
  const targets = op.captions
    .map((id) => {
      const entry = layout.captions.get(id)
      if (!entry?.played) throw new KernelError('invalid', '请选择时间线上可播放的字幕')
      return { cue: entry.played, original: entry.item, offset: entry.offset }
    })
    .sort((a, b) => a.cue.start - b.cue.start)
  const notices: string[] = []
  const points: ProductionResult['points'] = []
  const edits = new Map<string, Caption>()
  let words: Word[] = []
  let waveform: { values: number[]; start: number } | undefined
  const source =
    op.action === 'clear' || (op.action === 'timestamps' && op.clock === 'cut') ? undefined : playingSound(playedCut(cut), op.sound!)
  if (source?.retime?.reverse) throw new KernelError('invalid', '请在倒放之前对齐对白')
  if (op.action === 'timestamps') {
    const supplied = readWords(op.text)
    const { placed } = source
      ? placeSourceCues(supplied, source, fps, false, source.frames, true)
      : placeCues(supplied, (t) => t * fps, Number.MAX_SAFE_INTEGER)
    words = placed.map((word) => ({
      text: key(word.text),
      start: word.start + (source?.start ?? 0),
      end: endOf(word) + (source?.start ?? 0),
    }))
    notices.push('按提供的逐词时间对齐到剪辑帧；不足一帧的词可能无法单独显示。')
  } else if (op.action !== 'clear' && source) {
    if (!targets.some(({ cue }) => source.start < endOf(cue) && cue.start < endOf(source)))
      throw new KernelError('invalid', '所选声音与字幕没有重叠')
    if (source.frames > 1200 * fps) throw new KernelError('invalid', '请将声音拆成不超过 20 分钟的片段再对齐')
    if (op.action === 'speech') {
      const audio = await soundFile(input, op.sound)
      waveform = { values: await energy(input, audio), start: audio.start }
      notices.push('仅按声音起伏和停顿估计，未识别台词内容；请回听核对。')
    } else {
      const aligned = await recognize(input, op.sound, op.language ?? 'auto')
      const { audio } = aligned
      const { placed } = placeCues(aligned.words, (t) => t * fps, audio.frames)
      for (const word of placed) {
        const last = words.at(-1)
        const start = word.start + audio.start
        if (last && last.start >= start) continue
        if (last && last.end > start) last.end = start
        words.push({ text: key(word.text), start, end: endOf(word) + audio.start })
      }
      notices.push('根据本地 Whisper 识别和原文匹配估计词时；请回听核对。')
    }
  }
  let first = 0
  let partial = 0
  let changedAnimation = false
  for (const { cue, original, offset } of targets) {
    signal.throwIfAborted()
    const { id, start, text } = cue
    if (op.action === 'clear') {
      if (!original.timings && original.animation?.type !== 'highlight') continue
      const { timings: _, ...rest } = original
      if (rest.animation?.type === 'highlight') delete rest.animation
      edits.set(id, rest)
      points.push({ item: id, frame: start, end: endOf(cue), label: '移除逐词高亮' })
      continue
    }
    if (text.length > 24_000) throw new KernelError('invalid', '字幕过长，请拆分后再对齐')
    const parts = spokenWords(text)
    if (!parts.length) continue
    if (parts.length > 6000) throw new KernelError('invalid', '每条字幕最多对齐 6000 个字词')
    let times: WordTiming[]
    if (waveform) {
      const { values, start: origin } = waveform
      const tick = (frame: number) => Math.round(((frame - origin) * 100) / fps)
      const local = (t: number) => Math.max(0, Math.min(cue.frames, origin + Math.round((t * fps) / 100) - start))
      const windows = attacks(values, Math.max(0, tick(start)), Math.min(values.length, tick(endOf(cue))), parts.length)
      times = windows
        .map((time, i) => ({ ...parts[i]!, start: local(time.start), end: local(time.end) }))
        .filter((span) => span.start < span.end)
    } else {
      while (first < words.length && words[first]!.end <= start) first++
      let after = first
      while (after < words.length && words[after]!.start < endOf(cue)) after++
      times = match(cue, parts, words.slice(first, after))
    }
    if (!times.length) continue
    const incomplete = times.map((span) => key(text.slice(span.from, span.to))).join('') !== key(text)
    if (incomplete) partial++
    if (original.animation && original.animation.type !== 'highlight') changedAnimation = true
    points.push({
      item: id,
      frame: start + times[0]!.start,
      end: start + times.at(-1)!.end,
      label: `${times.length} 处高亮${incomplete ? '（部分匹配）' : ''}`,
    })
    if (offset)
      for (const time of times) {
        time.start += offset
        time.end += offset
      }
    edits.set(id, {
      ...original,
      timings: times,
      animation: original.animation?.type === 'highlight' ? original.animation : { type: 'highlight' },
      ...((incomplete || op.action !== 'timestamps') && { review: true }),
    })
  }
  if (!edits.size)
    throw new KernelError(
      'invalid',
      op.action === 'clear'
        ? '选中字幕没有逐词高亮'
        : op.action === 'speech'
          ? '起音或停顿不足，无法可靠区分字词，请导入逐词时间或使用本地识别'
          : '没有与字幕原文和时间范围匹配的字词，请检查时间基准和对白',
    )
  notices.push(`${op.action === 'clear' ? '移除' : '更新'} ${edits.size} 条字幕的逐词高亮。`)
  if (changedAnimation) notices.push('逐词高亮将替换这些字幕原有的文字动画。')
  if (partial) notices.push(`${partial} 条字幕仅部分匹配，没有时间证据的字词不高亮。`)
  if (targets.length > edits.size) notices.push(`${targets.length - edits.size} 条字幕未变动。`)
  return { cut: { ...cut, captions: cut.captions.map((cue) => edits.get(cue.id) ?? cue) }, notices, points }
}
