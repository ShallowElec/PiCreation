/**
 * Each kind of surface has its own way in and out, so nothing ever just appears.
 * `closed` is the keyframe a surface comes from and goes back to (opacity 0 is implied).
 */

export type MotionName = 'page' | 'fade' | 'flyout' | 'dialog' | 'sheet' | 'toast'

export interface MotionSpec {
  closed: Keyframe
  enter: { duration: number; easing: string; delay?: number }
  exit: { duration: number; easing: string }
  /** Specks gather before it appears and it breaks into specks as it leaves. Reserved for moments that matter. */
  specks?: boolean
}

const drift = 'cubic-bezier(.22,.8,.24,1)'
const exit = 'cubic-bezier(.4,0,1,1)'

export const motion: Record<MotionName, MotionSpec> = {
  // A new screen rises a little; the old one is already gone, so nothing overlaps.
  page: { closed: { transform: 'translateY(10px)' }, enter: { duration: 380, easing: drift }, exit: { duration: 200, easing: exit } },
  fade: { closed: {}, enter: { duration: 240, easing: drift }, exit: { duration: 160, easing: exit } },
  // Menus unfold downward from their trigger and fold back into it.
  flyout: {
    closed: { transform: 'translateY(-4px)', clipPath: 'inset(0 0 100% 0 round 12px)' },
    enter: { duration: 300, easing: drift },
    exit: { duration: 150, easing: exit },
  },
  // The panel comes into focus as it rises; on the way out it loses focus and sinks.
  dialog: {
    closed: { transform: 'translateY(14px) scale(0.95)', filter: 'blur(8px)' },
    enter: { duration: 380, easing: drift },
    exit: { duration: 190, easing: exit },
  },
  // Side sheets slide in from their edge.
  sheet: { closed: { transform: 'translateX(28px)' }, enter: { duration: 400, easing: drift }, exit: { duration: 220, easing: exit } },
  // Notifications gather out of specks and leave as specks.
  toast: {
    closed: { transform: 'translateY(-8px) scale(0.97)', filter: 'blur(6px)' },
    enter: { duration: 460, easing: drift, delay: 300 },
    exit: { duration: 380, easing: exit },
    specks: true,
  },
}
