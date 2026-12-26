import { z } from 'zod'
import { projectMesh } from '../project'
import type { Download } from '../routes/delivery'
import type { Session } from '../session'
import { cleanName } from '../shared/delivery'
import { readImage } from '../shared/image'
import { assetType } from '../shared/mediaId'
import { inWords } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { studioFile } from '../shared/studioFiles'
import { asked } from './asked'
import type { EditToolsOptions } from './edit'
import { handle } from './handles'
import { sendView } from './pageActions'
import type { ToolContext, ToolDef } from './registry'
import { requireFile, resultFields, studioResult } from './studioMedia'

/** Neither a tool call nor an external agent token saves the file. The signed-in page makes that choice. */
export function offerDownload(ctx: ToolContext, { views, prepared }: EditToolsOptions, file: Download, type: string, title: string) {
  ctx.signal.throwIfAborted()
  const url = prepared.add(file)
  if (ctx.actor.startsWith('external:'))
    return {
      text: `Prepared ${type} for 10 minutes. Give this relative link to the person to open on the signed-in project (not with an agent token): ${url}`,
    }
  sendView(ctx, views, title, { kind: 'layerDownload', id: url.split('/').at(-2)! }, true)
  return { text: 'Sent a download button to the person’s page. It expires after 10 minutes. The file has not been saved yet.' }
}

const input = z.strictObject({
  item: asked('创作卡片', handle('p')),
  result: resultFields.result.describe('1-based, defaults to current.'),
  format: asked('格式', z.enum(['glb', 'svg', 'cube', 'srt', 'json'])),
})

type Source = ReturnType<typeof studioFile> | { mesh: string; card: string; index: number }

function download(session: Session, name: string, source: Source): Download {
  const here = new WeakRef(session)
  const available = () => {
    const open = here.deref()
    if (!open || open.closed) return false
    if (!('mesh' in source)) return true
    return (
      readImage(open.bus.document.nodes[source.card])?.results[source.index]?.mesh === source.mesh &&
      open.project.peekAsset(source.mesh) !== null
    )
  }
  const extension = 'mesh' in source ? 'glb' : source.extension
  return {
    name: `${cleanName(name).slice(0, 112).toWellFormed()}.${extension}`,
    type: 'mesh' in source ? assetType(source.mesh) : source.mime,
    available,
    async send(write) {
      if (!available()) throw new KernelError('conflict', '项目已关闭或结果已更改，请重新准备下载')
      if (!('mesh' in source)) return write(Buffer.from(source.text))
      const file = here.deref()?.project.assetPath(source.mesh)
      if (!file) throw new KernelError('not-found', '模型文件缺失，请恢复后重试')
      const { bytes } = await projectMesh(file, source.mesh)
      if (!available()) throw new KernelError('conflict', '项目已关闭或结果已更改，请重新准备下载')
      await write(bytes)
    },
  }
}

export function exportStudio(options: EditToolsOptions): ToolDef<z.infer<typeof input>> {
  return {
    name: 'export_studio',
    title: '准备创作结果下载',
    description:
      'Prepare an attached 3D model or assembled scene as GLB, vector paths as SVG, an unblended look as CUBE, aligned subtitles as SRT, or structured result data as JSON. Use inspect_item first. No paths or file contents. The person chooses whether to save.',
    source: 'builtin',
    effect: 'read',
    does: [],
    input,
    targets: ({ item }) => [item],
    async run({ item, result, format }, ctx) {
      const { file, name, index } = studioResult(ctx, { card: item, result })
      if (format === 'glb') {
        if (!file.mesh) throw new KernelError('invalid', '请用 inspect_item 选择带有 GLB 模型的结果。')
        requireFile(ctx, file.mesh)
        const source = { mesh: file.mesh, card: item, index }
        return offerDownload(ctx, options, download(ctx.session, name, source), 'GLB', '下载三维模型（GLB）')
      }
      if (!file.studioData) throw new KernelError('invalid', '请用 inspect_item 选择带有创作数据的结果。')
      let output: ReturnType<typeof studioFile>
      try {
        output = studioFile(file.studioData, format)
      } catch (error) {
        const reason = error instanceof Error ? inWords(error) : undefined
        if (!reason) throw error
        throw new KernelError('invalid', `${reason}。请用 inspect_item 核对结果和导出格式。`, { cause: error })
      }
      const type = format.toUpperCase()
      return offerDownload(ctx, options, download(ctx.session, name, output), type, `下载创作结果（${type}）`)
    },
  }
}
