import { existsSync, renameSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sha256Of } from '../download'
import { materialEntrySchema, materialQuerySchema, type MaterialChange } from '../shared/materials'
import { KernelError } from '../shared/rpc'
import { MaterialsIndex } from './indexFile'
import type { Materials } from './materials'
import { bytesOf, facts, hashed, openLibrary } from './testing'

let dir = ''
/** The folder that is linked. */
let root = ''
let materials: Materials
/** How many files were written so far, each dated a day after the last one. */
let day = 0

/** Writes a file into the folder, its time `fraction` of a second after a whole one, which some disks do not tell. */
async function put(path: string, text = path, fraction = 0.5): Promise<void> {
  const at = join(root, path)
  await mkdir(dirname(at), { recursive: true })
  await writeFile(at, bytesOf(path, text))
  const time = Date.UTC(2020, 0, ++day) / 1000 + fraction
  await utimes(at, time, time)
}
/** Moves what is at `from` in the folder, or out of it and back with `..`. */
async function move(from: string, to: string): Promise<void> {
  await mkdir(dirname(join(root, to)), { recursive: true })
  await rename(join(root, from), join(root, to))
}

const tiles = () => materials.search(materialQuerySchema.parse({})).tiles
const names = () => tiles().map((tile) => tile.name)
const idOf = (name: string) => tiles().find((tile) => tile.name === name)!.id
const folders = () => materials.state().folders
const isLooking = () => folders().some((folder) => folder.looking)

/** Has the folders looked through as a page that opens does, and waits until all that is in them was read. */
async function settle(): Promise<void> {
  await materials.refresh()
  await vi.waitFor(() => expect([isLooking(), materials.state().left]).toEqual([false, 0]), { interval: 5, timeout: 4_000 })
}
/** Links the folder, and answers its id once all that is in it was read. */
async function link(): Promise<string> {
  const id = await materials.folders.link(root)
  await settle()
  return id
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'picreation-folders-')))
  root = join(dir, '图片')
  await mkdir(root)
  day = 0
  facts.clear()
  hashed.length = 0
  materials = await openLibrary(join(dir, 'library'))
})

afterEach(async () => {
  await materials.close()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

it('looks through the folders again when a library that a full disk kept from opening opens after all', async () => {
  await put('海.png')
  await link()
  await materials.close()
  vi.spyOn(MaterialsIndex, 'open')
    .mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
    // As SQLite says of the memory it shares.
    .mockRejectedValueOnce(Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 4874 }))
  materials = await openLibrary(join(dir, 'library'))
  await expect(materials.refresh()).rejects.toThrow('磁盘空间不足')
  await put('灯塔.png')
  await settle()
  expect(names()).toEqual(['灯塔', '海'])
})

it('lists the pictures, videos and sounds in a folder where they lie, the newest first, and copies none', async () => {
  for (const path of ['海.png', '旅行/灯塔.mp4', '旅行/说明.txt', '.缓存/隐藏.png']) await put(path)
  // What a project holds is listed among its results.
  for (const path of ['项目/录音.wav', '项目/assets/结果.png', '项目/project.json']) await put(path)
  const id = await link()
  expect(names()).toEqual(['录音', '灯塔', '海'])
  expect(folders()).toEqual([{ id, path: root, count: 3 }])
  expect(materials.details([idOf('海')])).toMatchObject([{ linked: true, added: Date.UTC(2020, 0, 1) + 500 }])
  expect((await materials.file(tiles()[2]!.hash))?.path).toBe(join(root, '海.png'))
  expect([hashed.length, await readdir(join(dir, 'library', 'blobs'))]).toEqual([3, []])
})

