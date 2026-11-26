/**
 * Agent tools for model sites: what a site offers for a page or a model file's hash, and downloading files of such an
 * offer into the library. They are workflow steps over the sites routes' own lookups and `downloadModel`, so an agent
 * downloads only what the kernel offered, by id, as the person does in a site window.
 */
import { z } from 'zod'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { KernelError } from '../shared/rpc'
import type { ModelDownloadResult, SiteStep } from '../shared/sites'
import type { CallerContext, ToolDef } from '../tools/registry'
import type { KitOffer } from './kit'

export interface SiteToolParts {
  /** What the page `url` offers, the kernel reading the site itself. */
  offerAt(url: string): Promise<SiteStep>
  /** The page of the model whose file has `sha256` on a site that identifies files; null when none knows it. */
  pageOf(sha256: string): Promise<string | null>
  /** The offer `id` the kernel made and still keeps. */
  offer(id: string): KitOffer | undefined
  /** `downloadModel` of files of the kept offer `offer`, by id, or of one of its groups. */
  download(request: { offer: string; files?: string[]; group?: string }): Promise<ModelDownloadResult>
  ask(request: AskRequest, signal?: AbortSignal): Promise<AskAnswer>
}

/** Sizes as the site window's file menu shows them. */
const bytes = (n: number) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`)

/** Why a download did not start, by how its question ended, for the model. */
const UNANSWERED: Record<Exclude<AskAnswer['action'], 'accept'>, string> = {
  decline: 'The person declined. Do not try again unless they ask for it.',
  cancel: 'The question was cancelled.',
  timeout: 'Nobody answered in time.',
  unavailable: 'No page is open to ask the person.',
}

const findInput = z
  .object({
    url: z.url().optional().describe('The address of a model page on a model site.'),
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/)
      .optional()
      .describe('The SHA-256 of a model file, to find the page of the model it belongs to.'),
  })
  .refine((a) => (a.url === undefined) !== (a.sha256 === undefined), 'Give either url or sha256, not both.')

const downloadInput = z
  .object({
    offer: z.string().min(1).describe('The offer id find_model_on_site returned.'),
    files: z.array(z.string().min(1)).min(1).optional().describe('Ids of files of the offer to download.'),
    group: z.string().min(1).optional().describe('The id of a group of the offer, such as a whole model folder.'),
  })
  .refine((a) => (a.files === undefined) !== (a.group === undefined), 'Give either files or group, not both.')

export function siteTools(parts: SiteToolParts): ToolDef[] {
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
      input: findInput,
      source: 'builtin',
      async run({ url, sha256 }) {
        const page = url ?? (sha256 === undefined ? null : await parts.pageOf(sha256.toLowerCase()))
        if (page === null) return { text: 'No model site PiCreation has turned on knows a model file with this hash.' }
        const step = await parts.offerAt(page)
        if ('capture' in step)
          return {
            text:
              'This site describes no files PiCreation can read. The person downloads with the button on the site, ' +
              'in the site window, and PiCreation takes that download over.',
          }
        if (!('offer' in step)) return { text: 'No model site PiCreation has turned on offers a model at this page.' }
        const { id, card, architecture, version, files, groups } = step.offer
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
        'Give either file ids or one group id. Returns the ids of the queued downloads and, for files the library has ' +
        'already, the library model ids.',
      effect: 'run',
      input: downloadInput,
      source: 'builtin',
      async run({ offer: offerId, files: fileIds, group: groupId }, caller: CallerContext) {
        const offer = parts.offer(offerId)
        if (!offer) throw new KernelError('not-found', 'This offer has expired. Call find_model_on_site again.')
        const group = groupId === undefined ? undefined : offer.groups.find((g) => g.id === groupId)
        if (groupId !== undefined && !group) throw new KernelError('invalid', `The offer has no group ${groupId}.`)
        const chosen =
          group?.files ??
          (fileIds ?? []).map((fileId) => {
            const file = offer.files.find((f) => f.id === fileId)
            if (!file) throw new KernelError('invalid', `The offer has no file ${fileId}.`)
            return file
          })
        const sizes = chosen.map((f) => f.size)
        const total = sizes.every((s) => s !== undefined) ? sizes.reduce((a, b) => a + b, 0) : undefined
        const external = caller.actor.startsWith('external:')
        const label = external ? '外部 Agent' : 'Agent'
        // A download fills the disk and may take hours, so the person agrees to each one an agent starts.
        const answer = await parts.ask(
          {
            title: `下载 ${offer.card.name}${total === undefined ? '' : `（${bytes(total)}）`}到模型库？`,
            details: chosen.map((f) => ({ type: 'text' as const, text: f.name })),
            accept: '下载',
            decline: '不下载',
            origin: { kind: external ? 'external' : 'agent', label },
            ...(caller.client === undefined ? {} : { client: caller.client }),
          },
          caller.signal,
        )
        if (answer.action !== 'accept') return { text: `Nothing was downloaded. ${UNANSWERED[answer.action]}`, isError: true }
        const result = await parts.download(group ? { offer: offer.id, group: group.id } : { offer: offer.id, files: fileIds ?? [] })
        return { text: JSON.stringify(result) }
      },
    },
  ]
  return tools
}
