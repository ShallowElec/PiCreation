/**
 * What can be done to the cards selected, listed once for the places that offer it, each its own way: the selection
 * toolbar, as icons with tooltips and its ⋯ (SelectionToolbar.tsx) or, for several pictures, the selection bar's icons
 * and 导出 (SelectionBar.tsx), and a card's right-click menu, as labelled rows (hooks/useAdding.ts). Each place adds only
 * what is its own: plugins' entries for its menu, the menu 粘贴, and the bar's 全部喜欢, 排列 and 整理.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { assetUrl, leftOf, type BackendSummary, type RunState } from '@picreation/kernel/shared/api'
import type { AppCommand } from '@picreation/kernel/shared/appContributions'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { readFilm } from '@picreation/kernel/shared/film'
import {
  canStartFromPicture,
  cardTitle,
  freshness,
  olderMade,
  placeOf,
  readImage,
  shownResult,
  stepChain,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { kindOf, mediaOf } from '@picreation/kernel/shared/media'
import { pageElsewhere, placeBlocker, type Blocker } from '@picreation/kernel/shared/standing'
import { staleSteps, stepsToRun } from '@picreation/kernel/shared/steps'
import { readWords } from '@picreation/kernel/shared/text'
import * as act from '../actions'
import { fixedSeed, type VariantOrder } from '../actions/image'
import { api } from '../bridge'
import { takesPictures } from '@picreation/kernel/shared/settingPictures'
import { givePicture } from '../film/settingPictures'
import { kindName } from '../film/shotSettings'
import { exportName, openDelivery } from '../chrome/ExportCard'
import { loopback } from '../chrome/LanShare'
import * as icon from '../icons'
import { MOD } from '../labels'
import { place, Popover } from '../popover'
import { canDragOut, dragOut, serverShell, shell } from '../shell'
import { holds, lostJob, useStore, type Store } from '../store'
import { toast } from '../toast'
import { BLOCKED, blockedTip, ORDERS_AGAIN } from '../ui/labels'
import { stepFieldsOf } from '../registry'
import type { Point } from './camera'
import { copy, transfer } from './clipboard'
import { Choice } from './controls'
import { openSweep } from './Inspector'
import { pressCost, useCheck, variantCost, type ModelCheck } from './hooks/useCheck'
import { aboutSeconds, amounts, awayTip, Estimate, mayCharge, runsFree, waitLabel, waitTip } from './RecipeBar'
import { countSteps, knownStepChecks, lastStepChecks, remadeLinks, stepChecksKey, type StepsSum } from './stepState'

/** What an action's label says it costs, if anything. */
const about = ({ costs, unpriced }: StepsSum): string => {
  const said = amounts(costs, unpriced)
  return said && ` ${costs.length ? '约 ' : ''}${said}`
}

/** How the hidden drag out is held: with ⌥ on a Mac, as the shortcuts page says, else with Alt. */
const ALT = navigator.platform.startsWith('Mac') ? '⌥' : 'Alt'

/** What the one picture selected can be made to do that the canvas knows how. */
export interface PictureVerbs {
  variant(from: Element | null): void
  /** Opens the picture's page as a double-click on it does; absent for a sound, which has none. */
  focus?: () => void
  /** Opens the page flat, to edit it; absent for a sound too. */
  edit?: () => void
  /** 做同款: starts a new picture with the settings of its result `result`, by default the one it shows. */
  same(result?: number, seed?: 'fixed'): void
  /** 用作参考: starts a new draft with it as the reference, or asks by `from`, the control picked, which model to use. */
  reference(from: Element | null): void
  /** 图生视频: starts a video draft, or asks by `from` how the picture should be used. It never runs the draft. */
  imageToVideo?: (from: Element | null) => void
  /** 对比 of the result it shows with the one beside it, as C does with the picture alone selected. */
  compare?: () => void
}

