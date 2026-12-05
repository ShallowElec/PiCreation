import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OWNER_INVITE, startGateway, type Gateway } from './serve'

let root = ''
let printed: string[] = []
const running: Gateway[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-gateway-'))
  printed = []
})
afterEach(async () => {
  for (const gateway of running.splice(0)) await gateway.close()
  await rm(root, { recursive: true, force: true })
})

async function start(newOwnerInvite = false): Promise<Gateway> {
  const gateway = await startGateway({
    root,
    host: '127.0.0.1',
    port: 0,
    name: '测试服务器',
    ownerName: '阿明',
    newOwnerInvite,
    print: (line) => printed.push(line),
    log: () => undefined,
  })
  running.push(gateway)
  return gateway
}

async function stop(gateway: Gateway): Promise<void> {
  running.splice(running.indexOf(gateway), 1)
  await gateway.close()
}

/** The owner's invite as `owner-invite.txt` gives it: the link and the code. */
async function ownerInvite(): Promise<{ link: string; code: string }> {
  const text = await readFile(join(root, OWNER_INVITE), 'utf8')
  return { link: /链接\s+(\S+)/.exec(text)![1]!, code: /验证码\s+(\d{6})/.exec(text)![1]! }
}

/** Posts the invite page's form, as a browser on the gateway's page does. */
const redeem = (link: string, code: string, headers: Record<string, string> = { origin: new URL(link).origin }) =>
  fetch(link, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', ...headers },
    body: new URLSearchParams([...[...code].map((digit) => ['code', digit]), ['name', '书房的电脑']]),
  })

const accounts = async () => (JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8')) as { accounts: unknown[] }).accounts

describe('the gateway', () => {
  it('answers /hello without a device', async () => {
    const { url } = await start()
    expect(await (await fetch(new URL('hello', url))).json()).toMatchObject({ server: true, name: '测试服务器' })
  })

  it('makes the owner and an invite on its first start, and neither when started again', async () => {
    await stop(await start())
    const first = await readFile(join(root, OWNER_INVITE), 'utf8')
    expect(printed.join('\n')).toContain((await ownerInvite()).code)
    printed = []
    await start()
    expect(await readFile(join(root, OWNER_INVITE), 'utf8')).toBe(first)
    expect(printed.join('\n')).not.toContain('验证码')
    expect(await accounts()).toHaveLength(1)
  })

  it("lets the owner's invite in once, with the cookie that signs the device in", async () => {
    const { url } = await start()
    const { link, code } = await ownerInvite()
    const answer = await redeem(link, code)
    expect(answer.status).toBe(303)
    const cookie = answer.headers.get('set-cookie')!
    expect(cookie).toMatch(/^picreation=pd_[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=34560000$/)
    const home = await fetch(url, { headers: { cookie: cookie.split(';')[0]!, accept: 'text/html' } })
    expect(await home.text()).toContain('已登录')
    expect((await redeem(link, code)).status).toBe(404)
  })

  it('voids an invite at the fifth wrong code', async () => {
    await start()
    const { link, code } = await ownerInvite()
    const wrong = code === '000000' ? '111111' : '000000'
    const statuses = []
    for (let i = 0; i < 5; i++) statuses.push((await redeem(link, wrong)).status)
    expect(statuses).toEqual([400, 400, 400, 400, 404])
    expect((await redeem(link, code)).status).toBe(404)
  })

  it('voids the earlier owner invite when started with --new-owner-invite', async () => {
    await stop(await start())
    const earlier = await ownerInvite()
    const { url } = await start(true)
    const fresh = await ownerInvite()
    // The earlier gateway listened on another port.
    const earlierLink = new URL(new URL(earlier.link).pathname, url).href
    expect(earlierLink).not.toBe(fresh.link)
    expect((await redeem(earlierLink, earlier.code)).status).toBe(404)
    expect((await redeem(fresh.link, fresh.code)).status).toBe(303)
  })

  it('gives a program its token as JSON, and keeps only its hash', async () => {
    const { url } = await start()
    const { link, code } = await ownerInvite()
    const answer = await fetch(link, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-picreation-client': 'desktop' },
      body: JSON.stringify({ code, name: '笔记本', kind: 'desktop' }),
    })
    const { token, account } = (await answer.json()) as { token: string; account: { name: string; role: string } }
    expect(account).toMatchObject({ name: '阿明', role: 'owner' })
    expect((await fetch(url, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200)
    const kept = await readFile(join(root, 'devices.json'), 'utf8')
    expect(kept).toContain('"kind": "desktop"')
    expect(kept).not.toContain(token.split('_')[2])
  })

  it.each([
    ['no origin', {}],
    ['another site', { origin: 'https://example.com' }],
  ])('refuses a POST with %s and no client header', async (_, headers: Record<string, string>) => {
    await start()
    const { link, code } = await ownerInvite()
    expect((await redeem(link, code, headers)).status).toBe(403)
    expect((await redeem(link, code, { 'x-picreation-client': 'tab' })).status).toBe(303)
  })

  it('lets an address try 10 codes a minute', async () => {
    const { url } = await start()
    const unknown = new URL(`i/${'0'.repeat(32)}`, url).href
    const statuses = []
    for (let i = 0; i < 11; i++) statuses.push((await redeem(unknown, '123456')).status)
    expect(statuses).toEqual([...Array<number>(10).fill(404), 429])
  })

  it('never makes an account for a browser at / without a device', async () => {
    const { url } = await start()
    for (const cookie of ['', 'picreation=pd_0123456789abcdef_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'])
      expect((await fetch(url, { headers: { cookie, accept: 'text/html' } })).status).toBe(401)
    expect(await accounts()).toHaveLength(1)
  })
})
