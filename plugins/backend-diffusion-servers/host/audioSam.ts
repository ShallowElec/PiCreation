import { createHash } from 'node:crypto'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import type { CancelSignal, GenerateRequest, ModelChoice, ModelEntry, ModelLibrary } from '@picreation/plugin-api'
import { failure } from './audioRun.ts'
import type { AudioRun } from './audioTypes.ts'
import { AUDIO_VERSION } from './release.ts'

export const samSetup =
  '声音选区：请自行取得 Meta SAM License 授权（T5 为 Apache-2.0），从 https://huggingface.co/audio-cpp/SAM-Audio-GGUF 选择 sam-audio-small-q8_0.gguf 等原版文件，独立保存到应用下载目录外，在「模型库」→「导入模型文件」添加并等待 SHA-256 校验'
export const samUpgrade = `声音选区需要 audio.cpp ${AUDIO_VERSION}，请在「引擎与平台」更新并选用该版本`

// User imports only, never download offers. LFS objects at audio-cpp/SAM-Audio-GGUF@d429aa7d3a8a5a41ad05d83a57177a98e596ee7f.
const weights = [
  ['Small Q8_0', 2379290272, '82e7aaf7b8c458f67183a4924950dbb10ad1979a9c057f1a906c79752a4ba243'],
  ['Small BF16', 2824105568, '48e51ad99e08eb976cbcbf65e1dd725b0e76b00618fd857a05dc7b7dadceb46b'],
  ['Small F32', 5640890208, 'ec80610e076c7408dcc14ba8c7bc6c321f8d691bcf093e94882898a9dbaf34f1'],
  ['Base Q8_0', 3095951072, 'e5529e940218981b67be2c58904ffca7b7eecba20b65e2e99e7d23eb5eb7bd9b'],
  ['Base BF16', 4136791712, '90f658f0043859e195ef08a298dd61d1747bc65245c0768f2d0863f3e42849b2'],
  ['Base F32', 8265738720, '34b1fec64c1e07027e7b30feb744f59cd00bc10a02daa8f86140f0fe054242cc'],
  ['Large Q8_0', 5029984064, '2ff2d4599da19353105156582f995aa433899450c27e0274f0e45cc51369abf3'],
  ['Large BF16', 7705276160, 'd3582311e5a43ae1e067b3a36c2c85a5dea946757114c611892a0fdb3e67b3ee'],
  ['Large F32', 15401675328, 'bdfe2614aca0a85eebf2304959f9783125655ecb9475e56cd180f4551d32043a'],
] as const
const models = weights.map(([variant, size, sha256]) => ({
  id: `sam-audio-${variant.toLowerCase().replace(/[ _]/g, '-')}`,
  name: `SAM Audio ${variant}`,
  size,
  sha256,
}))
export const samModel = (id: string) => models.find((m) => m.id === id)

interface Weight {
  size: number
  sha256: string
}

