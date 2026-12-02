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

  it.each<[string, object]>([
    ['a mark', { marks: ['../main.py'] }],
    ['a models folder', { marks: ['main.py'], models: ['/etc'] }],
    ['a config file', { marks: ['main.py'], configs: [{ file: '../../.ssh/config', format: 'extra-model-paths' }] }],
    ['a place', { marks: ['main.py'], places: [{ path: '/opt/tool' }] }],
    ['nested folder, the folder it is nested in', { marks: ['main.py'], nested: ['..'] }],
    ['nested folder, the install itself', { marks: ['main.py'], nested: ['.'] }],
    ...['../../..', '/etc', 'C:\\Windows', 'models/../..'].map((below): [string, object] => [
      `folder below a flag, ${below}`,
      { marks: ['launch.py'], configs: [{ file: 'webui-user.sh', format: 'commandline-args', keys: { 'ckpt-dir': below } }] },
    ]),
    [
      'folder below a JSON key',
      { marks: ['config.json'], configs: [{ file: 'config.json', format: 'json', keys: { basePath: '../..' } }] },
    ],
  ])('refuses an install whose %s is not where it may be', (_, installs) => {
    expect(declaring({ installs })).toBe(false)
  })

  it('accepts a tool found only by its install', () => {
    expect(declaring({ installs: { marks: ['main.py'], places: [{ path: '$TOOL_HOME' }], models: ['models'] } })).toBe(true)
  })

  it('accepts a folder below a flag that is the flag’s folder itself or one inside it', () => {
    const keys = { 'ckpt-dir': '', 'data-dir': 'models', 'models-dir': 'models/Stable-diffusion' }
    expect(declaring({ installs: { marks: ['launch.py'], configs: [{ file: 'webui-user.sh', format: 'commandline-args', keys }] } })).toBe(
      true,
    )
  })
})