it.each<[how: string, said: MaterialChange, change: () => Promise<void>, path: string, name: string, hashedAgain: string[]]>([
  ['moved and renamed', {}, () => move('海.png', '旅行/大海.png'), '旅行/大海.png', '大海', []],
  ['renamed after a person named it', { name: '我的海' }, () => move('海.png', '大海.png'), '大海.png', '我的海', []],
  [
    'renamed on a disk that tells no fractions of a second, where another file may have its number',
    {},
    async () => {
      await put('海.png', '海.png', 0)
      await settle()
      await move('海.png', '大海.png')
    },
    '大海.png',
    '大海',
    ['海.png', '大海.png'],
  ],
  ['worked on in place', {}, () => put('海.png', '改过的海'), '海.png', '海', ['海.png']],
  [
    'taken away and put back under another name',
    {},
    async () => {
      await move('海.png', '../海.png')
      await settle()
      expect(names()).toEqual([])
      await move('../海.png', '大海.png')
    },
    '大海.png',
    '大海',
    ['大海.png'],
  ],
])('has a file stay the same material, with what was said of it, when it is %s', async (_, said, change, path, name, hashedAgain) => {
  await put('海.png')
  await link()
  const id = idOf('海')
  materials.change([id], { note: '反光', ...said })
  hashed.length = 0
  await change()
  await settle()
  expect(names()).toEqual([name])
  expect(materials.details([id])).toMatchObject([{ name, note: '反光', places: [{ path }] }])
  expect(hashed).toEqual(hashedAgain)
})

it.each(['a lookup', 'a refresh'])('recognizes a replacement of the same size and date on %s and keeps the note', async (first) => {
  await put('海.png', '蓝')
  await link()
  const { id, hash } = tiles()[0]!
  materials.change([id], { note: '反光' })
  const path = join(root, '海.png')
  const replacement = join(dir, '海.png')
  const { mtime } = await stat(path)
  await writeFile(replacement, bytesOf('海.png', '绿'))
  await utimes(replacement, mtime, mtime)
  await rename(replacement, path)
  if (first === 'a refresh') await settle()
  expect(await materials.file(hash)).toBeNull()
  if (first === 'a lookup') await settle()
  const fresh = await sha256Of(path)
  expect(await materials.file(hash)).toBeNull()
  expect((await materials.file(fresh))?.path).toBe(path)
  expect(materials.details([id])).toMatchObject([{ hash: fresh, note: '反光' }])
})

it('shows what is in a folder while it is away, and knows it again where it is now', async () => {
  facts.set('海.png', { width: 2000, height: 1000 })
  await put('海.png')
  const id = await link()
  const { hash } = tiles()[0]!
  const moved = join(dir, '搬走')
  await rename(root, moved)
  await settle()
  expect(folders()).toEqual([{ id, path: root, count: 1, missing: true, reason: '找不到这个文件夹' }])
  expect(tiles()).toMatchObject([{ name: '海', away: true }])
  // A wide one is made of the file itself, so the small one has to do for now.
  expect([await materials.file(hash), (await materials.thumbnail(hash, 1024))?.lasting]).toEqual([null, false])
  hashed.length = 0
  await materials.folders.relocate(id, moved)
  await settle()
  expect(folders()).toEqual([{ id, path: moved, count: 1 }])
  expect([(await materials.file(hash))?.path, hashed]).toEqual([join(moved, '海.png'), []])
})

it('shows what was in a folder that goes away while it is looked through', async () => {
  await put('旅行/海.png')
  const id = await link()
  await materials.close()
  // Once the new file was seen, and before the folder beside it is looked into.
  const changed = () => {
    if (existsSync(root) && materials.state().left > 0) renameSync(root, join(dir, '搬走'))
  }
  materials = await openLibrary(join(dir, 'library'), { changed })
  await settle()
  await put('灯塔.png')
  await settle()
  expect(folders()).toEqual([{ id, path: root, count: 1, missing: true, reason: '找不到这个文件夹' }])
  expect(tiles()).toMatchObject([{ name: '海', away: true }])
})