function outside(dir: string, file: string) {
  const part = relative(dir, file)
  return isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`)
}

function importedFile(entry: ModelEntry, dir: string, file: string) {
  const primary = file === entry.path
  if (!isAbsolute(file) || !outside(dir, file) || (primary ? entry.downloaded : !/\.gguf$/i.test(file))) return
  try {
    const path = realpathSync.native(file)
    // The default download folder does not exist until the first download.
    if (statSync(dir, { throwIfNoEntry: false }) && !outside(realpathSync.native(dir), path)) return
    const info = statSync(path)
    // A hard link's other names cannot be proven to be outside the download folder.
    if (!info.isFile() || info.nlink > 1 || info.size !== entry.size || (primary && info.mtimeMs !== entry.modified)) return
    const version = primary ? undefined : `${info.dev}:${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${path}`
    return { file, path, version }
  } catch {
    // A missing, inaccessible or dangling candidate must not hide the next import.
    return
  }
}

function samImport(entries: ModelEntry[], dir: string, weight: Weight) {
  const entry = entries.find((m) => m.format === 'gguf' && m.size === weight.size && m.sha256 === weight.sha256)
  if (!entry) return
  const primary = importedFile(entry, dir, entry.path)
  if (primary) return primary
  for (const copy of entry.copies) {
    const found = importedFile(entry, dir, copy)
    if (found) return found
  }
}

export function samChoices(entries: ModelEntry[], dir: string, device: string, version: string): ModelChoice[] {
  const choices: ModelChoice[] = []
  const base: ModelChoice = {
    id: models[0]!.id,
    name: models[0]!.name,
    creative: { studio: { kind: 'separate', audio: true, video: true, maxInputs: 2 } },
    capabilities: ['studio-audio'],
    tiers: [],
    takes: ['prompt', 'seed'],
    ...(device === 'cpu' && { processorOnly: true }),
  }
  if (version !== AUDIO_VERSION) return [{ ...base, lacking: [`audio.cpp ${AUDIO_VERSION}`], note: samUpgrade }]
  for (const weight of models) {
    const { id, name, sha256 } = weight
    const imported = samImport(entries, dir, weight)
    if (imported)
      choices.push({ ...base, id, name, file: imported.file, sha256, note: '声音选区 · SAM License · 逐帧蒙版需 FFmpeg 6+ 动态库' })
  }
  return choices.length ? choices : [{ ...base, lacking: ['SAM Audio GGUF'], note: samSetup }]
}

const frame = (time: number) => Math.ceil((time * 48000) / 1920)
const clip = /\.(?:mp4|webm)$/i
export const tooLong = '请将音频或视频裁到 60 秒以内，保留有声音的片段'

export function samProblem(r: GenerateRequest, planning: boolean) {
  const spec = r.creation?.studio
  if (r.kind !== 'audio' || r.task || spec?.kind !== 'separate' || r.params) return '请使用 SAM Audio 的「声音选区」工具'
  if (!r.prompt?.trim() || r.prompt.includes('\0') || r.prompt.length > 8192)
    return '请描述要分离的声音（建议使用简短英文，最多 8192 字，不能含空字符）'
  if (r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32)) return '请将种子设为 0 到 4294967295 之间的整数'
  const { duration } = r
  if (!duration || !Number.isFinite(duration) || duration <= 0 || duration > 60) return tooLong
  if (
    !Array.isArray(spec.anchors) ||
    spec.anchors.length > 32 ||
    spec.anchors.some(
      (a) =>
        !a ||
        typeof a.positive !== 'boolean' ||
        !Number.isFinite(a.start) ||
        !Number.isFinite(a.end) ||
        a.start < 0 ||
        a.start >= a.end ||
        a.end > duration,
    )
  )
    return '请在片段内标记最多 32 段声音，每段结束时间应晚于开始时间'
  // The native conditioner rounds both endpoints up to a 40 ms codec frame. Never silently ignore an empty hint.
  if (spec.anchors.some((a) => frame(a.start) === frame(a.end))) return '声音标记未覆盖采样帧，请将该段延长到至少 0.04 秒'
  const { visual } = spec
  const { media } = r
  if (
    !['none', 'image', 'video'].includes(visual) ||
    media?.length !== (visual === 'none' ? 1 : 2) ||
    media.some((path) => !path?.trim() || path.includes('\0') || (!planning && !isAbsolute(path)))
  )
    return '请选择一段本机音频或有声视频；画面引导还需要一份对应的黑白蒙版'
  if (planning) return
  if (visual === 'none') {
    if (!clip.test(media[0]!) && !/\.(?:wav|mp3)$/i.test(media[0]!)) return '请选择 WAV、MP3 或有声 MP4、WebM 视频'
  } else if (!clip.test(media[0]!) || !(visual === 'image' ? /\.(?:png|jpe?g|webp)$/i : clip).test(media[1]!)) {
    return '画面引导需要原视频和对应的首帧蒙版图片或逐帧蒙版视频'
  }
}

export type SamRun = AudioRun<'sam-audio'>
export type SamCheck = Omit<SamRun, 'job'>

/** Only small, local status documents are read. Neither subprocess output nor parser diagnostics can escape. */
export async function probe<T>(e: SamCheck, command: string, args: string[], reason: string, signal?: CancelSignal): Promise<T> {
  if (signal?.aborted) throw signal.reason
  const audio = command === e.command
  const lines: string[] = []
  const { code } = await e.ctx.process
    .run({
      name: audio ? 'audio.cpp' : 'ffprobe',
      command,
      args,
      ...(audio && { cwd: dirname(e.command) }),
      ...(signal && { signal }),
      timeoutMs: 20_000,
      log: { skip: true },
      onLine(stream, line) {
        if (stream === 'stdout') lines.push(line)
      },
    })
    .catch(() => ({ code: null }))
  if (signal?.aborted) throw signal.reason
  if (code === 0) {
    try {
      return JSON.parse(lines.join('\n')) as T
    } catch {
      // An old executable may have ignored --json.
    }
  }
  throw failure(audio ? 'missing_runtime' : 'invalid_input', reason)
}

export async function samDevice(e: SamCheck, signal?: CancelSignal) {
  const loaders = await probe<{ loaders?: { sam_audio?: { tasks?: { s2s?: string[] } } } }>(
    e,
    e.command,
    ['--list-loaders', '--json'],
    samUpgrade,
    signal,
  )
  if (!loaders.loaders?.sam_audio?.tasks?.s2s?.includes('offline')) throw failure('missing_runtime', samUpgrade)
  const missing = `audio.cpp 无法使用 ${e.device} 设备，请检查驱动或在「引擎与平台」重新选择可用的版本`
  const result = await probe<{ devices?: { backend: string; index: number; memory?: { total_bytes: number; free_bytes: number } }[] }>(
    e,
    e.command,
    ['--list-devices', '--json'],
    missing,
    signal,
  )
  const device = result.devices?.find((d) => d.backend === e.device && d.index === 0)
  if (!device) throw failure('missing_runtime', missing)
  return device
}

// Only the primary has a library-verified mtime. Keep one verified copy per supported digest across preflight and execution.
const verifiedCopies = new Map<string, string>()
const changed = () => failure('model', `模型文件已变动或未通过校验，请重新扫描模型文件夹。${samSetup}`)

export async function verifiedSamFile(library: Pick<ModelLibrary, 'list' | 'dir'>, file: string, weight: Weight, signal?: CancelSignal) {
  const current = () => {
    const imported = samImport(library.list(), library.dir, weight)
    if (imported?.file !== file) throw changed()
    return imported
  }
  if (signal?.aborted) throw signal.reason
  const { path, version } = current()
  if (version && verifiedCopies.get(weight.sha256) !== version) {
    const hash = createHash('sha256')
    try {
      for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
        if (signal?.aborted) throw signal.reason
        hash.update(chunk)
      }
    } catch {
      if (signal?.aborted) throw signal.reason
      throw changed()
    }
    if (hash.digest('hex') !== weight.sha256 || current().version !== version) throw changed()
    verifiedCopies.set(weight.sha256, version)
  }
  return path
}

export async function checkSamRuntime(e: SamCheck, signal?: CancelSignal) {
  const spec = samModel(e.request.model)!
  const path = await verifiedSamFile(e.ctx.models, e.model, spec, signal)
  const device = await samDevice(e, signal)
  // The published 15 s benchmarks are not hard minima for shorter clips. At least leave room for the weights.
  const bytes = device.memory?.free_bytes ?? device.memory?.total_bytes
  if (bytes !== undefined && bytes < spec.size)
    throw failure('out_of_memory', '可用内存或显存连模型权重也放不下，请关闭其他程序、改用 Small Q8_0 或切换到内存充足的 CPU 版')
  return path
}
