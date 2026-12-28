import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { WebContents } from 'electron'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { PROTOCOL } from '@picreation/kernel/shared/api'
import { worded } from '@picreation/kernel/shared/reason'
import { rejoin } from './localKernel'
import { GESTURE_MS, takeGesture, watchGestures } from './pasteGate'
import type { ServerEntry } from './serverList'
import { Servers, type DownloadMarks, type Tunnels } from './servers'

// A server's session refuses its certificate as the network service does once a refusal is kept: without asking again;
// a test that needs the server to answer serves `served` instead: a body, as text or as it comes, a status turning the
// request away, or an error the body breaks off with once some of it came.
const net = vi.hoisted(() => ({
  served: undefined as Record<string, string | ReadableStream<Uint8Array> | number | Error> | undefined,
  /** What the session last answered a page asking for permission. */
  permits: undefined as ((contents: unknown, permission: string, answer: (granted: boolean) => void) => void) | undefined,
  /** What the session tells a page asking whether it has a permission. */
  checks: undefined as ((contents: unknown, permission: string) => boolean) | undefined,
  /** What the session does to a request's headers before it goes. */
  beforeSend: undefined as
    | ((details: { url: string; webContentsId?: number; requestHeaders: Record<string, string> }, done: (r: object) => void) => void)
    | undefined,
  /** The headers of the last request main made through the session. */
  sent: {} as Record<string, string>,
  /** The body of the last request main made through the session. */
  body: undefined as unknown,
}))
vi.mock('electron', () => ({
  session: {
    fromPartition: () => ({
      clearStorageData: () => Promise.resolve(),
      setCertificateVerifyProc: () => undefined,
      setPermissionRequestHandler: (handler: typeof net.permits) => {
        net.permits = handler
      },
      setPermissionCheckHandler: (handler: typeof net.checks) => {
        net.checks = handler
      },
      webRequest: {
        onBeforeSendHeaders: (handler: typeof net.beforeSend) => {
          net.beforeSend = handler
        },
      },
      fetch: (url: string, init?: RequestInit) => {
        net.sent = { ...(init?.headers as Record<string, string>) }
        net.body = init?.body
        const body = net.served?.[new URL(url).pathname]
        if (body === undefined) return Promise.reject(new Error('net::ERR_CERT_AUTHORITY_INVALID'))
        if (body instanceof Error) {
          let sent = false
          const breaking = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) return controller.error(body)
              sent = true
              controller.enqueue(new TextEncoder().encode('part of a picture'))
            },
          })
          return Promise.resolve(new Response(breaking))
        }
        return Promise.resolve(typeof body === 'number' ? new Response('{}', { status: body }) : new Response(body))
      },
    }),
  },
}))

const OLD = '35F9-C4DE-7819-F3D9-C589-B154-38C0-4921'
const NEW = 'A1B2-0000-1111-2222-3333-4444-5555-6666'
const keychain = { seal: (text: string) => Promise.resolve(text), open: (sealed: string) => Promise.resolve(sealed) }
const TOKEN = `pd_00112233aabbccdd_${'x'.repeat(43)}`
const account = { id: 'a1', name: '小林', role: 'member' as const }

/** This machine's kernel's tunnels as the test sees them: which are open, each on `port`, and why one closed for good. */
function fakeTunnels(port = 5000) {
  const open = new Set<string>()
  const closed = new Map<string, Error>()
  const tunnels: Tunnels = {
    open: (server) => {
      open.add(server.alias)
      return Promise.resolve(port)
    },
    close: (alias) => Promise.resolve(void open.delete(alias)),
    check: (alias) => (closed.has(alias) ? Promise.reject(closed.get(alias)!) : Promise.resolve()),
  }
  return { tunnels, open, closed }
}

/** A system that marks no download, as Linux, whatever this machine runs. */
const UNMARKED: DownloadMarks = { platform: 'linux', run: () => Promise.reject(new Error('no program runs on Linux')) }

