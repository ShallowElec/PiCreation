import { afterEach } from 'vitest'
import type * as Unsaved from './unsaved'

const forget: (() => void)[] = []
afterEach(() => {
  for (const entry of forget.splice(0)) entry()
})

/**
 * `unsaved.ts` for a file of tests that each open a page of their own: it forgets what a test's page registered or could
 * not store, which lasts as long as a real page, so that the next has nothing of it to save. To be mocked with.
 */
export const forgetful = (unsaved: typeof Unsaved): typeof Unsaved => ({
  ...unsaved,
  register: (entry) => {
    const drop = unsaved.register(entry)
    forget.push(drop)
    return drop
  },
  endsInEdit: (...args) => {
    forget.push(unsaved.dropFiles)
    return unsaved.endsInEdit(...args)
  },
})