/** A variant always starts a full batch, even if the source card has a partially completed run. */
export function VariantMenu({
  store,
  id,
  recipe,
  from,
  at,
  current,
  close,
  generate,
}: {
  store: Store
  id: string
  recipe: Recipe
  from: HTMLElement | null
  at: Point
  current(): boolean
  close(): void
  generate(order: VariantOrder): void
}) {
  const button = useRef(from)
  const point = useRef<HTMLSpanElement>(null)
  const [count, setCount] = useState(recipe.count)
  const backend = useStore(store, (s) => s.backend)
  // A reconnect can give the same card id to another person without remounting the canvas.
  const active = useStore(store, current)
  const check = useCheck(store, active ? id : '', [])
  useEffect(() => {
    if (!active) close()
  }, [active, close])
  if (!active) return null
  const answer = check?.[0]?.result
  const quote = variantCost({ ...recipe, count, seed: null }, check, backend)
  const unit = recipe.output === 'image' ? '张' : '段'
  const dismiss = () => {
    close()
    from?.focus({ preventScroll: true })
  }
  return (
    <>
      {!from && <span ref={point} style={{ position: 'absolute', left: at.x, top: at.y }} />}
      <Popover anchor={from ? button : point} where={(a, s, v) => place(a, s, v, 'below', 'center', 8)} className="menu" close={dismiss}>
        <div className="menu-group" role="dialog" aria-label="生成变体">
          <div className="menu-head">
            变体数量
            <span>{`当前 ${recipe.count} ${unit}`}</span>
          </div>
          <div className="menu-field">
            <Choice
              label="变体数量"
              options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: `${n} ${unit}` }))}
              value={String(count)}
              onChange={(n) => setCount(Number(n))}
            />
          </div>
          <div className="menu-field" role="status">
            {quote ? (
              <Estimate
                estimate={quote}
                free={runsFree(backend, [recipe.model]) && !mayCharge(backend, recipe.model)}
                rate={answer?.rate ?? null}
              />
            ) : answer ? (
              answer.reason || '无法估价，请检查模型和运行位置'
            ) : (
              '正在估价…'
            )}
          </div>
          <hr />
          <div className="menu-custom">
            <button
              className="pill primary"
              disabled={!quote}
              onClick={() => {
                if (!quote || !current()) return
                close()
                generate({ count, said: quote.said })
              }}
            >
              生成 {count} {unit}
            </button>
            <button className="pill" onClick={dismiss}>
              取消
            </button>
          </div>
        </div>
      </Popover>
    </>
  )
}

/** What several cards selected can be made to do that the canvas knows how: 对比 their pictures, 编组 them all. */
export interface SelectionVerbs {
  compare(): void
  group(): void
}

/**
 * The part of a menu an action is in, which a line sets apart from the next: what makes or looks at a picture, the
 * clipboard, handing pictures out, stacking, and 删除 on its own, so that a pick meant for one is not made in another.
 */
type ActionGroup = 'make' | 'clipboard' | 'export' | 'stack' | 'remove'

export interface CardAction {
  id: string
  label: string
  group: ActionGroup
  /** What a tooltip adds to the label, which a menu's row has no room for. */
  about?: string
  icon: ReactNode
  /** Its key as bound now, if it has one. */
  hint?: string
  /** On the toolbar itself; the rest are in its ⋯. */
  bar?: boolean
  /** Whether its label says a price, which a toolbar then shows on a phone too, as a press pays it. */
  paid?: boolean
  /** Why it cannot be done now; it still shows. */
  disabled?: string
  /** The word of the app's set (`BLOCKED`) that says at a glance why it is `disabled`, whose tip opens with it. */
  badge?: string
  /** `from` is what it was picked from, which a card it opens opens beside. */
  run(from: Element | null): void
  /** What it asks first, as choices its row opens under itself; it then does nothing by itself. */
  choices?: { label: string; hint?: string; disabled?: string; run(): void }[]
  /** Dragging its row hands the system this, as dragging the card with Alt does; a click only says so. */
  drag?: () => void
}

/**
 * Why `page`, the address of backend `b`'s engine's page, cannot be opened from this page, as a state and why; null
 * when it can. One on a loopback address is only on the kernel's machine (仅本机), and so out of reach of a page on a
 * server, of an engine on a remote machine, and of a browser on another device. The gateway does not pass it on: it would hand
 * people an engine that runs any code. The desktop app opens no plain http address but its own machine's
 * (`opensExternally`).
 */
