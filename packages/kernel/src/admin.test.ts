import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { acceptsAdmin, adminSecret, publishAdmin, tokensCommand } from './admin'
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

describe('the tokens CLI', () => {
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
    unpublish = await publishAdmin(data, server.port, secret)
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
    expect(((await res.json()) as Session).principal).toEqual({ name: '平板', kind: 'person', scopes })
  })
})
