/** A hint belongs to one tab. Follow is checked here, not against a report sent before the person moved the canvas. */
import { spaced } from '@picreation/kernel/shared/reason'
import type { ViewCommand } from '@picreation/kernel/shared/view'
import { useEffect } from 'react'
import { opensExternally } from '../../shared/external'
import { failed } from '../actions'
import { download } from '../actions/files'
import { ACTION_MS } from '../actions/projects'
import { api, client } from '../bridge'
import { openShares } from '../chrome/ExportCard'
import { sectionsOf } from '../chrome/settings/sections'
import { stayed } from '../modal'
import { goTo, keepsPage } from '../pages'
import { CANVAS, jump } from '../places/places'
import { shell } from '../shell'
import { drafterOf, holds, type Store } from '../store'
import { dismiss, keep, toast } from '../toast'

function offer(store: Store, command: ViewCommand, importRecipes: () => void): void | (() => void) {
  const { account, agent, name = '小派', target, manual } = command
  if (command.client !== client || account !== drafterOf(store.state) || !holds(store.state, 'edit')) return
  const { current } = store.operation()
  const title = target.kind === 'agent' ? '查看给小派的草稿' : target.kind === 'reveal' ? '显示当前项目文件夹' : command.title
  const form = target.kind === 'place' && target.form
  const pending = !form ? '' : form.kind === 'token' ? '（尚未创建）' : '（尚未生成邀请）'
  const suggest = (done?: () => void) =>
    toast(`${spaced(name)}建议：${title}${pending}`, ACTION_MS, {
      label: target.kind === 'layerDownload' ? '下载' : '去看看',
      run: () => {
        done?.()
        show()
      },
      ...(done && { lapse: done }),
    })
  const show = () => {
    const state = store.state
    if (!current() || account !== drafterOf(state) || !holds(state, 'edit') || state.closed || state.signedOut) return
    if (!state.online) return void toast('连接已断开，请重新连接后再试')
    // A token shown only once must survive even automatic navigation while following.
    if (stayed()) return keep(suggest())
    if (target.kind === 'place') {
      const { kind: _, ...where } = target
      const sections = sectionsOf(state.contributions.entries, state.principal.scopes, {
        server: state.server !== undefined,
        worker: state.serverState !== undefined,
      })
      if (where.section && !sections.some((s) => s.id === where.section)) return void toast('当前账号或设备无法打开此页面')
      jump(store, where)
      return
    }
    if (target.kind === 'layerDownload') {
      if (!manual || !/^[0-9a-f-]{36}$/.test(target.id)) return
      return download(`export/${target.id}`)
    }
    if (target.kind === 'external') {
      if (!opensExternally(target.url, false)) return void toast('只能打开 HTTPS 网页')
      // Show the full address first: 去看看 must not send anything outside the app.
      const open = () => window.open(target.url, '_blank', 'noopener,noreferrer')
      keep(toast(`${spaced(name)}建议打开 ${new URL(target.url).host}`, ACTION_MS, { label: '打开网页', run: open }, target.url))
      return
    }
    if (target.kind === 'reveal') {
      if (!shell || !state.project.dir) return void toast('请在本机桌面应用中打开此项目')
      void shell.reveal(state.project.dir).catch(failed)
      return
    }
    const arrive = () => {
      store.set({ place: CANVAS })
      if (target.kind === 'agent')
        return store.set({ openAgent: true, agentDrafts: [...store.state.agentDrafts, { name, text: target.draft }] })
      if (target.kind === 'shares') return openShares(store)
      if (target.kind === 'importRecipes') return importRecipes()
      // The canvas may only mount after this click, e.g. when the script was open.
      store.set({ canvasHint: { ...target, client } })
    }
    if (state.home || state.workspace !== 'canvas') goTo(store, {}, { around: (move) => void (move() && arrive()) })
    else arrive()
  }
  if (!manual && !keepsPage() && store.state.following === agent && store.state.agents.some((a) => a.id === agent && !a.stopped))
    return show()
  if (!manual && target.kind === 'focus' && target.recommend && (store.state.agentSending || store.state.agentPrompts[0]?.turn === agent)) {
    // The suggestion precedes the receipt. Let follow land the choice without flashing a second invitation.
    // If the person takes over first, leave the way there until they use it or focus that same card themselves.
    const node = target.nodes[0]!
    const selected = store.state.selected.has(node)
    let hint: number | undefined
    const retire = () => {
      off()
      if (hint !== undefined) dismiss(hint)
    }
    const update = () => {
      const s = store.state
      if (!current() || !holds(s, 'edit')) return retire()
      if (s.agentSending) return
      if (s.agentPrompts[0]?.turn !== agent) return retire()
      if (s.showNode === node || (!selected && s.selected.size === 1 && s.selected.has(node))) return retire()
      if (s.canvasHint?.kind === 'focus' && s.canvasHint.nodes.length === 1 && s.canvasHint.nodes[0] === node) return retire()
      if (s.followPrompt?.turn === agent) {
        if (s.agent?.receipts.some((r) => r.turn === agent && r.client === client)) retire()
        return
      }
      if (hint !== undefined) return
      hint = suggest(() => {
        hint = undefined
        off()
      })
      if (document.visibilityState === 'hidden') keep(hint)
    }
    const off = store.subscribe(update)
    update()
    return retire
  }
  const hint = suggest()
  if (manual || document.visibilityState === 'hidden') keep(hint)
}

/** The corner stays mounted over every workspace, the project list and settings. */
export function usePageHints(store: Store, importRecipes: () => void): void {
  useEffect(() => {
    let retire: (() => void) | undefined
    const off = api.on('view', (command) => {
      const next = offer(store, command, importRecipes)
      if (!next) return
      retire?.()
      retire = next
    })
    return () => {
      off()
      retire?.()
    }
  }, [store, importRecipes])
}