async function serversIn(tunnels: Tunnels = fakeTunnels().tunnels, marks = UNMARKED) {
  const folder = await mkdtemp(join(tmpdir(), 'servers-'))
  folders.push(folder)
  return new Servers(join(folder, 'servers.json'), keychain, folder, () => Promise.resolve(), tunnels, marks)
}

/** Servers with one reached over SSH, at the local end of a tunnel last on port 5000. */
async function sshServer(port?: number) {
  const fake = fakeTunnels(port)
  const servers = await serversIn(fake.tunnels)
  const ssh = { alias: 'm-abcdefghij', host: 'gpu.example', port: 22, user: 'root', remote: 8443 }
  const { id } = await servers.list.add({ url: 'http://127.0.0.1:5000', name: 'GPU', account, ssh }, TOKEN)
  net.served = { '/hello': JSON.stringify({ server: true, protocol: PROTOCOL }), '/gateway/rpc/devices.list': '[]' }
  return { servers, id, open: fake.open, closed: fake.closed }
}

const folders: string[] = []
afterEach(async () => {
  net.served = undefined
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

/** Servers kept in a new folder, with one signed in to and pinned to `OLD`. */
async function oneServer(marks?: DownloadMarks) {
  const servers = await serversIn(undefined, marks)
  const { id } = await servers.list.add({ url: 'https://gpu.example.com', name: 'GPU', spki: OLD, account }, TOKEN)
  return { servers, id }
}

it.each([
  ['a changed certificate, until it is trusted', { kind: 'certificate', pinned: OLD, presented: NEW } as const, 'certificate', 'changed'],
  [
    'not a server that could not be reached',
    { kind: 'unreachable', message: 'net::ERR_CONNECTION_REFUSED' } as const,
    undefined,
    'offline',
  ],
  [
    'not a server on another protocol, which may have been updated since',
    { kind: 'protocol', message: '服务器版本较旧，请让所有者更新服务器' } as const,
    undefined,
    'offline',
  ],
])('keeps through 断开 and 连接 again %s', async (_, problem, kept, status) => {
  const { servers, id } = await oneServer()
  servers.problems.set(id, problem)

  await servers.choose(null)
  await servers.choose(id)

  expect(servers.list.view(servers.problems).servers[0]?.problem?.kind).toBe(kept)
  expect(await servers.status(id)).toBe(status)
})

it.each([
  ['nothing typed', '', false],
  ['the old fingerprint’s first group', '35F9', false],
  ['the new one’s first group', 'a1b2', true],
])('trusts a changed certificate only once its first group is typed: %s', async (_, typed, trusted) => {
  const { servers, id } = await oneServer()
  servers.problems.set(id, { kind: 'certificate', pinned: OLD, presented: NEW })

  const answer = await servers.trust(id, typed).then(
    () => 'trusted',
    (error: unknown) => String(error),
  )
  expect(answer).toBe(trusted ? 'trusted' : 'Error: 输入的不是新指纹的第一组')
  expect(servers.list.get(id)?.spki).toBe(trusted ? NEW : OLD)
})

it.each([
  ['writes to the clipboard', 'clipboard-sanitized-write', true],
  ['does not read the clipboard, which needs no gesture, so its plugins could read what the user copied', 'clipboard-read', false],
  ['is not given the camera without asking', 'media', false],
])('a server’s page %s', async (_, permission, granted) => {
  const { servers, id } = await oneServer()
  await servers.session(servers.list.get(id)!)
  let answered: boolean | undefined
  net.permits?.(null, permission, (yes) => (answered = yes))
  expect(answered).toBe(granted)
})

it('a server’s page is told it may not read the clipboard before it tries, so it shows 粘贴 as unavailable', async () => {
  const { servers, id } = await oneServer()
  await servers.session(servers.list.get(id)!)
  expect(net.checks?.(null, 'clipboard-read')).toBe(false)
  expect(net.checks?.(null, 'clipboard-sanitized-write')).toBe(true)
})

it('drags out each picture’s own bytes when two pictures share a name', async () => {
  const { servers, id } = await oneServer()
  const entry = servers.list.get(id)!
  const first = `/p/0123456789abcdef/assets/${'a'.repeat(64)}.png`
  const second = `/p/0123456789abcdef/assets/${'b'.repeat(64)}.png`
  net.served = { [first]: 'first picture', [second]: 'second picture' }

  await servers.prefetch(entry, first, '灯塔')
  await servers.prefetch(entry, second, '灯塔')

  expect(await readFile(servers.fetched(first), 'utf8')).toBe('first picture')
  expect(servers.fetched(first).endsWith('灯塔.png')).toBe(true)
})

/** A download project 0123456789abcdef readied on a server, served under `name` as the kernel encodes it. */
const download = (name: string) => `/p/0123456789abcdef/export/0b1c2d3e-4f50-4617-8899-aabbccddeeff/${encodeURIComponent(name)}`

/** A click in the server's window a moment ago, which each save uses up. */
const clicked = () => ({ since: 0, presses: true })

/** One server with a download from it saved into folder `into` through the save dialog, which stays the one saved into last. */
async function savedOnce(marks?: DownloadMarks) {
  const { servers, id } = await oneServer(marks)
  const into = join(folders[0]!, '交付')
  await mkdir(into)
  net.served = { [download('首张.png')]: 'first' }
  await servers.saveDownload(servers.list.get(id)!, download('首张.png'), false, clicked, (name) => Promise.resolve(join(into, name)))
  return { servers, id, into }
}

it.each([
  ['a name as it is', '灯塔.png', '灯塔.png'],
  ['what a system refuses in a name', 'a:b?*<>|".png', 'a_b______.png'],
  ['dots and spaces at the ends', ' .灯塔.png. ', '灯塔.png'],
  ['a name Windows keeps for a device', 'CON.png', '_CON.png'],
  ['another one, in lower case', 'lpt1.zip', '_lpt1.zip'],
  ['the name Windows keeps for a console', 'CONIN$.txt', '_CONIN$.txt'],
  ['one it keeps for a port numbered with a superscript', 'COM¹.png', '_COM¹.png'],
  ['one it keeps, with a space before the extension', 'nul .zip', '_nul .zip'],
  ['characters that turn its end around to pass for a picture', '灯塔\u202egnp.zip', '灯塔gnp.zip'],
])('saves a server’s download into the folder saved into last under %s, made safe for the system', async (_, served, saved) => {
  const { servers, id, into } = await savedOnce()
  net.served = { [download(served)]: 'picture' }

  expect(
    await servers.saveDownload(servers.list.get(id)!, download(served), true, clicked, () => Promise.reject(new Error('no dialog'))),
  ).toBe(saved)
  expect(await readFile(join(into, saved), 'utf8')).toBe('picture')
})

it.each([
  ['up the folders', '../../灯塔.png'],
  ['on Windows', '..\\..\\灯塔.png'],
  ['from the root', '/home/小林/.config/灯塔.png'],
])('keeps only the last part of a download’s name carrying a path %s, inside the folder', async (_, served) => {
  const { servers, id, into } = await savedOnce()
  net.served = { [download(served)]: 'picture' }

  await servers.saveDownload(servers.list.get(id)!, download(served), true, clicked, () => Promise.reject(new Error('no dialog')))
  expect([(await readdir(into)).sort(), (await readdir(folders[0]!)).sort()]).toEqual([
    ['灯塔.png', '首张.png'],
    ['servers.json', '交付'],
  ])
})

it('writes a download to its file as it comes, not once all of it came', async () => {
  const { servers, id, into } = await savedOnce()
  const file = join(into, '灯塔.png')
  let came = 0
  let written: boolean | undefined
  net.served = {
    [download('灯塔.png')]: new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (came++ === 0) return controller.enqueue(new TextEncoder().encode('first half, '))
        written = await stat(file).then(
          () => true,
          () => false,
        )
        controller.enqueue(new TextEncoder().encode('second half'))
        controller.close()
      },
    }),
  }

  await servers.saveDownload(servers.list.get(id)!, download('灯塔.png'), true, clicked, () => Promise.reject(new Error('no dialog')))
  expect([written, await readFile(file, 'utf8')]).toEqual([true, 'first half, second half'])
})

