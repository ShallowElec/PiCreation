/**
 * What an imported project lacks on this machine, shown above the ✦ on the first page of that project: one line for
 * each model its pictures still name that this machine does not have, and each plugin not installed. A model only remote
 * machines hold runs on one of them; one nothing offers has one way forward, the person's default model in its place,
 * for every picture that names it at once and undone in one step (ModelLine), as the 缺 N 项 menu of a card offers
 * them; for a LoRA or VAE, it is where the project says the file
 * came from (SourceWay). It stays until closed while a line offers a way forward, and with none left it closes by itself
 * once it has been read. It folds away while it would cover the card selected or the Agent's receipt, and folded it is not
 * being read, so its time to close starts again once it unfolds.
 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { ImportReport, NeededModel } from '@picreation/kernel/shared/api'
import { readImage, type Provenance, type Recipe } from '@picreation/kernel/shared/image'
import { NEED_KIND } from '@picreation/kernel/shared/readiness'
import { onHosts } from '@picreation/kernel/shared/sites'
import * as act from '../actions'
import { useLacking } from '../canvas/CardControls'
import { ModelWays, SwapModel } from '../canvas/RecipeBar'
import type { View } from '../canvas/view'
import * as icon from '../icons'
import { placeAt } from '../places/places'
import { useSiteRules } from '../registry'
import { useStore, type Store } from '../store'
import { Chip, Status } from '../ui/labels'
import { overlapsAny } from './overlap'

/** How long a notice with no way forward left stays while the pointer is off it: time enough to read its few lines. */
export const READ_MS = 12_000

/**
 * What the notice must not hide where it opens, beside the ✦: the card selected or being drafted, which is what the
 * person works on, and the Agent's receipt, which is read as its turn ends.
 */
const UNDER_NOTICE = '.node.selected, .draft-card, .flyout.receipt'