it('forgets what no folder has had for 30 days, but nothing a person said something of', async () => {
  const said: Record<string, MaterialChange> = {
    note: { note: '反光' },
    mark: { aspects: { add: ['light'] } },
    name: { name: '夜色' },
    collection: { collections: { add: [materials.saveCollection({ name: '参考' })] } },
  }
  const drive = [...Object.keys(said), 'plain']
  for (const name of drive) await put(`硬盘/${name}.png`)
  await link()
  const ids = new Map(drive.map((name) => [name, idOf(name)]))
  for (const [name, change] of Object.entries(said)) materials.change([ids.get(name)!], change)
  await move('硬盘', '../硬盘')
  await settle()
  expect(names()).toEqual([])
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 31 * 24 * 3_600_000)
  await settle()
  await move('../硬盘', '硬盘')
  await settle()
  expect(materials.details([...ids.values()]).map((item) => item.name)).toEqual(['note', 'mark', '夜色', 'collection'])
  expect(tiles()).toHaveLength(5)
})

it('takes an empty folder on another drive than before for the place where its own was mounted', async () => {
  await put('海.png')
  await link()
  await rm(join(root, '海.png'))
  const index = new DatabaseSync(join(dir, 'library', 'index.sqlite'))
  index.exec("UPDATE folder SET device = 'that of a drive not connected now'")
  index.close()
  await settle()
  expect([folders()[0]?.missing, names()]).toEqual([true, ['海']])
})

it('keeps out what a person deleted for good, under another name too, until the folder is linked again', async () => {
  for (const path of ['海.png', '灯塔.png']) await put(path)
  const id = await link()
  materials.delete([idOf('海')])
  await materials.empty()
  await settle()
  expect([names(), (await readdir(root)).length]).toEqual([['灯塔'], 2])
  await move('海.png', '大海.png')
  await settle()
  expect(names()).toEqual(['灯塔'])
  materials.folders.unlink(id)
  await link()
  expect(names().toSorted()).toEqual(['大海', '灯塔'])
})

it('drops a folder’s materials when it is unlinked, but for those kept as well, and has them back when it is linked again', async () => {
  for (const path of ['海.png', '灯塔.png']) await put(path)
  const id = await link()
  const sea = idOf('海')
  materials.change([sea], { note: '反光' })
  await materials.add([materialEntrySchema.parse({ path: join(root, '灯塔.png') })])
  materials.folders.unlink(id)
  expect([names(), folders()]).toEqual([['灯塔'], []])
  await link()
  expect(materials.details([sea])).toMatchObject([{ name: '海', note: '反光' }])
})

it('takes nothing of the app’s own folder, and links a folder once', async () => {
  await put('海.png')
  await materials.add([materialEntrySchema.parse({ path: join(root, '海.png') })])
  const all = await materials.folders.link(dir)
  await settle()
  expect([materials.details([idOf('海')])[0]?.places, hashed]).toEqual([[{ folder: all, path: '图片/海.png' }], ['海.png']])
  for (const own of ['library', 'library/blobs'])
    await expect(materials.folders.link(join(dir, own))).rejects.toThrow('这是 PiCreation 自己的文件夹，请换一个文件夹')
  expect(await materials.folders.link(`${dir}/`)).toBe(all)
  await expect(materials.folders.relocate(await link(), dir)).rejects.toThrow('这个文件夹已经链接了')
})

// Windows and root read whatever a mode forbids.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'says what in a folder cannot be read, goes on with the rest, and tries again when asked',
  async () => {
    for (const path of ['海.png', '说明.txt', '锁住.png', '里面/灯塔.png']) await put(path)
    await move('说明.txt', '假的.png')
    for (const path of ['锁住.png', '里面']) await chmod(join(root, path), 0)
    const folder = await link()
    expect([names(), folders()[0]?.reason, materials.state().failed]).toEqual([['海'], '1 项打不开', 2])
    const wrong = { name: '假的.png', reason: '不支持这种文件', place: { folder, path: '假的.png' } }
    const locked = { name: '锁住.png', reason: '没有读取这个文件的权限', place: { folder, path: '锁住.png' } }
    expect(new Set(materials.problems())).toEqual(new Set([wrong, locked]))
    for (const path of ['锁住.png', '里面']) await chmod(join(root, path), 0o755)
    materials.retry()
    await settle()
    expect([names(), folders()[0]?.reason, materials.problems()]).toEqual([['灯塔', '锁住', '海'], undefined, [wrong]])
  },
)