it.each([
  ['into the folder saved into last', true],
  ['through the dialog', false],
])('says to try again later, saving nothing, when the server fails a download %s', async (_, again) => {
  const { servers, id, into } = await savedOnce()
  net.served = { [download('灯塔.png')]: 500 }

  await expect(
    servers.saveDownload(servers.list.get(id)!, download('灯塔.png'), again, clicked, (name) => Promise.resolve(join(into, name))),
  ).rejects.toThrow(/^服务器出错（状态码 500），请稍后再试$/)
  expect(await readdir(into)).toEqual(['首张.png'])
})

it.each([
  ['into the folder saved into last', true],
  ['through the dialog', false],
])('leaves no file of a download that breaks off on its way %s', async (_, again) => {
  const { servers, id, into } = await savedOnce()
  net.served = { [download('灯塔.png')]: new Error('net::ERR_CONNECTION_RESET') }

  await expect(
    servers.saveDownload(servers.list.get(id)!, download('灯塔.png'), again, clicked, (name) => Promise.resolve(join(into, name))),
  ).rejects.toThrow('net::ERR_CONNECTION_RESET')
  expect(await readdir(into)).toEqual(['首张.png'])
})

it.each([
  [
    'on Windows, as from the Internet zone, at the server’s origin',
    'win32' as const,
    ['灯塔.zip', '灯塔.zip:Zone.Identifier', '首张.png', '首张.png:Zone.Identifier'],
    '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://gpu.example.com\r\n',
    [],
  ],
  [
    'on macOS, as quarantined',
    'darwin' as const,
    ['灯塔.zip', '首张.png'],
    null,
    ['首张.png', '灯塔.zip'].map((name) => [
      '/usr/bin/xattr',
      '-w',
      'com.apple.quarantine',
      expect.stringMatching(/^0081;[0-9a-f]{8};PiCreation;$/),
      name,
    ]),
  ],
  ['not at all on Linux, which has no such mark', 'linux' as const, ['灯塔.zip', '首张.png'], null, []],
])('marks each download of a server it saves as from the internet, as a browser does: %s', async (_, platform, files, zone, ran) => {
  // Each program run, with the file it marks by its name.
  const runs: string[][] = []
  const run = (file: string, args: string[]) => Promise.resolve(void runs.push([file, ...args.slice(0, -1), basename(args.at(-1) ?? '')]))
  const { servers, id, into } = await savedOnce({ platform, run })
  net.served = { [download('灯塔.zip')]: 'zip' }

  await servers.saveDownload(servers.list.get(id)!, download('灯塔.zip'), true, clicked, () => Promise.reject(new Error('no dialog')))
  const marked = await readFile(join(into, '灯塔.zip:Zone.Identifier'), 'utf8').catch(() => null)
  expect([(await readdir(into)).sort(), marked, runs]).toEqual([files, zone, ran])
})

