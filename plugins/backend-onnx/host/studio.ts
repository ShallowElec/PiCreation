/** A plan may stand in for its media, never for its weights. Generation accepts only the kernel's local snapshots. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { CancelSignal, GenerateRequest, StudioSpec } from '@picreation/plugin-api'
import type { Model } from './models.ts'

type Studio = Extract<StudioSpec, { kind: 'track' | 'portrait' }>
const range = (n: number, lo: number, hi: number) => Number.isFinite(n) && n >= lo && n <= hi
const unit = (n: number) => range(n, 0, 1)
const box = (b: number[]) => Array.isArray(b) && b.length === 4 && b.every(unit) && b[0]! < b[2]! && b[1]! < b[3]!

export async function studioInput(r: GenerateRequest, task: Model['task'], executing: boolean): Promise<Studio | undefined> {
  const spec = r.creation?.studio
  if (task !== 'track' && task !== 'portrait' && !spec) return
  if (!spec || spec.kind !== task || r.task || r.params || Object.keys(r.creation!).length !== 1)
    throw new Error('请重新选择与创作工具匹配的本机模型')
  if (r.init || r.mask || r.references?.length || r.firstFrame || r.lastFrame || r.control || (executing && r.planning))
    throw new Error('请仅使用创作工具中已确认的素材')
  const media = r.media ?? []
  if (spec.kind === 'track') {
    if (r.kind !== 'video' || media.length !== 1) throw new Error('视频追踪需要一个视频')
    const { points, effect, amount, color, caption } = spec
    if (
      !['blur', 'mask', 'spotlight', 'cutout', 'blurSubject', 'tintSubject', 'tintBackground', 'caption'].includes(effect) ||
      !unit(amount)
    )
      throw new Error('请检查追踪效果和强度')
    if (color !== undefined && !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('请重新选择追踪效果颜色')
    if (effect === 'caption') {
      if (typeof caption !== 'string' || !caption.trim() || caption.length > 80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(caption))
        throw new Error('请输入最多 80 个字符的单行跟随文字')
    } else if (caption !== undefined) throw new Error('仅「文字跟随」可使用文字内容')
    if (!Array.isArray(points) || points[0]?.frame !== 0 || points[0].positive !== true) throw new Error('请先在第一帧点选追踪目标')
    if (
      points.length > 64 ||
      points.some(
        (p) => !Number.isInteger(p.frame) || !range(p.frame, 0, 3599) || !unit(p.x) || !unit(p.y) || typeof p.positive !== 'boolean',
      )
    )
      throw new Error('追踪点位置、帧号或数量不正确')
  } else if (spec.kind === 'portrait') {
    if (media.length !== (spec.driverFace ? 2 : 1) || r.kind !== (spec.driverFace ? 'video' : 'image'))
      throw new Error('人像表演需要一张图片，使用驱动视频时请框选视频中的人脸')
    if (!box(spec.face) || (spec.driverFace && !box(spec.driverFace))) throw new Error('请重新框选人脸')
    if (
      ![spec.yaw, spec.pitch, spec.roll].every((v) => range(v, -30, 30)) ||
      ![spec.eyes, spec.smile, spec.mouth, spec.gazeX ?? 0, spec.gazeY ?? 0].every((v) => range(v, -1, 1)) ||
      !range(spec.motion, 0, 2)
    )
      throw new Error('请检查人像姿态和表情幅度')
  } else throw new Error('该模型不支持此创作工具')
  if (r.kind === 'video' && (!(r.fps && range(r.fps, 0, 60)) || !(r.duration && range(r.duration, 0, 60))))
    throw new Error('请选择帧率已知、60 秒内且不超过每秒 60 帧的视频')
  if (!r.planning) {
    for (const [i, path] of media.entries()) {
      const format = spec.kind === 'portrait' && !i ? /\.(png|jpe?g|webp)$/i : /\.(mp4|webm)$/i
      const info = isAbsolute(path) && format.test(path) && (await stat(path).catch(() => null))
      if (!info || !info.isFile() || !info.size) throw new Error(`无法读取素材 ${i + 1}，请重新导入`)
    }
  }
  return spec
}

/** Folders imported by name bypass the download queue. Verify them too, once per unchanged file. */
export async function verify(model: Model, folder: string, verified: Map<string, string>, signal?: CancelSignal): Promise<void> {
  for (const file of model.files) {
    if (signal?.aborted) throw signal.reason
    const path = join(folder, file.name)
    const info = await stat(path).catch(() => null)
    const problem = `「${model.name}」的 ${file.name} 缺失或校验失败，请在「模型库」中重新下载`
    if (!info?.isFile() || info.size !== file.size) throw new Error(problem)
    const version = `${file.sha256}:${info.ino}:${info.ctimeMs}:${info.mtimeMs}`
    if (verified.get(path) === version) continue
    const hash = createHash('sha256')
    try {
      for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
        if (signal?.aborted) throw signal.reason
        hash.update(chunk)
      }
    } catch {
      if (signal?.aborted) throw signal.reason
      throw new Error(problem)
    }
    if (hash.digest('hex') !== file.sha256) throw new Error(problem)
    verified.set(path, version)
  }
}
