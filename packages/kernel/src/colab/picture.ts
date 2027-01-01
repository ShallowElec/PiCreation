/** Only the single visible source, stripped of EXIF, recipe and any other metadata, leaves the project. */
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { Job } from '../backend'
import { loadSharp } from '../loadSharp'
import type { Session } from '../session'
import { aiLabel, APP, labelledPicture } from '../shared/aiLabel'
import type { ColabGpu, ColabPreview } from '../shared/calls/colab'
import { promptOf, readImage, runRecipe, shownAsset, type Result } from '../shared/image'
import { isPictureAsset } from '../shared/mediaId'
import { KernelError } from '../shared/rpc'
import { sentRecipe } from '../shared/promptLanguage'
import { cardSettings } from '../shared/shotPlaces'
import { colabSd15Recipe as sd } from './recipe'

export function colabPicture(session: Session, node: string, asset: string, seed?: number): ColabPreview {
  const doc = session.bus.document
  const recipe = readImage(doc.nodes[node])?.recipe
  if (recipe?.output !== 'image') throw new KernelError('invalid', '请选择要生成的图片卡片')
  const prompt = sentRecipe(runRecipe(doc, node, recipe)).prompt.trim()
  if (!prompt || prompt.length > 2000) throw new KernelError('invalid', '请输入 1 至 2000 字的提示词')
  sourceOf(session, asset)
  return { id: randomUUID(), node, asset, prompt, seed: recipe.seed ?? seed ?? randomInt(2 ** 32) }
}

function sourceOf(session: Session, asset: string): string {
  const doc = session.bus.document
  const source = isPictureAsset(asset) && Object.keys(doc.nodes).find((id) => shownAsset(doc, id) === asset)
  if (!source) throw new KernelError('invalid', '底图不可用，请重新选择')
  return source
}

export function confirmedJob(session: Session, review: ColabPreview): Job {
  const { node, asset, seed, prompt } = review
  const current = colabPicture(session, node, asset, seed)
  if (current.seed !== seed || current.prompt !== prompt) throw new KernelError('conflict', '生成参数已更改，请重新确认')
  const { text, follows } = promptOf(session.bus.document, node)
  // Their words are in the prompt; no picture but the base one is sent.
  const cast = cardSettings(session.bus.document.nodes, session.bus.document.nodes[node]?.params).map(
    ({ entityId, revisionId, pictures }) => ({ entityId, revisionId, pictures: [...pictures] }),
  )
  return {
    node,
    ...(follows && { followed: text }),
    ...(cast.length && { cast }),
    recipe: {
      output: 'image',
      prompt,
      negative: '',
      model: sd.model,
      tier: '',
      loras: [],
      vae: '',
      sampler: 'dpmpp_2m',
      scheduler: 'normal',
      steps: sd.steps,
      cfg: sd.guidanceScale,
      shift: 0,
      seed,
      width: sd.width,
      height: sd.height,
      count: 1,
      duration: 5,
      fps: 24,
      strength: sd.strength,
      refs: [],
      control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
    },
    inputs: [{ role: 'init', node: sourceOf(session, asset), asset }],
  }
}

export async function colabInput(session: Session, asset: string): Promise<Uint8Array> {
  const path = session.project.assetPath(asset)
  if (!path) throw new KernelError('not-found', '找不到底图')
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 50 * 1024 * 1024) throw new KernelError('invalid', '请选择 50 MB 以内的图片')
    const bytes = await file.readFile()
    if (createHash('sha256').update(bytes).digest('hex') !== asset.split('.')[0]) throw new KernelError('invalid', '底图已更改，请重新导入')
    const sharp = await loadSharp()
    return await sharp(bytes)
      .rotate()
      .resize(sd.width, sd.height, { fit: 'contain', background: '#ffffff' })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .png()
      .toBuffer()
  } finally {
    await file.close()
  }
}

/** Decode before importing: the bytes returned by a notebook are untrusted. */
export async function colabResult(
  session: Session,
  job: Job,
  image: Uint8Array,
  version: string,
  started: number,
  gpu: ColabGpu = sd.accelerator,
): Promise<Result> {
  const invalid = () => new KernelError('invalid', 'Google Colab 返回的图片无效')
  // Of a picture cut short, sharp tells which of its bytes are wrong, which is nothing to show.
  const undecodable = () => {
    throw invalid()
  }
  if (image.byteLength > sd.outputLimit || !image.byteLength) throw invalid()
  const sharp = await loadSharp()
  const picture = sharp(image, { limitInputPixels: sd.width * sd.height, failOn: 'warning' })
  const meta = await picture.metadata().catch(undecodable)
  if (meta.format !== 'png' || meta.width !== sd.width || meta.height !== sd.height || (meta.pages ?? 1) !== 1 || meta.channels !== 3)
    throw invalid()
  const png = await picture.png().toBuffer().catch(undecodable)
  const label = aiLabel(APP, createHash('sha256').update(png).digest('hex').slice(0, 32))
  const asset = await session.project.putAsset(await labelledPicture(png, label))
  return {
    asset,
    width: sd.width,
    height: sd.height,
    made: {
      recipe: job.recipe,
      ...(job.followed === undefined ? {} : { followed: job.followed }),
      inputs: job.inputs,
      ...(job.cast && { cast: job.cast }),
      ...(job.recipe.seed === null ? {} : { seed: job.recipe.seed }),
      at: Date.now(),
      ms: Math.round(performance.now() - started),
      provenance: {
        app: version,
        backend: { id: 'colab', plugin: 'colab', version: sd.revision },
        engine: { name: `Google Colab · ${gpu}`, version: '0.8.1' },
        models: [{ kind: 'model', id: sd.model, name: 'Stable Diffusion 1.5' }],
      },
    },
  }
}