it('keeps a download of a server that the disk takes no mark on, as a browser keeps it', async () => {
  const logged = vi.spyOn(console, 'error').mockReturnValue()
  onTestFinished(() => logged.mockRestore())
  const unsupported = () => Promise.reject(new Error('[Errno 45] Operation not supported'))
  const { servers, id, into } = await savedOnce({ platform: 'darwin', run: unsupported })
  net.served = { [download('灯塔.zip')]: 'zip' }

  expect(
    await servers.saveDownload(servers.list.get(id)!, download('灯塔.zip'), true, clicked, () => Promise.reject(new Error('no dialog'))),
  ).toBe('灯塔.zip')
  expect(await readFile(join(into, '灯塔.zip'), 'utf8')).toBe('zip')
})

it('never saves over a file in the folder saved into last, numbering the name instead', async () => {
  const { servers, id, into } = await savedOnce()
  net.served = { [download('首张.png')]: 'second' }
  const again = () =>
    servers.saveDownload(servers.list.get(id)!, download('首张.png'), true, clicked, () => Promise.reject(new Error('no dialog')))

  expect([await again(), await again()]).toEqual(['首张 (2).png', '首张 (3).png'])
  expect(await readFile(join(into, '首张.png'), 'utf8')).toBe('first')
})

it.each([
  ['the server’s own calls', '/gateway/rpc/devices.list'],
  ['a project’s picture', `/p/0123456789abcdef/assets/${'a'.repeat(64)}.png`],
  ['another origin', `https://evil.example${download('灯塔.png')}`],
  ['another origin, without a scheme', `//evil.example${download('灯塔.png')}`],
  ['a path climbing out of a download by backslashes', `${download('')}..\\..\\..\\gateway\\rpc\\devices.json`],
  ['a download with a query', `${download('灯塔.png')}?as=.png`],
  ['a download with a fragment', `${download('灯塔.png')}#.png`],
])('refuses to save %s as a download, asking nothing', async (_, path) => {
  const { servers, id } = await oneServer()
  const choose = vi.fn(() => Promise.resolve(null))

  await expect(servers.saveDownload(servers.list.get(id)!, path, false, clicked, choose)).rejects.toThrow(
    'expected a download of a project',
  )
  expect(choose).not.toHaveBeenCalled()
})

