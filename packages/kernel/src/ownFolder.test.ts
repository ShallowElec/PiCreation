import { describe, expect, it } from 'vitest'
import { ownFolder, shownEvent, shownResult } from './ownFolder'
import { ROLES } from './shared/auth'

const member = ownFolder({ root: '/r/people/a', granted: ['/r/people/b/projects/海报'], scopes: [...ROLES.member] })

const said = "EACCES: permission denied, open '/r/people/a/projects/x/project.json' (not /r/people/ab, nor /r/people/b/projects/海报/y)"
const shown = "EACCES: permission denied, open './projects/x/project.json' (not /r/people/ab, nor ../b/projects/海报/y)"

describe('a member’s event stream', () => {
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

describe('a member’s session', () => {
  it('names the paths of their folders in the failed save and runs it quotes from their own folder, as their stream does', () => {
    const session = {
      project: { dir: '/r/people/a/projects/x' },
      app: { projects: '/r/people/a/projects' },
      principal: {},
      saved: { state: 'failed', reason: said },
      runs: [{ node: 'n', state: 'failed', kind: 'generate', message: said }],
    }
    expect(member && shownResult(member, 'session', session)).toMatchObject({
      saved: { reason: shown },
      runs: [{ message: shown }],
    })
  })
})
