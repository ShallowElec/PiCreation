import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { acceptsAdmin, adminSecret, pairCommand, publishAdmin, tokensCommand } from './admin'
import { serve, type Server } from './http'
import { createKernel, type Kernel } from './kernel'
import type { Session } from './shared/api'

it.each([
  ['127.0.0.1', 'Admin s3cret', true],
  ['::1', 'Admin s3cret', true],
  ['::ffff:127.0.0.1', 'Admin s3cret', true],
  ['192.168.1.20', 'Admin s3cret', false],
  ['::ffff:10.0.0.2', 'Admin s3cret', false],
  ['fe80::1', 'Admin s3cret', false],
  [undefined, 'Admin s3cret', false],
  ['127.0.0.1', 'Admin wrong', false],
  ['127.0.0.1', 'Bearer s3cret', false],
  ['127.0.0.1', undefined, false],
])('accepts the admin channel only from loopback with the secret: %s with %s', (peer, authorization, accepted) => {
  expect(acceptsAdmin(peer, authorization, 's3cret')).toBe(accepted)
})

describe('the tokens and pair CLI', () => {
  let dir = ''
  let kernel: Kernel
  let server: Server
  let unpublish: () => Promise<void>

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-admin-'))
    const data = join(dir, 'data')
    kernel = await createKernel({ dataDir: data, projectsDir: join(dir, 'projects'), version: '1.0.0' })
    const secret = adminSecret()
    server = await serve(kernel, { host: '127.0.0.1', port: 0, adminSecret: secret })
    unpublish = await publishAdmin(data, server.port, false, secret)
  })

  afterAll(async () => {
    await unpublish()
    await server.close()
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  it.each([
    ['editor', ['view', 'edit', 'run']],
    ['viewer', ['view']],
  ])('creates a token through the admin channel of a running kernel: an %s gets its preset scopes', async (role, scopes) => {
    const printed: string[] = []
    await tokensCommand(['create', '--data', join(dir, 'data'), '--name', '平板', '--role', role, '--expires', '7d'], (line) =>
      printed.push(line),
    )
    expect(printed).toHaveLength(1)
    const res = await fetch(`http://127.0.0.1:${server.port}/rpc/session`, {
      method: 'POST',
      headers: { authorization: `Bearer ${printed[0]}` },
      body: '[]',
    })
    expect(((await res.json()) as Session).principal).toEqual({ id: expect.any(String), name: '平板', kind: 'person', scopes })
  })

  it('creates an agent’s token, with the tier and allowance asked, that opens /mcp', async () => {
    const printed: string[] = []
    const flags = ['--kind', 'agent', '--scopes', 'view,edit', '--allowance', '5CNY', '--expires', 'never']
    await tokensCommand(['create', '--data', join(dir, 'data'), '--name', 'Claude', ...flags], (line) => printed.push(line))
    expect(kernel.authenticate(printed[0]!)).toMatchObject({
      kind: 'agent',
      scopes: ['view', 'edit'],
      limits: { allowance: { amount: 5, currency: 'CNY' } },
    })
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${printed[0]}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(res.status).toBe(200)
  })

  it.each([
    ['a role beside the kind', ['--role', 'editor', '--scopes', 'view']],
    ['scopes of no tier', ['--scopes', 'edit']],
    ['an allowance with no currency', ['--scopes', 'view', '--allowance', '5']],
  ])('refuses to make an agent’s token with %s', async (_, flags) => {
    const argv = ['create', '--data', join(dir, 'data'), '--name', 'Claude', '--kind', 'agent', '--expires', '1d', ...flags]
    await expect(tokensCommand(argv, () => undefined)).rejects.toThrow(/tokens create --data|--allowance takes/)
  })

  it('prints a pairing code that a browser redeems for a device with the scopes asked', async () => {
    const printed: string[] = []
    await pairCommand(['--data', join(dir, 'data'), '--scopes', 'sites', '--expires', 'never'], (line) => printed.push(line))
    // Remote access is off, so there is no address of the network to print.
    expect(printed).toEqual([expect.stringMatching(/^\d{6}$/)])
    const form = new URLSearchParams({ code: printed[0]!, name: '浏览器扩展' })
    const res = await fetch(`http://127.0.0.1:${server.port}/pair`, { method: 'POST', body: form, redirect: 'manual' })
    expect(res.status).toBe(303)
    expect(await kernel.devices()).toContainEqual(expect.objectContaining({ name: '浏览器扩展', kind: 'device', scopes: ['sites'] }))
  })

  it('reaches the admin channel of a kernel that serves HTTPS', async () => {
    const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/tls/${name}`, import.meta.url))
    const secret = adminSecret()
    const secure = await serve(kernel, {
      host: '127.0.0.1',
      port: 0,
      adminSecret: secret,
      tls: { cert: fixture('cert.pem'), key: fixture('key.pem') },
    })
    const data = join(dir, 'secure')
    await mkdir(data)
    const unpublishSecure = await publishAdmin(data, secure.port, true, secret)
    try {
      const printed: string[] = []
      await tokensCommand(['create', '--data', data, '--name', '远程', '--role', 'viewer', '--expires', '1d'], (line) => printed.push(line))
      expect(kernel.authenticate(printed[0]!)).toMatchObject({ name: '远程', scopes: ['view'] })
    } finally {
      await unpublishSecure()
      await secure.close()
    }
  })

  it('reaches the admin channel of a kernel served under a base', async () => {
    const secret = adminSecret()
    const based = await serve({ ...kernel, base: '/p/x/' }, { host: '127.0.0.1', port: 0, adminSecret: secret })
    const data = join(dir, 'based')
    await mkdir(data)
    const unpublishBased = await publishAdmin(data, based.port, false, secret, '/p/x/')
    try {
      const printed: string[] = []
      await tokensCommand(['create', '--data', data, '--name', '项目', '--role', 'viewer', '--expires', '1d'], (line) => printed.push(line))
      expect(kernel.authenticate(printed[0]!)).toMatchObject({ name: '项目', scopes: ['view'] })
    } finally {
      await unpublishBased()
      await based.close()
    }
  })
})