it.each([
  ['a picture', '灯塔.png', true],
  ['a JPEG, in capitals', 'DSC_0001.JPEG', true],
  ['another JPEG', '灯塔.jpg', true],
  ['a WebP', '灯塔.webp', true],
  ['a GIF', '灯塔.gif', true],
  ['a video', '灯塔.mp4', true],
  ['a WebM', '灯塔.webm', true],
  ['a sound', '海浪.wav', true],
  ['an MP3', '海浪.mp3', true],
  ['a binary model', '灯塔.glb', true],
  ['a model with external files', '灯塔.gltf', false],
  ['a program named as a model', '灯塔.glb.exe', false],
  ['a zip of several', '灯塔 2026-12-20.zip', true],
  ['settings', '灯塔.json', true],
  ['text', '灯塔.txt', true],
  ['a program', '灯塔.exe', false],
  ['a program, in capitals', '灯塔.EXE', false],
  ['a shortcut', '灯塔.lnk', false],
  ['a script', '灯塔.bat', false],
  ['a program named as a picture', '灯塔.png.exe', false],
  ['a file of no type', '灯塔', false],
])('saves a server’s download only of a type an export makes: %s', async (_, served, saved) => {
  const { servers, id, into } = await savedOnce()
  net.served = { [download(served)]: 'bytes' }

  const answer = await servers
    .saveDownload(servers.list.get(id)!, download(served), true, clicked, () => Promise.reject(new Error('no dialog')))
    .catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
  expect([answer, (await readdir(into)).sort()]).toEqual(
    saved ? [served, [served, '首张.png'].sort()] : [`不能保存这种文件：${served}`, ['首张.png']],
  )
})

type Save = [again: boolean, at: number]

/** The person clicking at a time (ms), or pressing a key, by its name as Electron gives it, at one. */
type Given = number | [key: string, at: number]

/**
 * One server with a folder saved into last, whose window main watches as it does (pasteGate.ts) and the person clicks
 * or presses a key as `given` says; then each of `calls` at its time, the page asking to save a download into that
 * folder (`again`) or through 保存…: whether it was saved there unasked, asked about in the dialog there, or refused,
 * which writes nothing.
 */