function pageBlocked(b: BackendSummary, page: string, server: boolean): { state: 'localOnly' | 'unsupported'; why: string } | null {
  const { protocol, hostname } = URL.canParse(page) ? new URL(page) : { protocol: '', hostname: '' }
  if (protocol === 'http:' || protocol === 'https:') {
    if (loopback(hostname)) {
      const here = shell !== undefined || (serverShell === undefined && loopback())
      const onServer = b.machine === SERVER_MACHINE || (b.machine === undefined && server)
      const at = onServer ? '服务器上' : b.machine !== undefined ? '远程机器上' : here ? undefined : '另一台电脑上'
      return at === undefined ? null : { state: 'localOnly', why: pageElsewhere(b.engine?.name ?? b.name, at) }
    }
    if (protocol === 'https:' || (!shell && !serverShell)) return null
  }
  return { state: 'unsupported', why: '只能打开本机或 https 地址' }
}

/**
 * The states of an engine that keep its editor from opening, as the run button says them: one not installed, not
 * running or without its key, which the 引擎与平台 fixes, and one that is ready but lists no such model, which the
 * kernel has no place to put in its editor. One its server's owner has not approved still opens: that holds back runs.
 */
const NOT_OPEN: Partial<Record<Blocker['state'], keyof typeof BLOCKED>> = {
  uninstalled: 'uninstalled',
  stopped: 'stopped',
  key: 'key',
  elsewhere: 'unsupported',
}

/**
 * 在 {engine} 中打开 for picture `id` made with `recipe`, whose model runs on a backend with `edit` that says its engine
 * opens it (`opensInEngine`), as ComfyUI's editor does a workflow in its own format, or whose model such a backend names
 * while it lists no such model, as a workflow file dropped before ComfyUI is reached, or a project opened on another
 * computer: puts what the picture would run as into the engine's own editor, such as a workflow into ComfyUI's list, and
 * opens the engine's page in a browser. Greyed, with its state's word, where that page cannot be opened from here
 * (`pageBlocked`), which starting the engine does not change, and while the engine cannot take it (`NOT_OPEN`); null for
 * any other model, as a checkpoint, whose workflow is built in.
 */
function openInEngine(store: Store, id: string, recipe: Recipe): CardAction | null {
  const { backend: info, envs } = store.state
  const named = recipe.refs.find((r) => r.kind === 'model' && r.name === recipe.model)?.backend
  const b = info.backends.find((x) => x.id === (placeOf(info, recipe.model) ?? named))
  const listed = info.models.find((m) => m.id === recipe.model && m.backend === b?.id)
  if (!b?.edits || (listed && !listed.opensInEngine)) return null
  const engine = b.engine?.name ?? b.name
  const server = store.state.server !== undefined
  const page = b.engine?.page === undefined ? null : pageBlocked(b, b.engine.page, server)
  const standing = page ? null : placeBlocker(info, envs, recipe.model, b.id)
  const state = page?.state ?? (standing?.refused ? 'invalidKey' : standing && NOT_OPEN[standing.state])
  const why = page?.why ?? standing?.why
  const open = async () => {
    if (!(await act.written(store, [id], '打开'))) return
    const { url } = await api.engineEdit(id)
    const refused = pageBlocked(b, url, server)
    if (refused) return void toast(blockedTip(refused.state, refused.why))
    window.open(url, '_blank', 'noopener')
    toast(`已在 ${engine} 中打开`)
  }
  return {
    id: 'openInEngine',
    label: `在 ${engine} 中打开`,
    group: 'export',
    icon: <icon.ExternalLink />,
    ...(state ? { disabled: blockedTip(state, why), badge: BLOCKED[state] } : {}),
    run: () => void open().catch(act.failed),
  }
}

/** Puts what `copied` holds on the clipboard, as ⌘C does: one picture also as an image, for other apps. */
function toClipboard(store: Store, copied: NonNullable<ReturnType<typeof copy>>) {
  const words = transfer(copied)
  const [only] = copied.nodes
  const item = () =>
    new ClipboardItem({
      'text/plain': new Blob([words.text], { type: 'text/plain' }),
      'text/html': new Blob([words.html], { type: 'text/html' }),
    })
  const written = only && copied.nodes.length === 1 ? act.copyImage(store, only.key, words) : navigator.clipboard.write([item()])
  void written.catch(act.failed)
}

