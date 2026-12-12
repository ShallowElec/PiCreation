import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { parseInvite, pinOf, protocolProblem, ServerList, verdict, withToken } from './serverList'

// A self-signed certificate; its pin, from `openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | sha256sum`.
const CERT = `-----BEGIN CERTIFICATE-----
MIIBejCCASCgAwIBAgIUMVqK8YeQGh4pnUb0JBjh5xQ+Z24wCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTEyNjE4MzE1NFoYDzIxMjYxMTAy
MTgzMTU0WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATwQgEG92sez6Zq6AbNvBV18kySUbk5hTIX6zeEu92bgrK8d42qNFcv
q8onxJBBXaOasAPXsgk1ecTKkINCNeg9o04wTDAdBgNVHQ4EFgQUy1eVtqUpZJdX
UKyjzt3dDL6PwF8wDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhv
c3SHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIhALRnxVQMQxt4Z4J3OygUdE49gKDL
7vBzAJQSy+i1BII7AiBL4wUPGZq7CfPf9vhOoxNZD6wvg35DnAA9GTdXbftFIA==
-----END CERTIFICATE-----`
const PIN = '35F9-C4DE-7819-F3D9-C589-B154-38C0-4921'
const ID = '0123456789abcdef0123456789abcdef'
const TOKEN = `pd_00112233aabbccdd_${'x'.repeat(43)}`

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

it.each([
  [
    'as the server prints it',
    `PiCreation 服务器所有者的邀请，24 小时内有效，只能用一次：\n  链接    https://203.0.113.7:47610/i/${ID}\n  验证码  042917\n  证书指纹（桌面应用核对）  ${PIN.toLowerCase()}\n  证书 SHA-256（浏览器显示）  AB:12:34:56:78:90`,
    { origin: 'https://203.0.113.7:47610', id: ID, code: '042917', spki: PIN },
  ],
  [
    'on one line, without a fingerprint',
    `https://gpu.example.com/i/${ID} 123456`,
    { origin: 'https://gpu.example.com', id: ID, code: '123456' },
  ],
  ['over this machine’s loopback', `http://127.0.0.1:52011/i/${ID}\n654321`, { origin: 'http://127.0.0.1:52011', id: ID, code: '654321' }],
  ['as a pairing: the address and a code from a signed-in device', 'https://h:1 123456', { origin: 'https://h:1', code: '123456' }],
  [
    'as a pairing with the fingerprint shown beside the code',
    `https://203.0.113.7:47610/\n配对码 042917\n证书指纹 ${PIN}`,
    { origin: 'https://203.0.113.7:47610', code: '042917', spki: PIN },
  ],
])('reads an invite pasted %s', (_, text, invite) => {
  expect(parseInvite(text)).toEqual(invite)
})

it('takes a mistyped invite link for no pairing, whose code would count against the codes waiting', () => {
  expect(() => parseInvite('https://h:1/i/0123 123456')).toThrow('没有找到邀请链接')
})

it('refuses an invite whose token would cross a network over plain HTTP', () => {
  expect(() => parseInvite(`http://203.0.113.7:47610/i/${ID} 123456`)).toThrow('https://')
})

it('pins a certificate by its key, as the server shows it', () => {
  expect(pinOf(CERT)).toBe(PIN)
})

it.each([
  ['takes the pinned certificate', PIN, PIN, 0],
  ['refuses another, whoever vouches for it', PIN, '0000-0000-0000-0000-0000-0000-0000-0000', -2],
  ['leaves an unpinned server to the system’s check', undefined, PIN, -3],
])('%s', (_, pin, presented, answer) => {
  expect(verdict(pin, presented)).toBe(answer)
})

it.each([
  ['an older server', 2, '服务器版本较旧，请让所有者更新服务器'],
  ['a gateway older than the protocol', undefined, '服务器版本较旧，请让所有者更新服务器'],
  ['a newer server', 4, '应用版本较旧，请更新应用'],
])('says which to update for %s', (_, server, message) => {
  expect(protocolProblem(server, 3)).toEqual({ kind: 'protocol', message })
  expect(protocolProblem(3, 3)).toBeNull()
})

it.each([
  ['the server’s own origin', 'https://gpu.example.com:47610/p/abc/rpc/x', true],
  ['another host', 'https://evil.example.com/steal', false],
  ['another port of its host', 'https://gpu.example.com:443/', false],
  ['its host over plain HTTP', 'http://gpu.example.com:47610/', false],
])('sends the token to %s: %s', (_, url, sent) => {
  const headers = withToken(url, 'https://gpu.example.com:47610', TOKEN, { accept: '*/*' })
  expect(headers['Authorization']).toBe(sent ? `Bearer ${TOKEN}` : undefined)
})

it('keeps a redeemed invite’s token sealed by the keychain, never in the clear', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'servers-'))
  folders.push(folder)
  const file = join(folder, 'servers.json')
  const keychain = {
    seal: (text: string) => Promise.resolve(Buffer.from(text).reverse().toString('base64')),
    open: (sealed: string) => Promise.resolve(Buffer.from(sealed, 'base64').reverse().toString()),
  }
  const list = new ServerList(file, keychain)
  const account = { id: 'a1', name: '小林', role: 'member' as const }
  const entry = await list.add({ url: 'https://gpu.example.com:47610', name: 'GPU', spki: PIN, account }, TOKEN)

  const kept = await readFile(file, 'utf8')
  expect(kept).not.toContain(TOKEN.slice(20))
  expect(entry.deviceId).toBe('00112233aabbccdd')
  const again = new ServerList(file, keychain)
  await again.load()
  await expect(again.token(again.get(entry.id)!)).resolves.toBe(TOKEN)
})

it.each([
  ['over SSH under the machine’s id', 'm-abcdefghij', undefined, true],
  ['at the address people reach it', 'm-0000000000', 'https://gpu.example.com:47610', true],
  ['not when it is another machine’s', 'm-0000000000', undefined, false],
])('finds the server a machine was opened as %s', async (_, machine, address, found) => {
  const folder = await mkdtemp(join(tmpdir(), 'servers-'))
  folders.push(folder)
  const keychain = { seal: (text: string) => Promise.resolve(text), open: (sealed: string) => Promise.resolve(sealed) }
  const list = new ServerList(join(folder, 'servers.json'), keychain)
  const account = { id: 'a1', name: '小林', role: 'owner' as const }
  const ssh = { alias: 'm-abcdefghij', host: 'gpu.example.com', port: 22, user: 'root', remote: 47610 }
  const tunnelled = await list.add({ url: 'http://127.0.0.1:5000', name: 'GPU', account, ssh }, TOKEN)
  const direct = await list.add({ url: 'https://gpu.example.com:47610', name: 'GPU', spki: PIN, account }, TOKEN)

  expect(list.onMachine(machine, address)?.id).toBe(found ? (address ? direct.id : tunnelled.id) : undefined)
})