async function saves(given: Given[], calls: Save[]): Promise<string[]> {
  const { servers, id, into } = await savedOnce()
  net.served = { [download('灯塔.png')]: 'picture' }
  const listeners = new Map<string, (event: unknown, input: { type: string; key?: string }) => void>()
  const window = {
    on: (name: string, listener: (event: unknown, input: { type: string; key?: string }) => void) => listeners.set(name, listener),
    paste: () => undefined,
  } as unknown as WebContents
  let time = 0
  watchGestures(window, () => time)
  const inputs = given.map((input) => (typeof input === 'number' ? { at: input, key: null } : { at: input[1], key: input[0] }))
  const events = [...inputs.map((input) => ({ ...input, again: null })), ...calls.map(([again, at]) => ({ at, key: null, again }))]
  const said: string[] = []
  for (const { at, key, again } of events.sort((a, b) => a.at - b.at)) {
    time = at
    if (again === null) {
      if (key === null) listeners.get('before-mouse-event')!({}, { type: 'mouseDown' })
      else listeners.get('before-input-event')!({}, { type: 'keyDown', key })
      continue
    }
    const before = (await readdir(into)).length
    let asked: string | undefined
    const choose = (_name: string, folder: string | undefined) => {
      asked = folder === into ? 'asked in the folder saved into last' : `asked in ${folder}`
      return Promise.resolve(null)
    }
    const answer = await servers
      .saveDownload(servers.list.get(id)!, download('灯塔.png'), again, () => takeGesture(window, () => time), choose)
      .then(
        () => asked ?? 'saved',
        (error: unknown) => (error instanceof Error && error.message === '请再点一次保存' ? 'refused' : String(error)),
      )
    expect((await readdir(into)).length - before).toBe(answer === 'saved' ? 1 : 0)
    said.push(answer)
  }
  return said
}

it.each<[string, Given[], Save[], string[]]>([
  ['saves into the folder saved into last right after one', [10], [[true, 20]], ['saved']],
  ['saves there right after Enter, which presses the button', [['Enter', 10]], [[true, 20]], ['saved']],
  ['saves there right after Space, which presses it too', [[' ', 10]], [[true, 20]], ['saved']],
  ['asks in the dialog right after a key typed', [['a', 10]], [[true, 20]], ['asked in the folder saved into last']],
  ['saves nothing with none', [], [[true, 10]], ['refused']],
  [
    'saves once for one',
    [10],
    [
      [true, 20],
      [true, 30],
    ],
    ['saved', 'refused'],
  ],
  ['asks in the dialog once one is seconds old', [10], [[true, 10 + GESTURE_MS + 1]], ['asked in the folder saved into last']],
  ['saves nothing once one is half a minute old', [10], [[true, 10 + 30_001]], ['refused']],
  ['opens the dialog of 保存… right after one', [10], [[false, 20]], ['asked in the folder saved into last']],
  [
    'opens it once for one',
    [10],
    [
      [false, 20],
      [false, 30],
    ],
    ['asked in the folder saved into last', 'refused'],
  ],
  ['opens it with none', [], [[false, 10]], ['refused']],
  ['opens it no more once one is half a minute old', [10], [[false, 10 + 30_001]], ['refused']],
])(
  'a server’s page saving a download asks for a click or key press of the person’s in the window: it %s',
  async (_, given, calls, expected) => {
    expect(await saves(given, calls)).toEqual(expected)
  },
)

it('offers to save in the folder saved into last from that server alone', async () => {
  const { servers, id, into } = await savedOnce()
  const other = await servers.list.add({ url: 'https://render.example.com', name: '渲染', account }, TOKEN)
  const offered = vi.fn((_name: string, _folder: string | undefined) => Promise.resolve(null))

  await servers.saveDownload(servers.list.get(id)!, download('灯塔.png'), false, clicked, offered)
  await servers.saveDownload(other, download('灯塔.png'), false, clicked, offered)
  expect(offered.mock.calls).toEqual([
    ['灯塔.png', into],
    ['灯塔.png', undefined],
  ])
})

it('names the people online at a server but this desktop’s account', async () => {
  const { servers, id } = await oneServer()
  const members = [
    { id: 'a1', name: '小林', online: true },
    { id: 'a2', name: '阿杰', online: true },
    { id: 'a3', name: '小周', online: false },
  ]
  net.served = { '/gateway/rpc/members.list': JSON.stringify(members) }

  expect(await servers.online(servers.list.get(id)!)).toEqual(['阿杰'])
})

it('keeps the tunnel of the server the window is on open, and closes it once the window leaves', async () => {
  const { servers, id, open } = await sshServer()
  await servers.choose(id)

  await servers.open(servers.list.get(id)!)
  const shown = [...open]
  await servers.choose(null)

  expect(shown).toEqual(['m-abcdefghij'])
  expect(open.size).toBe(0)
})

