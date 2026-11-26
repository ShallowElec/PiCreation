import { describe, expect, it } from 'vitest'
import { addedCapabilities, allowsHost, capabilityLines, type Capabilities } from './capabilities'

const R = '理由'
const net = (...hosts: string[]): Capabilities => ({ net: { hosts, reason: R } })

describe('allowsHost', () => {
  it.each([
    [['api.example.com'], 'api.example.com', true],
    [['api.example.com'], 'example.com', false],
    [['api.example.com'], 'x.api.example.com', false],
    [['*.example.com'], 'example.com', true],
    [['*.example.com'], 'a.b.example.com', true],
    [['*.example.com'], 'badexample.com', false],
    [['*.example.com'], '*.a.example.com', true],
    [['a.example.com'], '*.example.com', false],
    [['*.a.example.com'], '*.example.com', false],
    [['loopback'], 'localhost', true],
    [['loopback'], '127.0.0.1', true],
    [['loopback'], '[::1]', true],
    [['loopback'], 'localhost.example.com', false],
    [['loopback'], '128.0.0.1', false],
    [['*'], 'anything.example', true],
    [['*'], '*.example.com', true],
    [['*.example.com'], '*', false],
    [[], 'example.com', false],
  ])('%j allows %s: %s', (hosts, wanted, allowed) => {
    expect(allowsHost(hosts, wanted)).toBe(allowed)
  })
})

describe('addedCapabilities', () => {
  it.each<[string, Capabilities, Capabilities, Capabilities]>([
    ['a new key', {}, { process: { reason: R } }, { process: { reason: R } }],
    ['a new host', net('a.com'), net('a.com', 'b.com'), net('b.com')],
    ['a host widened to its subdomains', net('a.com'), net('*.a.com'), net('*.a.com')],
    ['any host', net('loopback'), net('*'), net('*')],
    [
      'a new folder',
      { fs: { read: ['models'], reason: R } },
      { fs: { read: ['models', 'tool-folders'], reason: R } },
      { fs: { read: ['tool-folders'], reason: R } },
    ],
    [
      'read becoming write',
      { project: { access: 'read', reason: R } },
      { project: { access: 'write', reason: R } },
      { project: { access: 'write', reason: R } },
    ],
    [
      'a new variable',
      { env: { names: ['A'], reason: R } },
      { env: { names: ['A', 'B'], reason: R } },
      { env: { names: ['B'], reason: R } },
    ],
    ['page modules', net('a.com'), { ...net('a.com'), ui: { reason: R } }, { ui: { reason: R } }],
  ])('reports %s as growth', (_, old, next, added) => {
    expect(addedCapabilities(old, next)).toEqual(added)
  })

  it.each<[string, Capabilities, Capabilities]>([
    ['a key dropped', { process: { reason: R }, spend: { reason: R } }, { process: { reason: R } }],
    ['subdomains narrowed to one host', net('*.a.com'), net('x.a.com')],
    ['any host narrowed', net('*'), net('loopback', 'a.com')],
    ['write becoming read', { project: { access: 'write', reason: R } }, { project: { access: 'read', reason: R } }],
    ['a folder dropped', { fs: { read: ['models', 'tool-folders'], reason: R } }, { fs: { read: ['models'], reason: R } }],
    ['a variable named in other case', { env: { names: ['moss_server'], reason: R } }, { env: { names: ['MOSS_SERVER'], reason: R } }],
    ['only a reason changed', { spend: { reason: R } }, { spend: { reason: '新的理由' } }],
  ])('reports nothing for %s', (_, old, next) => {
    expect(addedCapabilities(old, next)).toEqual({})
  })
})

describe('capabilityLines', () => {
  it('names what each capability allows, with the plugin’s reason, in a fixed order', () => {
    const lines = capabilityLines({
      ui: { reason: '设置界面' },
      net: { hosts: ['api.example.com', '*.example.net', 'loopback', '*'], reason: '调用接口' },
      fs: { read: ['models', 'tool-folders'], reason: '读取模型' },
    })
    expect(lines).toEqual([
      { key: 'net', text: '访问网络：api.example.com、example.net 及其子域名、本机、任意主机', reason: '调用接口' },
      { key: 'fs', text: '读取模型库、其他工具的模型文件夹', reason: '读取模型' },
      { key: 'ui', text: '在应用页面里运行界面代码，拥有与应用相同的权限', reason: '设置界面' },
    ])
  })
})
