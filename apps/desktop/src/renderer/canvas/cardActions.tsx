/**
 * What can be done to the cards selected, listed once for the two places that offer it, each its own way: the selection
 * toolbar, as icons with tooltips and its ⋯ (SelectionToolbar.tsx), and a card's right-click menu, as labelled rows
 * (hooks/useAdding.ts). Each place adds only what is its own: plugins' entries for its menu, and the menu 粘贴.
 */
import type { ReactNode } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import type { AppCommand } from '@picreation/kernel/shared/appContributions'
import { readImage, shownResult } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { openDelivery } from '../chrome/ExportCard'
import * as icon from '../icons'
import { MOD } from '../labels'
import { shell } from '../shell'
import { holds, type Store } from '../store'
import { copy } from './clipboard'

/** What the one picture selected can be made to do that the canvas knows how. */
export interface PictureVerbs {
  variant(): void
  /** Opens the picture in depth; absent where the depth view is off. */
  focus?: () => void
  /** Opens it to edit; absent when no step can. */
  edit?: () => void
  /** Starts a new picture from it. */
  draw(): void
}

export interface CardAction {
  id: string
  label: string
  /** What a tooltip adds to the label, which a menu's row has no room for. */
  about?: string
  icon: ReactNode
  /** Its key as bound now, if it has one. */
  hint?: string
  /** On the toolbar itself; the rest are in its ⋯. */
  bar?: boolean
  /** Why it cannot be done now; it still shows. */
  disabled?: string
  /** `from` is what it was picked from, which a card it opens opens beside. */
  run(from: Element | null): void
}

/** Puts what `copied` holds on the clipboard, as ⌘C does: one picture also as an image, for other apps. */
function toClipboard(store: Store, copied: NonNullable<ReturnType<typeof copy>>) {
  const text = JSON.stringify(copied)
  const [only] = copied.nodes
  const written = only && copied.nodes.length === 1 ? act.copyImage(store, only.key, text) : navigator.clipboard.writeText(text)
  void written.catch(act.failed)
}

/**
 * The actions on the cards of `ids`, in order, as far as the page's token allows: those of the one picture, with
 * `verbs`, first and on the toolbar, then 复制, 复制配方, 导出, 下载 (in a browser), 用它画一张新图, 置于顶层, 置于底层
 * and 删除.
 */
export function cardActions(store: Store, ids: string[], verbs: PictureVerbs | null, key: (command: AppCommand) => string): CardAction[] {
  const { doc, project } = store.state
  const mayEdit = holds(store.state, 'edit')
  const [first] = ids
  const p = ids.length === 1 && first !== undefined ? readImage(doc.nodes[first]) : null
  const one = p && verbs ? { p, verbs } : null
  const result = p?.results[p.current]
  const liked = !!result?.liked
  const shown = p && shownResult(p)
  const copied = copy(doc, ids, project.dir)
  const all: (CardAction | false | null | undefined)[] = [
    one &&
      mayEdit &&
      holds(store.state, 'run') &&
      !!one.p.recipe && {
        id: 'variant',
        label: '变体',
        about: '同样的配方换个种子',
        icon: <icon.Variant />,
        hint: key('variant'),
        bar: true,
        run: one.verbs.variant,
      },
    one &&
      mayEdit &&
      result && {
        id: 'like',
        label: liked ? '取消喜欢' : '喜欢',
        icon: <icon.Heart filled={liked} />,
        hint: key('like'),
        bar: true,
        run: () => void act.like(store, ids, !liked),
      },
    one?.verbs.focus && {
      id: 'focus',
      label: '聚焦',
      about: '输入、历史和细节',
      icon: <icon.Layers />,
      hint: key('openDepth'),
      bar: true,
      run: one.verbs.focus,
    },
    one?.verbs.edit &&
      mayEdit && {
        id: 'edit',
        label: '编辑',
        about: '加步骤修改这张图',
        icon: <icon.Pencil />,
        hint: key('editPicture'),
        bar: true,
        run: one.verbs.edit,
      },
    {
      id: 'copy',
      label: '复制',
      icon: <icon.Copy />,
      hint: `${MOD}C`,
      ...(copied ? {} : { disabled: '选中的里面没有能复制的' }),
      run: () => copied && toClipboard(store, copied),
    },
    ids.some((id) => readImage(doc.nodes[id])?.recipe) && {
      id: 'copyRecipe',
      label: '复制配方',
      icon: <icon.Recipe />,
      run: () => act.copyRecipes(store, ids),
    },
    one && {
      id: 'export',
      label: '导出',
      icon: <icon.Export />,
      hint: key('export'),
      run: (from) => openDelivery(store, 'export', ids, from),
    },
    // The desktop app drags a picture out with Alt; a browser saves it instead.
    one &&
      !shell &&
      shown && {
        id: 'download',
        label: '下载',
        icon: <icon.Download />,
        run: () => act.download(assetUrl(shown.asset), `${one.p.name}${shown.asset.slice(shown.asset.lastIndexOf('.'))}`),
      },
    one && mayEdit && { id: 'draw', label: '用它画一张新图', icon: <icon.Variant />, run: one.verbs.draw },
    mayEdit && { id: 'front', label: '置于顶层', icon: <icon.ToFront />, run: () => void act.reorder(ids, 'front') },
    mayEdit && { id: 'back', label: '置于底层', icon: <icon.ToBack />, run: () => void act.reorder(ids, 'back') },
    mayEdit && { id: 'remove', label: '删除', icon: <icon.Trash />, hint: key('remove'), run: () => void act.remove(ids) },
  ]
  return all.filter((a): a is CardAction => !!a)
}
