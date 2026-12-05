import { expect, it } from 'vitest'
import { CALLS, EVENTS } from './api'
import { SCOPES } from './auth'

// A scope no token holds, such as `manage` read back from before it was split, would close a call to everyone.
it.each([...Object.entries(CALLS), ...Object.entries(EVENTS).map(([name, e]) => [`channel ${name}`, e] as const)])(
  '%s needs only scopes a token can hold',
  (_, { scope }) => {
    for (const needed of typeof scope === 'string' ? [scope] : scope) expect(SCOPES).toContain(needed)
  },
)