// Elsewhere every name is in Unicode.
it.runIf(process.platform === 'linux')('says how many names in a folder cannot be read, also of what comes while it is open', async () => {
  /** The path of what is called 照片, as an old Chinese ZIP names it, with `end` behind that. */
  const garbled = (end: string) => Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xd5, 0xd5, 0xc6, 0xac]), Buffer.from(end)])
  for (const end of ['.png', '.txt']) await writeFile(garbled(end), bytesOf('照片.png'))
  await mkdir(garbled(''))
  // A name that has the sign itself is one like any other.
  await put('海\ufffd.png')
  await link()
  const stands = () => [names(), folders()[0]?.reason]
  expect(stands()).toEqual([['海\ufffd'], '2 个文件的名称无法读取'])
  await rm(garbled('.png'))
  await settle()
  expect(stands()).toEqual([['海\ufffd'], '1 个文件的名称无法读取'])
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  await writeFile(garbled('.png'), bytesOf('照片.png'))
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(1_500)
    expect(stands()).toEqual([['海\ufffd'], '2 个文件的名称无法读取'])
  })
})

it('has files wait when none can be hashed, tells why, and goes on when a page opens the library', async () => {
  const reason = '无法启动读取文件的进程'
  const hash = vi.fn((path: string) => sha256Of(path)).mockRejectedValue(new KernelError('unavailable', reason))
  await materials.close()
  materials = await openLibrary(join(dir, 'library'), { hash })
  for (const path of ['海.png', '灯塔.png']) await put(path)
  await materials.folders.link(root)
  await vi.waitFor(() => expect(materials.state()).toMatchObject({ left: 2, failed: 0, held: [{ reason, count: 2 }] }))
  hash.mockImplementation((path) => sha256Of(path))
  await settle()
  expect(names()).toEqual(['灯塔', '海'])
})

it('leaves a file alone until nothing was written to it for a while', async () => {
  await link()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  for (const text of ['一半', '全部']) {
    await put('海.png', text)
    await utimes(join(root, '海.png'), new Date(), new Date())
    materials.folders.look()
    while (isLooking()) await nextTurn()
    await vi.advanceTimersByTimeAsync(1_400)
    expect(hashed).toEqual([])
  }
  await vi.advanceTimersByTimeAsync(100)
  await vi.waitFor(() => expect(names()).toEqual(['海']))
  expect(hashed).toEqual(['海.png'])
})

it('hears of what comes and goes while the library is open, in folders that are new as well', async () => {
  await link()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  /** Lets time go by until the library lists those alone. */
  const listed = (...expected: string[]) =>
    vi.waitFor(
      async () => {
        await vi.advanceTimersByTimeAsync(1_500)
        expect(names().toSorted()).toEqual(expected.toSorted())
      },
      { timeout: 4_000 },
    )
  await put('海.png')
  await put('新的/里面/灯塔.png')
  await listed('海', '灯塔')
  await put('新的/里面/港口.png')
  await listed('海', '灯塔', '港口')
  await rm(join(root, '新的'), { recursive: true })
  await listed('海')
})

it('finds out when the library is opened what happened while it was closed', async () => {
  await put('海.png')
  await link()
  await materials.close()
  await rm(join(root, '海.png'))
  await put('灯塔.png')
  materials = await openLibrary(join(dir, 'library'))
  await vi.waitFor(() => expect(names()).toEqual(['灯塔']))
})
