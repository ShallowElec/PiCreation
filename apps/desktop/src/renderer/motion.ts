/**
 * How long each animation runs, from the user's motion preferences: one speed for everything, and animations turned
 * off one by one. Everything that moves asks here, so a preference reaches every animation at once.
 */
import type { AnimationId, Preferences } from '@picreation/kernel/shared/api'

let preferences: Pick<Preferences, 'motion' | 'still'> = { motion: 'system', still: [] }

export function setMotion(next: Pick<Preferences, 'motion' | 'still'>): void {
  preferences = next
}

const SPEED = { slow: 1.6, normal: 1, fast: 0.6 } as const

/** Whether nothing should move: motion turned off, or left to a system that asks for less. */
export function motionOff(): boolean {
  const { motion } = preferences
  return motion === 'off' || (motion === 'system' && matchMedia('(prefers-reduced-motion: reduce)').matches)
}

/** How long `animation`, designed to take `ms`, takes now: 0 when it should not move at all. */
export function duration(animation: AnimationId, ms: number): number {
  const { motion, still } = preferences
  if (still.includes(animation) || motionOff() || motion === 'off') return 0
  return motion === 'system' ? ms : ms * SPEED[motion]
}
