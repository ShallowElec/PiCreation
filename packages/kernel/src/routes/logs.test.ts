import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Logs } from '../logs'
import type { KernelParts } from '../parts'
import { logsCalls } from '../shared/calls/logs'
import { bindCalls } from '.'
import { logsRoutes } from './logs'

beforeEach(() => {
  // Every line also goes to the kernel's console, which would only fill the test output.
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

it.each<[string, unknown[], { line: [string, string]; unseen: number }]>([
  ['is an error, counted as new', ['mount canvas.world.nodes', 'boom'], { line: ['error', 'mount canvas.world.nodes: boom'], unseen: 1 }],
  [
    'the page marks a warning is kept without counting as new',
    ['toast', 'Failed to fetch', 'warn'],
    { line: ['warn', 'toast: Failed to fetch'], unseen: 0 },
  ],
])('a line of the page’s own in the log %s', async (_, args, expected) => {
  const logs = new Logs(() => {})
  const { dispatch } = bindCalls(logsCalls, logsRoutes({ logs } as unknown as KernelParts))
  await dispatch('logPageError', args, {})
  const { entries, unseen } = logs.state()
  expect({ lines: entries.map((e) => [e.level, e.message]), unseen }).toEqual({ lines: [expected.line], unseen: expected.unseen })
})
