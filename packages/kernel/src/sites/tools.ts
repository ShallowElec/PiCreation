/**
 * Agent tools for model sites: what a site offers for a page or a model file's hash, and downloading files of such an
 * offer into the library. They are workflow steps over the sites routes' own lookups and `downloadModel`, so an agent
 * downloads only what the kernel offered, by id, as the person does in a site window. Both reach the owner's library
 * and saved site tokens, as those calls do, so they are `admin` tools.
 */
import { z } from 'zod'
import { nameIn } from '../plain'
import { KernelError } from '../shared/rpc'
import type { ModelDownloadResult, SiteStep } from '../shared/sites'
import { sizeText } from '../shared/size'
import { formats } from '../tools/acts'
import { actions } from '../tools/actionIndex'
import { asked } from '../tools/asked'
import { longWork } from '../tools/longWork'
import type { ToolContext, ToolDef } from '../tools/registry'
import type { KitOffer } from './kit'

export interface SiteToolParts {
  /** What the page `url` offers, the kernel reading the site itself. */
  offerAt(url: string, ctx: ToolContext): Promise<SiteStep>
  /** The page of the model whose file has `sha256` on a site that identifies files; null when none knows it. */
  pageOf(sha256: string): Promise<string | null>
  /** The offer `id` the kernel made and still keeps. */
  offer(id: string): KitOffer | undefined
  /** Whether the library has the file whose hash is `sha256`. */
  has(sha256: string): boolean
  /** `downloadModel` of files of the kept offer `offer`, by id, or of one of its groups. */
  download(request: { offer: string; files?: string[]; group?: string }, ctx: ToolContext): Promise<ModelDownloadResult>
}

const findInput = z
  .object({
    url: asked('网址', z.url().optional().describe('The address of a model page on a model site.')),
    sha256: asked(
      '文件的 SHA-256',
      z
        .string()
        .regex(/^[0-9a-fA-F]{64}$/)
        .optional()
        .describe('The SHA-256 of a model file, to find the page of the model it belongs to.'),
    ),
  })
  .refine((a) => (a.url === undefined) !== (a.sha256 === undefined), 'Give either url or sha256, not both.')

const downloadInput = z
  .object({
    offer: asked('', z.string().min(1).describe('The offer id find_model_on_site returned.')),
    files: asked('', z.array(z.string().min(1)).min(1).optional().describe('Ids of files of the offer to download.')),
    group: asked('', z.string().min(1).optional().describe('The id of a group of the offer, such as a whole model folder.')),
  })
  .refine((a) => (a.files === undefined) !== (a.group === undefined), 'Give either files or group, not both.')

export function siteTools(parts: SiteToolParts): ToolDef[] {
  /** The names of the files a download is of, and what to tell of it; refused for what the offer does not have. */
  function chosen({ offer: offerId, files: fileIds, group: groupId }: z.infer<typeof downloadInput>) {
    const offer = parts.offer(offerId)
    if (!offer) throw new KernelError('not-found', 'This offer has expired. Call find_model_on_site again.')
    const group = groupId === undefined ? undefined : offer.groups.find((g) => g.id === groupId)
    if (groupId !== undefined && !group) throw new KernelError('invalid', `The offer has no group ${groupId}.`)
    const files =
      group?.files ??
      (fileIds ?? []).map((fileId) => {
        const file = offer.files.find((f) => f.id === fileId)
        if (!file) throw new KernelError('invalid', `The offer has no file ${fileId}.`)
        return file
      })
    const sizes = files.map((f) => f.size)
    const total = sizes.every((s) => s !== undefined) ? sizes.reduce((a, b) => a + b, 0) : undefined
    const names = files.map((f) => f.name)
    // A file the library has is not downloaded again: only its name and words change.
    const has = files.some((f) => f.sha256 !== undefined && parts.has(f.sha256))
    return {
      files: names,
      not: has ? [] : (['overwrite'] as const),
      facts: [`${nameIn(offer.card.name)}${total === undefined ? '' : `（${sizeText(total)}）`}`, ...names.map(nameIn)],
    }
  }
  const tools: [ToolDef<z.infer<typeof findInput>>, ToolDef<z.infer<typeof downloadInput>>] = [
    {
      name: 'find_model_on_site',
      title: '在模型网站上查找模型',
      description:
        'Finds what a model site offers for a model page, by its address, or for a model file, by its SHA-256: the offer id, ' +
        'the model name and architecture, its files (id, name, size in bytes, kind, and `have` with the library model id ' +
        'when the library has that file already) and groups of files that make one model. Pass the offer id and file or ' +
        'group ids to download_model.',
      effect: 'read',
      admin: true,
      input: findInput,
      source: 'builtin',
      does: ['siteOffer', 'lookupModel'],
      acts: ({ sha256 }) => [{ does: 'siteOffer' }, ...(sha256 === undefined ? [] : [{ does: 'lookupModel' }])],
      async run({ url, sha256 }, ctx) {
        const page = url ?? (sha256 === undefined ? null : await parts.pageOf(sha256.toLowerCase()))
        if (page === null) return { text: 'No model site PiCreation has turned on knows a model file with this hash.' }
        const step = await parts.offerAt(page, ctx)
        if ('capture' in step)
          return {
            text:
              'This site describes no files PiCreation can read. The person downloads with the button on the site, ' +
              'in the site window, and PiCreation takes that download over.',
          }
        if (!('offer' in step)) return { text: 'No model site PiCreation has turned on offers a model at this page.' }
        const { id, card, architecture, version, files, groups } = step.offer
        await ctx.outside(new URL(page).host)
        const found = {
          offer: id,
          name: card.name,
          ...(architecture ? { architecture } : {}),
          ...(version ? { version } : {}),
          files: files.map(({ id, name, size, kind, have }) => ({ id, name, size, kind, have })),
          groups: groups.map(({ id, name, size, files }) => ({ id, name, size, files: files.length })),
        }
        return { text: JSON.stringify(found) }
      },
    },
    {
      name: 'download_model',
      title: '下载模型到模型库',
      description:
        'Queues files of an offer from find_model_on_site for download into the model library, once the person agrees. ' +
        'Give either file ids or one group id. Returns a run handle at once. Call wait_for_run for the download and library ids.',
      effect: 'run',
      admin: true,
      input: downloadInput,
      source: 'builtin',
      does: ['downloadModel'],
      acts(request) {
        const { files, ...facts } = chosen(request)
        return [{ does: 'downloadModel', known: [formats(files), facts] }]
      },
      async run({ offer, files, group }, ctx) {
        const request = group === undefined ? { offer, files: files ?? [] } : { offer, group }
        const result = await longWork(actions().get('downloadModel')!, [request], ctx, () => parts.download(request, ctx))
        return { text: JSON.stringify(result) }
      },
    },
  ]
  return tools
}