it('opens the tunnel of a server the window is not on only while asking it', async () => {
  const { servers, id, open } = await sshServer()

  expect(await servers.status(id)).toBe('online')
  expect(open.size).toBe(0)
})

it('rejoins the same SSH server when the previous kernel moved its tunnel but died during /hello', async () => {
  const { servers, id } = await sshServer(5001)
  await servers.choose(id)
  const shown = { page: 'server' as const, serverId: id, origin: servers.list.current!.url }
  const served = net.served
  net.served = { '/hello': new Error('connection reset') }
  await expect(servers.open(servers.list.current!)).rejects.toThrow('connection reset')
  net.served = served

  const show = vi.fn()
  await rejoin<ServerEntry>(false, {
    window: { window: {}, shown, blank: false },
    current: () => servers.list.current,
    open: (server) => servers.open(server),
    show,
  })
  expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id, url: 'http://127.0.0.1:5001' }))
})

it('moves a server reached over SSH to the port its tunnel opened on', async () => {
  const { servers, id } = await sshServer(5001)
  await servers.choose(id)

  const shown = await servers.open(servers.list.get(id)!)

  expect(shown.url).toBe('http://127.0.0.1:5001')
  expect(servers.list.get(id)?.url).toBe('http://127.0.0.1:5001')
})

it.each([
  ['shows a server that still signs this desktop in', '[]', undefined],
  ['keeps the window off a server that signed this desktop out, and 服务器 says so after reading its status', 401, 'signed-out'],
])('%s', async (_, devices, problem) => {
  const { servers, id } = await sshServer()
  net.served = { ...net.served, '/gateway/rpc/devices.list': devices }
  await servers.choose(id)

  const shown = await servers.open(servers.list.get(id)!).then(
    () => true,
    () => false,
  )
  expect(await servers.status(id)).toBe('online')

  expect([shown, servers.list.view(servers.problems).servers[0]?.problem?.kind]).toEqual([problem === undefined, problem])
})

it('tells why once the tunnel of the server the window shows closes for good', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    const { servers, id, closed } = await sshServer()
    await servers.choose(id)
    const lost = vi.fn()
    servers.watch(servers.list.get(id)!, lost)
    await vi.advanceTimersToNextTimerAsync()
    const changed = new Error('服务器的主机密钥和添加时核对的不同')

    closed.set('m-abcdefghij', changed)
    await vi.advanceTimersToNextTimerAsync()

    expect(lost).toHaveBeenCalledExactlyOnceWith(changed)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['told', { '/gateway/rpc/devices.remove': 'null' }, true],
  ['which had signed it out already', { '/gateway/rpc/devices.remove': 401 }, true],
  ['not reached', {}, false],
])(
  'signing out of the server the window was on, after it left, forgets the server and closes its tunnel, the server %s',
  async (_, served, told) => {
    const { servers, id, open } = await sshServer()
    await servers.choose(id)
    await servers.choose(null)
    net.served = served
    expect(await servers.remove(id)).toBe(told)
    expect([servers.list.get(id), servers.list.current, [...open]]).toEqual([undefined, undefined, []])
  },
)

it.each([
  ['main’s own request', undefined, (mark: string) => mark, true],
  ['the page’s, with main’s value', 7, (mark: string) => mark, false],
  ['one with no web contents and a value of its own, as a service worker’s', undefined, () => 'forged', false],
])('keeps the shell’s header, which makes an agent token, on main’s own requests only: %s', async (_, webContentsId, value, kept) => {
  const { servers, id } = await oneServer()
  const entry = servers.list.get(id)!
  net.served = { '/gateway/rpc/agentTokens.create': JSON.stringify({ token: 'pa_x', info: {}, mcp: { projects: [] } }) }
  await servers.agentToken(entry, { name: 'Claude Code', kind: 'agent', scopes: ['view'], ttlMs: null })
  const mark = net.sent['x-picreation-shell']!
  // A page may spell the header in any case.
  const requestHeaders: Record<string, string> =
    webContentsId === undefined ? { 'x-picreation-shell': value(mark) } : { 'X-PiCreation-Shell': value(mark) }
  let sent: Record<string, string> = {}
  net.beforeSend!({ url: `${entry.url}/gateway/rpc/agentTokens.create`, webContentsId, requestHeaders }, (r) => {
    sent = (r as { requestHeaders: Record<string, string> }).requestHeaders
  })
  expect(Object.keys(sent).some((name) => name.toLowerCase() === 'x-picreation-shell')).toBe(kept)
  expect(sent.Authorization).toBe(`Bearer ${TOKEN}`)
})

