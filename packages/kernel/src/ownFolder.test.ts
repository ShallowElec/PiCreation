import { describe, expect, it } from 'vitest'
import { ownFolder, shownEvent } from './ownFolder'
import { ROLES } from './shared/auth'

const member = ownFolder({ root: '/r/people/a', granted: ['/r/people/b/projects/海报'], scopes: [...ROLES.member] })

describe('a member’s event stream', () => {
  const said = "EACCES: permission denied, open '/r/people/a/projects/x/project.json' (not /r/people/ab, nor /r/people/b/projects/海报/y)"
  const shown = "EACCES: permission denied, open './projects/x/project.json' (not /r/people/ab, nor ../b/projects/海报/y)"

  it.each([
    ['a problem of the kernel’s', 'error' as const, said, shown],
    ['a failed save', 'save' as const, { state: 'failed', reason: said }, { state: 'failed', reason: shown }],
    [
      'a failed run',
      'runs' as const,
      [{ node: 'n', state: 'failed', kind: 'generate', message: said }],
      [{ node: 'n', state: 'failed', kind: 'generate', message: shown }],
    ],
  ])('names the paths of their folders in %s from their own folder', (_, channel, payload, expected) => {
    expect(member && shownEvent(member, channel, payload as never)).toEqual(expected)
  })
})
