import type { Backend, LibraryItem, ModelOffer } from '@picreation/plugin-api'
import { z } from 'zod'

/** Keep plugin text from breaking or reordering the host's confirmation card. */
export const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u)

const licence = z.strictObject({
  name: oneLine(200),
  commercial: z.boolean(),
  terms: oneLine(800).optional(),
  url: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .regex(/^https:\/\/(?![^/]*@)[^\s\\]+$/u)
    .optional(),
})
const setup = z.strictObject({ python: z.string().regex(/^[a-z0-9-]+$/) })
export const permission = z.strictObject({ id: z.string().min(1), name: oneLine(300), licence, setup: setup.optional() })
export type Permission = z.infer<typeof permission>

type Terms = Pick<LibraryItem, 'id' | 'name' | 'licence' | 'setup'>

/** Only these fields of a catalog or library report become a request for permission. */
export function validTerms(item: Terms): boolean {
  if (!item || typeof item !== 'object') return false
  if (item.licence === undefined && item.setup === undefined) return true
  return permission.safeParse(fields(item)).success
}

const fields = ({ id, name, licence, setup }: Terms) => ({ id, name, licence, setup })

function termsOf(item: Terms): Permission | undefined {
  if (item.licence === undefined && item.setup === undefined) return
  const checked = permission.safeParse(fields(item))
  if (!checked.success) throw new Error('模型许可或安装信息无效，请更新插件')
  return checked.data
}

/** Read the live declaration, not a cached report (library progress is throttled) or anything from the recipe. */
export function termsFor(backend: Backend, id: string, download: boolean): Permission | undefined {
  const item = backend.library?.state().items.find((i) => i.id === id)
  if (download && !item) throw new Error('这个引擎没有这一项可下载')
  const model = backend.catalog().models.find((m) => m.id === id)
  const offered = item && termsOf(item)
  const chosen = model && termsOf(model)
  if (offered && chosen && JSON.stringify(offered.licence) !== JSON.stringify(chosen.licence))
    throw new Error('模型与下载项的许可不一致，请更新插件')
  const selected = download ? (offered ?? chosen) : (chosen ?? offered)
  if (!selected) return
  if (download && offered?.setup) return offered
  const { name, licence } = selected
  if (!licence.commercial || licence.terms) return { id, name, licence }
}

/** A plugin may wrap its model offers in a larger library. Its delegated download must be the one just confirmed. */
export function checkOffer(offer: ModelOffer, confirmed: Permission | undefined): void {
  const required = termsOf(offer)
  if (required?.setup || (required && (!required.licence.commercial || required.licence.terms)) || confirmed?.setup) {
    if (JSON.stringify(required) !== JSON.stringify(confirmed)) throw new Error('请通过模型库确认当前许可后再安装')
  }
}