/**
 * The actions on the cards of `ids`, in order, as far as the page's token allows: those of the one picture, with
 * `verbs`, first and on the toolbar, with 重新生成 while its run button waits for a job it lost, then 对比 of its results, 做同款, 用作参考 and 对比参数…; for several cards, with
 * `several`, 对比 of their pictures and 编组 of them all; then 复制, 复制参数, what the selection bar's 导出 holds for the
 * pictures among them (导出图片, 拼图, 分享链接, 导出参数, and in the desktop app, once it saved into a folder,
 * 保存参数到上次的文件夹), 在 {engine} 中打开 for one picture whose engine opens its model, while it shows no older result
 * made otherwise (`olderMade`), 下载 (in a browser) or 拖出到其他应用 (in the desktop app), 置于顶层, 置于底层; then the
 * one picture's 重命名, 删除这张 and 只保留喜欢的, and 删除, which takes every card, texts as much as pictures, as the keys do.
 * `check` is that of the one picture (`useActionsCheck`), which tells what 变体 and 重新生成 cost.
 */
export function cardActions(
  store: Store,
  ids: string[],
  verbs: PictureVerbs | null,
  key: (command: AppCommand) => string,
  several: SelectionVerbs | null = null,
  check: ModelCheck[] | null = null,
): CardAction[] {
  const { backend, doc, project } = store.state
  const mayEdit = holds(store.state, 'edit')
  const [first] = ids
  const p = ids.length === 1 && first !== undefined ? readImage(doc.nodes[first]) : null
  const one = p && verbs ? { p, verbs } : null
  const pictures = ids.filter((id) => readImage(doc.nodes[id]))
  const many = several && ids.length >= 2 ? several : null
  // 对比 and 导出 take only the pictures selected; a text beside them neither stops nor joins them.
  const compared = many && pictures.length >= 2 ? many : null
  const delivered = !!one || (!!many && pictures.length > 0)
  const result = p?.results[p.current]
  const liked = !!result?.liked
  const shown = p && shownResult(p)
  const fixed =
    mayEdit && p?.recipe && result && kindOf(result) === 'image' && !result.made?.recipe.creation?.studio
      ? fixedSeed(store.state, result.made, shown?.asset !== result.asset)
      : null
  const mayUseImage = mayEdit && !!shown && kindOf(shown) === 'image'
  // What takes the card's picture stands in its place, greyed, before a run makes one: put in as that arrives, it would
  // move the buttons after it under the pointer.
  const awaitsImage = mayEdit && !shown && p?.recipe?.output === 'image'
  const awaited = awaitsImage ? { disabled: '生成图片后可用' } : {}
  const copied = copy(doc, ids, stepFieldsOf(store.state.contributions.entries))
  const keepBlocked = p && act.keepLikedBlocker(p)
  const { exportFolder } = store.state.preferences
  const making = p?.recipe && { ...p.recipe, count: leftOf(first === undefined ? undefined : store.state.runs.get(first), p.recipe.count) }
  // What making it costs, as the check of it says; its button names no price until that has come.
  const answer = check?.[0]?.result
  const lostSteps = first !== undefined && holds(store.state, 'run') ? lostJob(store.state, first, 'steps') : undefined
  const links = p ? stepChain(p) : []
  const checks = p && links.length && knownStepChecks(store.state.contributions.entries, first ?? '', stepChecksKey(p, store.state))
  const rest = countSteps(links, checks || new Map())
  // Making the picture anew runs its steps after it, at what the page last said they cost then.
  const { entries } = store.state.contributions
  const made = links.length ? (lastStepChecks(entries, first ?? '', true) ?? lastStepChecks(entries, first ?? '')) : undefined
  const remade = remadeLinks(doc, first ?? '')
  const after = countSteps(remade, made?.checks ?? new Map())
  const anew = making && answer?.ok ? pressCost(making, making.count, [], [{ result: answer }], after, backend) : null
  const another = p?.recipe && variantCost(p.recipe, check, backend)
  const batch = p?.recipe && p.recipe.count > 1 ? ` ${p.recipe.count} ${p.recipe.output === 'image' ? '张' : '段'}` : ''
  const takes = another?.seconds
  const price = another ? about(another) : ''
  const time = takes ? aboutSeconds(takes) : ''
  const settings = one && mayUseImage ? readFilm(doc.nodes).film.entities.filter(takesPictures) : []
  const steps = stepsToRun(remade).length
  const all: (CardAction | false | null | undefined)[] = [
    compared && { id: 'compare', label: '对比', group: 'make', icon: <icon.Compare />, hint: key('compare'), run: compared.compare },
    many && mayEdit && { id: 'group', label: '编组', group: 'make', icon: <icon.Frame />, hint: key('group'), run: many.group },
    one?.verbs.edit &&
      mayEdit && {
        id: 'edit',
        label: '编辑',
        group: 'make',
        about: '加步骤修改这张图',
        icon: <icon.Pencil />,
        hint: key('editPicture'),
        bar: true,
        run: one.verbs.edit,
      },
    one &&
      mayEdit &&
      holds(store.state, 'run') &&
      !!one.p.recipe && {
        id: 'variant',
        // Not how long it takes: each run on this computer measures that anew, and the label would change its width with it.
        label: `变体${batch}${price}`,
        group: 'make',
        about: ['换种子重新生成，先选择数量', steps > 0 && `不包含 ${steps} 个编辑步骤`, time].filter(Boolean).join('，'),
        icon: <icon.Variant />,
        hint: key('variant'),
        paid: !!price,
        bar: true,
        run: one.verbs.variant,
      },
    // Its run button waits for a job of it that was lost, so ordering another is picked here, at its price.
    one &&
      first !== undefined &&
      holds(store.state, 'run') &&
      lostJob(store.state, first) !== undefined && {
        id: 'anew',
        label: `重新生成${anew ? about(anew) : ''}`,
        group: 'make',
        about: ORDERS_AGAIN,
        icon: <icon.Again />,
        run: () => void act.runAnew(store, first, anew?.said),
      },
    // A job of its edit steps that was lost is waited for alone, as the edit view's button does.
    one &&
      lostSteps && {
        id: 'continueSteps',
        label: waitLabel(lostSteps),
        group: 'make',
        about: waitTip(lostSteps),
        icon: <icon.Again />,
        bar: true,
        ...(lostSteps.away && { disabled: blockedTip('off', awayTip(lostSteps)), badge: BLOCKED.off }),
        run: () => void api.reconnect(lostSteps.id).catch(act.failed),
      },
    // The picture is current and only its edit steps are not: they run alone, without making the picture again.
    one &&
      first !== undefined &&
      holds(store.state, 'run') &&
      !lostSteps &&
      freshness(doc, first) === 'fresh' &&
      !busyRun(store.state.runs.get(first)) &&
      staleSteps(links).length > 0 && {
        id: 'continueSteps',
        label: `继续${about(rest)}`,
        group: 'make',
        about: '只运行待更新的编辑步骤',
        icon: <icon.Play playing={false} />,
        bar: true,
        run: () => void act.runSteps(store, first, undefined, { shown: rest.places }),
      },
    one &&
      mayEdit &&
      first !== undefined && {
        id: 'studio',
        label: '创作工具箱',
        group: 'make',
        about: '设计声音、处理素材或修改创作参数',
        icon: <icon.Spark />,
        run: () => store.set({ studio: { id: first } }),
      },
    one?.verbs.compare &&
      one.p.results.length > 1 && {
        id: 'compare',
        label: '对比',
        about: '和相邻的一张结果对比',
        group: 'make',
        icon: <icon.Compare />,
        hint: key('compare'),
        run: one.verbs.compare,
      },
    one &&
      (mayUseImage || awaitsImage) &&
      !!one.verbs.imageToVideo &&
      canStartFromPicture(store.state.backend, 'video') && {
        id: 'imageToVideo',
        label: '生成视频',
        group: 'make',
        about: '用这张图新建视频',
        icon: <icon.Film />,
        bar: true,
        ...awaited,
        run: one.verbs.imageToVideo,
      },
    one &&
      mayEdit &&
      (result || awaitsImage) && {
        id: 'like',
        label: liked ? '取消喜欢' : '喜欢',
        group: 'make',
        icon: <icon.Heart filled={liked} />,
        hint: key('like'),
        bar: true,
        ...awaited,
        run: () => void act.like(store, ids, !liked),
      },
    one &&
      (mayUseImage || awaitsImage) &&
      canStartFromPicture(store.state.backend, 'image') && {
        id: 'reference',
        label: '用作参考',
        group: 'make',
        about: '新建以它为参考的图片',
        icon: <icon.Plus />,
        ...awaited,
        run: one.verbs.reference,
      },
    shown &&
      settings.length > 0 && {
        id: 'settingPicture',
        label: '设为设定图',
        group: 'make',
        icon: <icon.Book />,
        choices: settings.map((entity) => {
          const current = entity.revisions.find(({ id }) => id === entity.current)
          const has = current?.references[0]?.asset === shown.asset
          return {
            label: entity.name,
            hint: kindName[entity.kind],
            ...(has && { disabled: `已是「${entity.name}」的主图` }),
            run: () => void givePicture(store, entity, mediaOf(cardTitle(store.state.doc, p!), shown, first)).catch(act.failed),
          }
        }),
        run: () => undefined,
      },
    one &&
      mayEdit &&
      !!one.p.recipe && {
        id: 'same',
        label: '做同款',
        group: 'make',
        about: '用这张的参数新建',
        icon: <icon.Recipe />,
        run: () => one.verbs.same(),
      },
    one &&
      fixed && {
        id: 'sameFixed',
        label: fixed.label,
        group: 'make',
        icon: <icon.Lock />,
        ...(fixed.seed === null ? { disabled: blockedTip('unsupported', fixed.hint), badge: BLOCKED.unsupported } : { hint: fixed.hint }),
        run: () => one.verbs.same(one.p.current, 'fixed'),
      },
    one?.verbs.focus && {
      id: 'focus',
      label: '聚焦',
      group: 'make',
      about: '输入、历史和细节',
      icon: <icon.Layers />,
      hint: key('openDepth'),
      run: one.verbs.focus,
    },
    one &&
      mayEdit &&
      holds(store.state, 'run') &&
      !!one.p.recipe &&
      !one.p.recipe.creation?.studio &&
      first !== undefined && {
        id: 'sweep',
        label: '对比参数…',
        group: 'make',
        icon: <icon.Grid />,
        hint: key('sweep'),
        run: () => openSweep(store, first),
      },
    {
      id: 'copy',
      label: '复制',
      group: 'clipboard',
      icon: <icon.Copy />,
      hint: `${MOD}C`,
      ...(copied ? {} : { disabled: '选中的里面没有能复制的' }),
      run: () => copied && toClipboard(store, copied),
    },
    ids.some((id) => readImage(doc.nodes[id])?.recipe) && {
      id: 'copyRecipe',
      label: '复制参数',
      group: 'clipboard',
      icon: <icon.Recipe />,
      run: () => act.copyRecipes(store, ids),
    },
    delivered && {
      id: 'export',
      label: exportName(pictures.map((id) => readImage(doc.nodes[id]))),
      group: 'export',
      icon: <icon.Export />,
      hint: key('export'),
      run: (from) => openDelivery(store, 'export', pictures, from),
    },
    // A sheet of one picture is only that picture; with one, 拼图 shows greyed where it is with several, so it is found.
    delivered && {
      id: 'sheet',
      label: '拼图',
      group: 'export',
      icon: <icon.Sheet />,
      ...(pictures.length >= 2 ? {} : { disabled: '再选一张图片才能拼图' }),
      run: (from) => openDelivery(store, 'sheet', pictures, from),
    },
    delivered &&
      holds(store.state, 'own') && {
        id: 'share',
        label: '分享链接',
        group: 'export',
        icon: <icon.Share />,
        run: (from) => openDelivery(store, 'share', pictures, from),
      },
    delivered && {
      id: 'exportRecipes',
      label: '导出参数',
      group: 'export',
      icon: <icon.Recipe />,
      run: () => void act.exportRecipeFile(store, pictures).catch(act.failed),
    },
    // The desktop app's own window saves the recipes as its export cards save pictures: into the folder saved to last too.
    delivered &&
      shell &&
      !!exportFolder && {
        id: 'exportRecipesAgain',
        label: '保存参数到上次的文件夹',
        group: 'export',
        icon: <icon.Recipe />,
        run: () => void act.exportRecipeFile(store, pictures, exportFolder).catch(act.failed),
      },
    // The engine's editor gets what the picture runs as now, which is not what an older result made otherwise shows.
    one?.p.recipe && first !== undefined && holds(store.state, 'run') && !olderMade(doc, first) && openInEngine(store, first, one.p.recipe),
    // The desktop app drags a picture out with Alt; a browser saves it instead.
    one &&
      !shell &&
      shown && {
        id: 'download',
        label: '下载',
        group: 'export',
        icon: <icon.Download />,
        run: () =>
          act.download(assetUrl(shown.asset), `${cardTitle(store.state.doc, one.p)}${shown.asset.slice(shown.asset.lastIndexOf('.'))}`),
      },
    // Alt + drag on the card does it unseen; this row shows it is there, and its own drag does it too.
    one &&
      shown &&
      canDragOut(shown.asset, cardTitle(store.state.doc, one.p)) && {
        id: 'dragOut',
        label: '拖出到其他应用',
        group: 'export',
        icon: <icon.Hand />,
        hint: `${ALT} 拖动`,
        drag: () => void dragOut(project.dir, shown.asset, cardTitle(store.state.doc, one.p)).catch(act.failed),
        run: () => toast(`把这一项拖到桌面或其他应用，或者按住 ${ALT} 拖动图片`),
      },
    // The name is also a field on a double-click, which nothing on the card shows.
    mayEdit &&
      first !== undefined &&
      ids.length === 1 &&
      (p || readWords(doc.nodes[first])) && {
        id: 'rename',
        label: '重命名',
        group: 'stack',
        icon: <icon.Text />,
        run: () => store.set({ renameNode: first }),
      },
    mayEdit && {
      id: 'front',
      label: '置于顶层',
      group: 'stack',
      icon: <icon.ToFront />,
      hint: key('toFront'),
      run: () => void act.reorder(store, ids, 'front'),
    },
    mayEdit && {
      id: 'back',
      label: '置于底层',
      group: 'stack',
      icon: <icon.ToBack />,
      hint: key('toBack'),
      run: () => void act.reorder(store, ids, 'back'),
    },
    one &&
      mayEdit &&
      first !== undefined &&
      result &&
      act.removable(one.p, one.p.current) && {
        id: 'removeResult',
        label: kindOf(result) === 'image' ? '删除这张' : '删除这段',
        group: 'remove',
        about: '只删除显示的结果，保留卡片',
        icon: <icon.Trash />,
        // The file shown as the menu opens: the copy can change while it is open, and the place then holds another.
        run: () => void act.removeResult(store, first, result.asset, result.made?.at),
      },
    one &&
      mayEdit &&
      first !== undefined &&
      one.p.results.length > 1 && {
        id: 'keepLiked',
        label: '只保留喜欢的',
        group: 'remove',
        about: '删除没有标记喜欢的结果',
        icon: <icon.LikedOnly />,
        ...(keepBlocked ? { disabled: keepBlocked } : {}),
        run: () => void act.keepLiked(store, first),
      },
    mayEdit && {
      id: 'remove',
      label: '删除',
      group: 'remove',
      icon: <icon.Trash />,
      hint: key('remove'),
      run: () => void act.removeCards(store, ids),
    },
  ]
  return all.filter((a): a is CardAction => !!a)
}

const busyRun = (run: RunState | undefined): boolean => run?.state === 'running' || run?.state === 'queued'

/** `actions` in order as `row` makes each, with a line where one group ends and the next begins. */
export function lined<T>(actions: readonly CardAction[], row: (action: CardAction) => T): (T | 'line')[] {
  return actions.flatMap((a, i) => (i > 0 && actions[i - 1]?.group !== a.group ? ['line' as const, row(a)] : [row(a)]))
}
