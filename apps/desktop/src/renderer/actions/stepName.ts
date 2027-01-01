import { PIA } from '@picreation/kernel/shared/agent'

const UNDONE = `撤销：${PIA}`

/**
 * An undo step as a button, a notice or a refusal names it: 「修改」, or of a turn of 小派's whose it is, 小派的「加了 3 张图」.
 * The step that took such a turn back is 「撤销小派的『加了 3 张图』」.
 */
export const stepName = (label: string): string =>
  label.startsWith(UNDONE)
    ? `「撤销小派的『${label.slice(UNDONE.length)}』」`
    : label.startsWith(PIA)
      ? `小派的「${label.slice(PIA.length)}」`
      : `「${label}」`
