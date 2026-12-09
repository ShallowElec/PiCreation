/**
 * What an imported project lacks on this machine, shown above the ✦ on the first page of that project until it is
 * closed: one line for each model its pictures still name that this machine does not have, and each plugin not
 * installed. A missing model's one way forward is the person's default model in its place, for every picture that
 * names it at once and undone in one step, so the pictures run on whatever was set up, a platform or this machine; with
 * nothing that can run, or for a LoRA or VAE, it is where the project says the model came from (SourceWay).
 */
import type { ImportReport, NeededModel } from '@picreation/kernel/shared/api'
import { fitChange, newPictureRecipe, readImage } from '@picreation/kernel/shared/image'
import { NEED_KIND } from '@picreation/kernel/shared/readiness'
import { onHosts } from '@picreation/kernel/shared/sites'
import * as act from '../actions'
import * as icon from '../icons'
import { placeAt } from '../places/places'
import { useSiteRules } from '../registry'
import { useStore, type Store } from '../store'
import { Chip, Status } from '../ui/labels'

export function ImportNotice({ store, report, close }: { store: Store; report: ImportReport; close(): void }) {
  const doc = useStore(store, (s) => s.doc)
  const recipes = Object.values(doc.nodes).flatMap((n) => readImage(n)?.recipe ?? [])
  const asModel = new Set(recipes.map((r) => r.model))
  // A model no picture names any more, as once it was swapped, has no line; undoing the swap brings it back.
  const named = new Set([...asModel, ...recipes.flatMap((r) => [r.vae, ...r.loras.map((l) => l.id)])])
  const models = report.models.filter((m) => !m.present && named.has(m.ref))
  const plugins = report.plugins.filter((p) => !p.installed)
  const lacking = models.length + plugins.length
  return (
    <div className="flyout import-notice" role="status">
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
              <span className="import-need-name">{m.name}</span>
              <Chip>{m.kind === 'lora' || m.kind === 'vae' ? NEED_KIND[m.kind] : NEED_KIND.model}</Chip>
              <ModelWay store={store} model={m} swappable={asModel.has(m.ref)} />
            </li>
          ))}
          {plugins.map((p) => (
            <li key={p.id}>
              <span className="import-need-name ui-mono">{p.id}</span>
              <Chip>{NEED_KIND.plugin}</Chip>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * The one way forward for a missing model: the default model in its place where pictures make with it (`swappable`),
 * else getting the model itself.
 */
function ModelWay({ store, model, swappable }: { store: Store; model: NeededModel; swappable: boolean }) {
  const backend = useStore(store, (s) => s.backend)
  // The default as a new picture takes it: the person's own where it can run, else one that can, else none.
  const fallback = useStore(store, (s) => newPictureRecipe(s.settings, s.backend).model)
  if (!swappable || fallback === '') return <SourceWay store={store} model={model} />
  const name = backend.models.find((m) => m.id === fallback)?.name ?? fallback
  return (
    <button className="link" data-tip={`换成「${name}」`} onClick={() => swap(store, model.ref, fallback)}>
      换成默认模型
    </button>
  )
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

/** Every picture whose recipe names model `ref` made with `model` instead, fitted to it, as one step to undo. */
function swap(store: Store, ref: string, model: string): void {
  const { doc, backend } = store.state
  const changes = Object.entries(doc.nodes).flatMap(([id, node]) => {
    const recipe = readImage(node)?.recipe
    return recipe?.model === ref ? [{ id, recipe: fitChange(recipe, { model }, backend) }] : []
  })
  void act.setRecipes(store, changes)
}
