import { describe, expect, it } from 'vitest'
import { toolFolders } from './toolFolders'

const declaring = (tool: object) => toolFolders.schema.safeParse([{ id: 'tool', name: 'Tool', tool: 'Tool', ...tool }]).success

describe('toolFolders', () => {
  it.each([
    ['the root', '/etc'],
    ['a drive', 'C:\\Windows'],
    ['the working folder', 'models'],
    ['another user’s home folder', '~root/models'],
    ['the home folder and climbs out of it', '~/../../etc'],
    ['a variable and climbs out of its folder', '$HOME/../../etc'],
  ])('refuses a folder that starts at %s', (_, path) => {
    expect(declaring({ folders: [{ path, holds: ['model'] }] })).toBe(false)
  })

  it.each([
    ['a mark', { marks: ['../main.py'] }],
    ['a models folder', { marks: ['main.py'], models: ['/etc'] }],
    ['a config file', { marks: ['main.py'], configs: [{ file: '../../.ssh/config', format: 'extra-model-paths' }] }],
    ['a place', { marks: ['main.py'], places: [{ path: '/opt/tool' }] }],
  ])('refuses an install whose %s is not where it may be', (_, installs) => {
    expect(declaring({ installs })).toBe(false)
  })

  it('accepts a tool found only by its install', () => {
    expect(declaring({ installs: { marks: ['main.py'], places: [{ path: '$TOOL_HOME' }], models: ['models'] } })).toBe(true)
  })
})
