/**
 * The shell's `security` calls: remote access, pairing and agent tokens, each answered through the kernel's admin
 * channel. The page asks for them, and plugin code runs in the page, so every call that lets more in first asks the
 * user in a native dialog, which no script can answer. Turning remote access off, which only takes access away, asks
 * nothing.
 */
import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import type { ADMIN_CALLS, RemoteSettings } from '@picreation/kernel/shared/admin'
import { ROLES, type Scope } from '@picreation/kernel/shared/auth'
import type { ClientCalls } from '@picreation/kernel/shared/rpc'
import type { PairRequest, Shell } from '../shared/shell'

export type AdminCalls = ClientCalls<typeof ADMIN_CALLS>

/** Calls the admin channel of the kernel this shell started. */
type Admin = <N extends keyof AdminCalls>(name: N, ...args: Parameters<AdminCalls[N]>) => ReturnType<AdminCalls[N]>

const DAY_MS = 24 * 60 * 60 * 1000

const SCOPE_WORDS: Record<Scope, string> = {
  view: '查看画布',
  edit: '修改画布',
  run: '生成图片（可能产生费用）',
  manage: '管理应用、插件和这台电脑上的文件',
  sites: '从模型网站发送下载',
}

const ROLE_WORDS = { editor: '可编辑', viewer: '只读' } as const

/** The days a token works, as ms; a count that is not a whole number of days is refused before anything is asked. */
function ttlMs(days: number | null): number | null {
  if (days === null) return null
  if (!Number.isInteger(days) || days <= 0) throw new Error('有效期需为正整数天，或永久')
  return days * DAY_MS
}

const lasting = (days: number | null) => (days === null ? '永久有效，直到撤销' : `${days} 天内有效`)

/** The scopes in words; the page may send anything, so an unknown one is refused before anything is asked. */
function allowed(scopes: readonly Scope[]): string {
  if (!scopes.length || !scopes.every((s) => Object.hasOwn(SCOPE_WORDS, s))) throw new Error('权限不明，未作任何更改')
  return scopes.map((s) => SCOPE_WORDS[s]).join('、')
}

/** Whether `change` lets more in than `now`: turning remote access on, or moving it or changing its certificate while on. */
function widens(now: RemoteSettings, change: Partial<RemoteSettings>): boolean {
  const next = { ...now, ...change }
  if (!next.enabled) return false
  return (
    !now.enabled || next.host !== now.host || next.port !== now.port || next.tls?.cert !== now.tls?.cert || next.tls?.key !== now.tls?.key
  )
}

/** Where the network is served, in words. */
const where = ({ host, port }: RemoteSettings) =>
  host === '0.0.0.0' || host === '::' ? `这台电脑所有网络地址的 ${port} 端口` : `${host} 的 ${port} 端口`

/** The shell's `security` calls, answered through `admin`; the native dialogs belong to `window` while it is open. */
export function security(admin: Admin, window: () => BrowserWindow | null): Shell['security'] {
  const confirm = async (message: string, detail: string) => {
    const box: MessageBoxOptions = { type: 'warning', message, detail, buttons: ['允许', '取消'], defaultId: 1, cancelId: 1, noLink: true }
    const parent = window()
    const { response } = parent ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
    return response === 0
  }
  return {
    remote: () => admin('remote.get'),
    async setRemote(change) {
      const now = await admin('remote.get')
      const next = { ...now, ...change }
      if (widens(now, change)) {
        const detail = [
          `将在${where(next)}上提供访问${next.tls ? '（HTTPS）' : ''}。其他设备需要输入在这里生成的配对码才能进入。`,
          ...(next.tls ? [] : ['连接未加密，同一网络中的其他人可能看到传输的内容。可以添加证书，或通过 Tailscale 访问。']),
        ].join('\n\n')
        if (!(await confirm('允许其他设备访问 PiCreation？', detail))) return now
      }
      // `enabled` always goes along: a listener that failed to open shows as off, and the kernel would open it again
      // on any other change without the user having been asked.
      return admin('remote.set', { ...change, enabled: next.enabled })
    },
    async pair({ ttlDays, ...who }: PairRequest) {
      const ms = ttlMs(ttlDays)
      if ('role' in who && !Object.hasOwn(ROLE_WORDS, who.role)) throw new Error('配对的权限只能是可编辑或只读')
      const what = 'role' in who ? `${ROLE_WORDS[who.role]}，可以${allowed(ROLES[who.role])}` : `可以${allowed(who.scopes)}`
      const detail = `配对码五分钟内有效，只能使用一次。用它连接的设备${what}，${lasting(ttlDays)}。`
      if (!(await confirm('允许一台新设备连接？', detail))) return null
      return admin('pair.start', { ...who, ttlMs: ms })
    },
    async createToken({ ttlDays, ...request }) {
      const ms = ttlMs(ttlDays)
      const detail = `持有令牌的程序可以${allowed(request.scopes)}，${lasting(ttlDays)}。令牌只显示这一次。`
      if (!(await confirm(`为「${request.name}」创建 Agent 令牌？`, detail))) return null
      const { token } = await admin('tokens.create', { ...request, kind: 'agent', ttlMs: ms })
      return { token }
    },
  }
}
