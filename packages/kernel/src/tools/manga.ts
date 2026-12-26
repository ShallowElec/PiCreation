/** Only a selected breakdown can supply pages, boxes and dialogue. Crop the frozen originals, never the annotated previews. */
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { z } from 'zod'
import { callUnderWay } from '../activity'
import { jailedTo } from '../jail'
import { loadSharp } from '../loadSharp'
import { labelledPicture } from '../shared/aiLabel'
import { filmId } from '../shared/film'
import { mangaFrames, panelPixels } from '../shared/mangaShots'
import { assetType } from '../shared/mediaId'
import { KernelError } from '../shared/rpc'
import { studioProblem, type StudioMedia } from '../shared/studio'
import { filmAt, filmFields, writeFilm, type FilmAt, type FilmToolsOptions } from './filmContext'
import type { ToolContext, ToolRegistry } from './registry'
import { resultFields, studioResult } from './studioMedia'

export const mangaInput = z.strictObject({ ...resultFields, episode: filmFields.episode })
type Input = z.infer<typeof mangaInput>
type Panel = ReturnType<typeof mangaFrames>[number]
type Frame = Omit<Panel, 'box'> & Pick<StudioMedia, 'asset' | 'width' | 'height'>

function breakdown(ctx: ToolContext, input: Input) {
  const { file, index } = studioResult(ctx, input)
  const pages = file.studioData?.pages
  const studio = file.made?.recipe.creation?.studio
  if (
    !pages ||
    studio?.spec.kind !== 'manga' ||
    pages.length !== studio.media.length - studio.spec.names.length ||
    studioProblem(studio, { kind: 'manga' }, 'image')
  )
    throw new KernelError('invalid', '请选择漫画拆解结果，用 inspect_item 检查原页和分格。')
  return { index, preview: file.asset, pages, media: studio.media }
}

/** Decode each upright page once. Keeping only this page's pixels bounds memory even for a long board. */
async function cropPage({ session }: ToolContext, original: StudioMedia, panels: Panel[], check: () => void, frames: Frame[]) {
  const { asset, width, height } = original
  const { project } = session
  const found = project.assetPath(asset)
  if (!found) throw new KernelError('not-found', '请恢复项目中的漫画原图。')
  const path = await jailedTo(project.dir, found)
  const file = await stat(path).catch(() => {
    throw new KernelError('not-found', '无法读取漫画原图，请检查项目素材。')
  })
  if (basename(path) !== asset || !file.isFile() || file.size > 64 * 1024 * 1024)
    throw new KernelError('invalid', '请选择项目内不超过 64 MB 的漫画原图。')
  const sharp = await loadSharp()
  const image = sharp(path, { limitInputPixels: 4096 ** 2 })
  const meta = await image.metadata().catch(() => {
    throw new KernelError('invalid', '漫画原图过大或已损坏。')
  })
  if (
    assetType(asset) !== `image/${meta.format}` ||
    (meta.pages ?? 1) !== 1 ||
    meta.autoOrient.width !== width ||
    meta.autoOrient.height !== height
  )
    throw new KernelError('invalid', '原图与漫画拆解时的画面尺寸或格式不符。')
  const raw = { width, height, channels: 4 as const }
  let pixels: Buffer | undefined
  let label: string | undefined
  for (const { page, shot, box } of panels) {
    check()
    const area = panelPixels(box, original)
    if (area.width === width && area.height === height) {
      frames.push({ page, shot, asset, width, height })
      continue
    }
    if (!pixels) {
      pixels = await image
        .autoOrient()
        .toColourspace('srgb')
        .ensureAlpha()
        .raw()
        .toBuffer()
        .catch(() => {
          throw new KernelError('invalid', '无法解码漫画原图，请检查项目素材。')
        })
      label = await session.labelOf([asset])
    }
    const png = await sharp(pixels, { raw }).extract(area).png().toBuffer()
    const bytes = label ? await labelledPicture(png, label) : png
    check()
    const cropped = await project.putAsset(bytes).catch(() => {
      throw new KernelError('unavailable', '无法保存漫画裁片，请检查项目空间。分镜未修改。')
    })
    frames.push({ page, shot, asset: cropped, width: area.width, height: area.height })
  }
}

export function registerManga(registry: ToolRegistry, options: FilmToolsOptions) {
  const selected = new WeakMap<Input, FilmAt>()
  registry.register<Input>({
    name: 'import_manga',
    title: '漫画追加到分镜',
    description:
      'Append one storyboard shot and original image card per panel from a manga result, in reading order, including dialogue and unassigned text. Use inspect_item and read_film first. Omit result for current. One undo; existing shots stay in place.',
    source: 'builtin',
    effect: 'edit',
    does: ['shot.importManga'],
    input: mangaInput,
    targets(input, ctx) {
      const at = filmAt(ctx, options, input)
      selected.set(input, at)
      return [filmId('story', at.episode.id), input.card]
    },
    acts(input, ctx) {
      const { pages } = breakdown(ctx, input)
      return [
        {
          does: 'shot.importManga',
          readsResults: true,
          known: [{ facts: [`按阅读顺序追加 ${pages.length} 页漫画的分镜、对白和原图裁片，保留已有镜头`] }],
        },
      ]
    },
    async run(input, ctx) {
      const at = selected.get(input)!
      const { card: source } = input
      const episode = at.episode.id
      const story = filmId('story', episode)
      const check = () => {
        if (ctx.signal.aborted || ctx.session.closed || !ctx.stands())
          throw new KernelError('refused', '已停止或审核模式已更改，分镜未修改。')
        const { nodes } = ctx.session.bus.document
        if (!at.stillOpen() || at.doc.nodes[source] !== nodes[source] || at.doc.nodes[story] !== nodes[story])
          throw new KernelError('conflict', '漫画或分镜已更改，请重新读取。')
      }
      check()
      const { index, preview, pages, media } = breakdown(ctx, input)
      if (pages.some((page) => page.dialogue.length)) await ctx.outside('漫画中的识别文字')
      const frames: Frame[] = []
      const record = callUnderWay.getStore()
      for (const [page, panels] of Map.groupBy(mangaFrames(pages, options.newId), (frame) => frame.page)) {
        check()
        if (record) ctx.session.activity?.amend(record.id, { title: `漫画追加到分镜（第 ${page + 1}/${pages.length} 页）` })
        await cropPage(ctx, media[page]!, panels, check, frames)
      }
      check()
      const { ids } = (await writeFilm(ctx, at, 'shot.importManga', { episode, source, result: index, preview, frames })) as {
        ids: string[]
      }
      const rows = ids.length > 128 ? [] : ids.map((id, i) => `${ctx.handles.of('h', frames[i]!.shot.id)}: ${ctx.handles.of('p', id)}`)
      return { text: [`Appended ${ids.length} shots and picture cards. Use read_film for the resulting storyboard.`, ...rows].join('\n') }
    },
  })
}
