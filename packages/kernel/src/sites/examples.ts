/**
 * Making a site's example picture again. Its fields become a recipe on the one a new picture gets, as another tool's
 * settings do when a picture is imported (`embedded.ts`), and the models it was made with become the recipe's refs, so
 * those the library has go in place by hash (`applyRefs`). A model the library lacks is looked up on its site, by what
 * the example names it by there or by its hash, and the matching file of its offer is queued. It stays a ref, with
 * that file's hash, and the picture keeps the example's name for it until the file is downloaded and a backend offers
 * it, when the session puts it in place (`Session.fillRefs`).
 */
import type { NodeRecord } from '@picreation/core'
import type { ModelEntry, ModelRef } from '@picreation/plugin-api'
import { recipeFromFields } from '../embedded'
import { nameFromPrompt, nodeRect, offersFor, readImage, type ImageParams, type Offering, type Recipe } from '../shared/image'
import { autoV2 } from '../shared/models'
import { applyRefs } from '../shared/refs'
import { KernelError } from '../shared/rpc'
import type { ModelDownloadResult } from '../shared/sites'
import type { KitExample, KitOffer, KitResource } from './kit'

/** A new picture's width on the canvas, as the page gives one it adds. */
const SIZE = 260
/** The space, in world units, between the picture and the one it is placed beside. */
const GAP = 40

export interface ExampleParts {
  /** The offer kept under `id`. */
  offer(id: string): KitOffer | undefined
  /** The page of the model a resource of site `site` is, by its `ref`, else by its hash; null when none is found. */
  pageOf(site: string, resource: KitResource): Promise<string | null>
  /** The offer a model page makes, kept to download from; undefined when the page offers none. */
  offerAt(page: string): Promise<KitOffer | undefined>
  /** Queues file `file` of offer `offer`, with the site's session cookies `cookie` when given. */
  download(offer: string, file: string, cookie: string | undefined): Promise<ModelDownloadResult>
  models(): ModelEntry[]
  /** What the backends offer here. */
  backend(): Offering
  /** The recipe a new picture gets. */
  base(): Recipe
  nodes(): Record<string, NodeRecord>
  /** Adds the picture to the open project, as one step the user can undo, and gives its id. */
  create(position: { x: number; y: number }, params: ImageParams): string
}

/** The library's entry with the resource's file, by its SHA-256 or its AutoV2. */
export function inLibrary(resource: Pick<KitResource, 'sha256' | 'autov2'>, models: ModelEntry[]): ModelEntry | undefined {
  const { sha256, autov2 } = resource
  return models.find((m) => m.sha256 && (m.sha256 === sha256 || (autov2 !== undefined && autoV2(m.sha256) === autov2)))
}

const refOf = ({ kind, name, sha256, autov2, weight }: KitResource): ModelRef => ({
  kind,
  name,
  ...(sha256 ? { sha256 } : {}),
  ...(autov2 ? { autov2 } : {}),
  ...(weight !== undefined ? { strength: weight } : {}),
})

/** The example's recipe built on `base`, with each of `resources` that a choice here answers to put in place. */
export function exampleRecipe(example: KitExample, resources: KitResource[], base: Recipe, info: Offering, models: ModelEntry[]): Recipe {
  return applyRefs(recipeFromFields(example.fields, resources.map(refOf), base, offersFor(info, base.model)), info, models)
}

/**
 * The file of `offer` that is the resource: the one with its hash, else one of its kind, safetensors first, since a
 * site often offers the same weights pickled too.
 */
function fileFor(offer: KitOffer, resource: KitResource) {
  const ofKind = offer.files.filter((f) => f.kind === resource.kind)
  const same = (sha256: string | undefined) => sha256 !== undefined && (sha256 === resource.sha256 || autoV2(sha256) === resource.autov2)
  return ofKind.find((f) => same(f.sha256)) ?? ofKind.find((f) => f.path.endsWith('.safetensors')) ?? ofKind[0]
}

/** Right of the rightmost picture, level with it, so the new one covers none; the origin on an empty canvas. */
function placeFor(nodes: Record<string, NodeRecord>): { x: number; y: number } {
  const rects = Object.values(nodes).flatMap((n) => {
    const p = readImage(n)
    return p ? [nodeRect(n, p)] : []
  })
  const rightmost = rects.reduce<(typeof rects)[number] | undefined>((r, c) => (!r || c.x + c.w > r.x + r.w ? c : r), undefined)
  return rightmost ? { x: rightmost.x + rightmost.w + GAP, y: rightmost.y } : { x: 0, y: 0 }
}

/**
 * Adds a picture with example `index` of offer `offerId` as its recipe, queueing the models it was made with that the
 * library lacks. Every model is looked up before any is queued, so a site that fails a lookup leaves nothing queued.
 * `cookie`, the session cookies of the example's site, goes only with the models found on that site: a lookup by hash
 * may find one on another.
 */
export async function reproduceExample(
  parts: ExampleParts,
  offerId: string,
  index: number,
  cookie?: string,
): Promise<{ node: string; queued: string[] }> {
  const offer = parts.offer(offerId)
  const example = offer?.examples?.find((e) => e.index === index)
  if (!offer || !example) throw new KernelError('not-found', '这张示例图的信息已过期，请重新打开页面')
  const found = await Promise.all(
    example.resources.map(async (resource) => {
      if (inLibrary(resource, parts.models())) return { resource }
      const page = await parts.pageOf(offer.site, resource)
      const at = page === null ? undefined : await parts.offerAt(page)
      const file = at && fileFor(at, resource)
      if (!at || !file) return { resource }
      return {
        resource,
        download: { offer: at.id, file: file.id, sha256: file.sha256, cookie: at.site === offer.site ? cookie : undefined },
      }
    }),
  )
  const queued: string[] = []
  const resources: KitResource[] = []
  for (const { resource, download } of found) {
    if (download) queued.push(...(await parts.download(download.offer, download.file, download.cookie)).queued)
    // The ref keeps the queued file's hash, which says which model it is whatever the example called it.
    resources.push(download?.sha256 ? { ...resource, sha256: download.sha256 } : resource)
  }
  const recipe = exampleRecipe(example, resources, parts.base(), parts.backend(), parts.models())
  const params: ImageParams = { name: nameFromPrompt(recipe.prompt), recipe, results: [], current: 0, size: SIZE, steps: [], outputs: {} }
  return { node: parts.create(placeFor(parts.nodes()), params), queued }
}