it.each<[string, string, (servers: Servers, entry: ServerEntry) => Promise<unknown>]>([
  ['has a token raised', '/gateway/rpc/agentTokens.raise', (servers, entry) => servers.raiseToken(entry, 't1')],
  ['lets a device in', '/gateway/rpc/devices.approve', (servers, entry) => servers.approveJoin(entry, 'j1')],
  ['invites a member', '/gateway/rpc/members.invite', (servers, entry) => servers.invite(entry, '小红')],
  ['invites a member again', '/gateway/rpc/members.reinvite', (servers, entry) => servers.reinvite(entry, 'm1')],
  [
    'sets 全部放行',
    '/p/0123456789abcdef/rpc/setAgentMode',
    (s, entry) => s.letLoose(entry, '0123456789abcdef', { agent: 't1', here: false }),
  ],
])('%s at a server as main’s own request, which a page cannot make', async (_, path, act) => {
  const { servers, id } = await oneServer()
  net.served = { [path]: 'null' }
  await act(servers, servers.list.get(id)!)
  expect(net.sent['x-picreation-shell']).toMatch(/^[0-9a-f]{32}$/)
})

it.each([
  ['with the mark', { current: true, shell: true }, true],
  ['without it', { current: true }, false],
  ['beside another that has it', { shell: true }, false],
])('tells whether the server lets this desktop pass on what it may: %s', async (_, device, marked) => {
  const { servers, id } = await oneServer()
  net.served = { '/gateway/rpc/devices.list': JSON.stringify([device]) }
  expect(await servers.marked(servers.list.get(id)!)).toBe(marked)
})

it('says in words why a server cannot be reached, as it is added and in its row, with what the system said beside them', async () => {
  const { servers, id } = await sshServer()
  net.served = {}
  const detail = 'net::ERR_CERT_AUTHORITY_INVALID'

  await servers.unreachable(servers.list.get(id)!, new Error(detail))
  const added = await servers.add('http://127.0.0.1:5000 123456').catch(worded)

  const why = '证书无效，请检查系统时间或代理设置'
  expect(servers.list.view(servers.problems).servers[0]?.problem).toEqual({ kind: 'unreachable', message: `无法连接：${why}`, detail })
  expect(added).toEqual({ message: `无法连接 http://127.0.0.1:5000：${why}`, detail })
})

it('asks to join a server as 桌面版 and its system, not under the computer’s name, which is often its user’s', async () => {
  const servers = await serversIn()
  net.served = { '/hello': JSON.stringify({ server: true, name: 'GPU' }), '/pair': JSON.stringify({ token: TOKEN, account }) }
  await servers.add('http://127.0.0.1:5000 123456')
  expect(JSON.parse(net.body as string)).toMatchObject({ code: '123456', name: expect.stringMatching(/^桌面版（(Linux|Windows|Mac)）$/) })
})

it('marks a server added through SSH as just joined for its first page', async () => {
  const servers = await serversIn()
  const invite = 'a'.repeat(32)
  net.served = {
    '/hello': JSON.stringify({ server: true, name: 'GPU' }),
    [`/i/${invite}`]: JSON.stringify({ token: TOKEN, account }),
  }
  await servers.addSsh(`http://127.0.0.1:5000/i/${invite} 123456`, { alias: 'm-gpu', host: 'gpu.example', port: 22, user: 'root' })
  const id = servers.list.view(servers.problems).servers[0]!.id
  expect([servers.joined(id), servers.joined(id)]).toEqual([true, false])
})
