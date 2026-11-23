/** How the backend's words are shown. */
import type { BackendInfo } from '../shared/api'

const tiers: Record<string, string> = { reference: '精确', high: '高', turbo: '极速' }
export const tierName = (tier: string): string => tiers[tier] ?? tier

export const modelName = (backend: BackendInfo, id: string): string => backend.models.find((m) => m.id === id)?.name ?? id
export const loraName = (backend: BackendInfo, id: string): string => backend.loras.find((l) => l.id === id)?.name ?? id

/** The core's command titles, as the undo menu shows them. */
const steps: Record<string, string> = {
  'Add node': '添加图',
  'Move nodes': '移动',
  'Change parameters': '修改',
  'Change recipe': '修改配方',
  'Delete nodes': '删除',
  Connect: '连线',
  Disconnect: '断开连线',
}
export const stepName = (title: string): string => steps[title] ?? title

/** ⌘ on a Mac, Ctrl elsewhere, for shortcut hints. */
export const MOD = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'