export function ImportNotice({ store, view, report, close }: { store: Store; view: View; report: ImportReport; close(): void }) {
  const doc = useStore(store, (s) => s.doc)
  const pictures = Object.values(doc.nodes).flatMap((n) => {
    const p = readImage(n)
    return p?.recipe ? [{ id: n.id, recipe: p.recipe, made: p.results[p.current]?.made?.provenance }] : []
  })
  const recipes = pictures.map((p) => p.recipe)
  const asModel = new Set(recipes.map((r) => r.model))
  // A model no picture names any more, as once it was swapped, has no line; undoing the swap brings it back.
  const named = new Set([...asModel, ...recipes.flatMap((r) => [r.vae, ...r.loras.map((l) => l.id)])])
  const models = report.models.filter((m) => !m.present && named.has(m.ref))
  const plugins = report.plugins.filter((p) => !p.installed)
  const lacking = models.length + plugins.length
  // Each model's line offers a way forward; a plugin's offers none.
  const offers = models.length > 0
  const [hovered, setHovered] = useState(false)
  const notice = useRef<HTMLDivElement>(null)
  // The line whose way forward was the last one goes from under the pointer as it is taken, so no pointer event says the
  // pointer left: as the last offer goes, the page is asked whether the pointer is still on the notice.
  const offered = useRef(offers)
  useEffect(() => {
    if (offered.current && !offers) setHovered(notice.current?.matches(':hover') ?? false)
    offered.current = offers
  }, [offers])
  const folded = useYielding(notice, view)
  useEffect(() => {
    if (offers || hovered || folded) return
    const later = setTimeout(close, READ_MS)
    return () => clearTimeout(later)
  }, [offers, hovered, folded, close])
  return (
    <div
      ref={notice}
      className={`flyout import-notice${folded ? ' folded' : ''}`}
      role="status"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <h3>
        已导入「{report.name}」
        <icon.IconButton label="关闭" small onClick={close}>
          <icon.Close size={14} />
        </icon.IconButton>
      </h3>
      <p className="import-sum">
        <span className="quiet">{report.pictures} 张图</span>
        {lacking > 0 ? <Status tone="warn">缺 {lacking} 项</Status> : <Status tone="ok">所需的模型和插件本机都有</Status>}
      </p>
      {lacking > 0 && (
        <ul className="import-needs">
          {models.map((m) => (
            <li key={m.ref}>
              <span className="import-need-name" data-tip={m.name} aria-description={m.name}>
                {m.name}
              </span>
              <Chip>{m.kind === 'lora' || m.kind === 'vae' ? NEED_KIND[m.kind] : NEED_KIND.model}</Chip>
              {asModel.has(m.ref) ? (
                <ModelLine store={store} pictures={pictures.filter((p) => p.recipe.model === m.ref)} />
              ) : (
                <SourceWay store={store} model={m} />
              )}
            </li>
          ))}
          {plugins.map((p) => (
            <li key={p.id}>
              <span className="import-need-name ui-mono" data-tip={p.id} aria-description={p.id}>
                {p.id}
              </span>
              <Chip>{NEED_KIND.plugin}</Chip>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * The ways forward for the model `pictures` name, as their cards' 缺 N 项 menus offer them (ModelWays): a remote
 * machine that holds it, taken into every one of them, or the default model in its place.
 */
function ModelLine({ store, pictures }: { store: Store; pictures: { id: string; recipe: Recipe; made: Provenance | undefined }[] }) {
  const { lacking, fills } = useLacking(store, pictures)
  const need = lacking.flatMap((l) => l.needs).find((n) => n.kind === 'model')
  const ids = pictures.map((p) => p.id)
  if (!need) return <SwapModel store={store} ids={ids} />
  return <ModelWays store={store} need={need} pictures={ids} onUse={() => void act.setRecipes(store, fills)} />
}

/**
 * Whether the notice covers what it must not hide, so it folds: measured once a frame at most, after anything on the page
 * changes class or comes or goes (a card selected, a receipt shown), the camera moves the cards, or the window resizes.
 */
function useYielding(notice: RefObject<HTMLElement | null>, view: View): boolean {
  const [folded, setFolded] = useState(false)
  useEffect(() => {
    let frame = 0
    const measure = () => {
      frame = 0
      const el = notice.current
      if (el) setFolded(overlapsAny(el, UNDER_NOTICE))
    }
    const later = () => {
      if (frame === 0) frame = requestAnimationFrame(measure)
    }
    later()
    const changes = new MutationObserver(later)
    changes.observe(document.body, { subtree: true, childList: true, attributeFilter: ['class'] })
    const moves = view.subscribe(later)
    window.addEventListener('resize', later)
    return () => {
      cancelAnimationFrame(frame)
      changes.disconnect()
      moves()
      window.removeEventListener('resize', later)
    }
  }, [notice, view])
  return folded
}

/** The host of an address, which is all a tip needs; the address is the bundle's word, so it may be no URL. */
const hostOf = (url: string) => url.replace(/^[a-z]+:\/\//i, '').split('/')[0] || url

/**
 * 下载 from the first place the project says the model came from: a known site's model page opens in the 模型库's 发现
 * tab, which lists its files to download; any other https address opens in the browser. With no such address, the 模型库
 * searched for it by name. Only an https address leaves the app: a javascript: one would run in this page.
 */
function SourceWay({ store, model }: { store: Store; model: NeededModel }) {
  const { rules } = useSiteRules(store)
  const source = model.sources[0]
  if (source !== undefined && rules?.some((r) => onHosts(source, r.hosts)))
    return (
      <button className="link" data-tip={hostOf(source)} onClick={() => store.set({ place: { ...placeAt('sites'), page: source } })}>
        下载
      </button>
    )
  if (source !== undefined && /^https:\/\//i.test(source))
    return (
      <a className="link" href={source} target="_blank" rel="noreferrer" data-tip={hostOf(source)}>
        下载
      </a>
    )
  return (
    <button className="link" onClick={() => store.set({ place: { ...placeAt('models'), search: model.name } })}>
      在模型库中查看
    </button>
  )
}
