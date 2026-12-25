import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { call, KernelError, parseArgs } from './rpc'

describe('parseArgs', () => {
  const def = call('view', z.string(), z.int().optional()).returns({ plumbing: 'a test' })
  const outcome = (args: unknown[]) => {
    try {
      parseArgs(def, args)
      return 'taken'
    } catch (error) {
      return error instanceof KernelError ? error.code : error
    }
  }

  it.each([
    ['a missing optional last argument', ['a'], 'taken'],
    ['every argument', ['a', 1], 'taken'],
    ['one argument too many', ['a', 1, 2], 'invalid'],
  ])('takes %s only when the call declares it', (_, args, expected) => {
    expect(outcome(args)).toBe(expected)
  })
})
