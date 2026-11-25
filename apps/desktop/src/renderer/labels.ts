/** How the backend's words are shown. */
import type { Cost } from '@picreation/plugin-api'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import type { Role } from '@picreation/kernel/shared/image'

const tiers: Record<string, string> = { reference: '精确', high: '高', turbo: '极速' }
export const tierName = (tier: string): string => tiers[tier] ?? tier

export const loraName = (backend: BackendInfo, id: string): string => backend.loras.find((l) => l.id === id)?.name ?? id

/** An amount as the user reads it: ¥0.50, US$0.04, or `120 credits` for a provider's own unit. */
export const money = ({ amount, currency }: Cost): string =>
  /^[A-Z]{3}$/.test(currency)
    ? new Intl.NumberFormat('zh-CN', { style: 'currency', currency, maximumFractionDigits: amount < 1 ? 3 : 2 }).format(amount)
    : `${Number(amount.toFixed(3))} ${currency}`

/** The core's command titles, as the undo menu shows them. */
const steps: Record<string, string> = {
  'Add node': '添加图',
  'Move nodes': '移动',
  'Change parameters': '修改',
  'Change recipe': '修改配方',
  'Delete nodes': '删除',
  Connect: '连线',
  Disconnect: '断开连线',
  Paste: '粘贴',
  Reconnect: '改接连线',
  'Change edit steps': '修改编辑步骤',
  Like: '标记喜欢',
}
export const stepName = (title: string): string => steps[title] ?? title

/** ⌘ on a Mac, Ctrl elsewhere, for shortcut hints. */
export const MOD = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'

/** Each role's colour, as an oklch hue: the sockets a line lands on and the lines themselves wear it. */
export const roleHue: Record<Role, number> = { reference: 265, init: 40, control: 165, first: 330, last: 95 }
