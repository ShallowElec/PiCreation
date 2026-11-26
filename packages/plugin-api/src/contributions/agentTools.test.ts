import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { agentTools } from './agentTools'

const tool = {
  name: 'remove_background',
  title: '去背景',
  description: 'Cuts the subject of each picture out.',
  effect: 'run',
  input: { type: 'object', properties: { items: { type: 'array', items: { type: 'string', 'x-picreation-handle': 'p' } } } },
}

describe('agentTools', () => {
  it('accepts a tool with an object input', () => {
    expect(agentTools.schema.safeParse([tool]).success).toBe(true)
  })

  it.each<[string, unknown[], string]>([
    ['a name that is not snake_case', [{ ...tool, name: 'Remove-Background' }], 'lower case letters'],
    ['a name too short to say what it does', [{ ...tool, name: 'rb' }], 'lower case letters'],
    ['an effect outside the four', [{ ...tool, effect: 'admin' }], 'effect'],
    ['an input that is not an object', [{ ...tool, input: { type: 'string' } }], 'takes an object'],
    [
      'an input the app cannot check arguments against',
      [{ ...tool, input: { type: 'object', properties: { a: { type: 'string', pattern: '(' } } } }],
      'cannot check arguments',
    ],
    ['two tools of one name', [tool, tool], 'a name of its own'],
    ['a misspelt field, which would be left out unseen', [{ ...tool, inputs: { type: 'object' } }], 'inputs'],
  ])('rejects %s and says why', (_, tools, reason) => {
    const result = agentTools.schema.safeParse(tools)
    expect(result.success).toBe(false)
    expect(z.prettifyError(result.error ?? new z.ZodError([]))).toContain(reason)
  })
})
