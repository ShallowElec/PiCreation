import { chmod, cp, mkdir, mkdtemp, open, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import { defaultRecipe } from '../shared/image'
import { collectionSchema, materialEntrySchema, materialQuerySchema, type AddedMaterial } from '../shared/materials'
import { KernelError } from '../shared/rpc'
import { sha256Of } from '../download'
import { isWhole } from '../materials-indexer/whole'
import { oklabOf } from './colour'
import { MaterialsIndex, VERSIONS, type Opened } from './indexFile'
import type { FileFacts, Materials } from './materials'
import { bytesOf, facts, made, openLibrary, reads } from './testing'

let dir = ''
let materials: Materials

const opened = (folder = join(dir, 'library')) => openLibrary(folder)

async function file(name: string): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, bytesOf(name))
  return path
}

type Said = Partial<z.input<typeof materialEntrySchema>>
const entry = async (name: string, said: Said = {}) => materialEntrySchema.parse({ path: await file(name), ...said })

/** Keeps a file of that name, a moment after the last, and answers the material's id. */
async function keep(name: string, said: Said = {}, collection?: string): Promise<string> {
  vi.advanceTimersByTime(1)
  const [added] = await materials.add([await entry(name, said)], collection)
  if (!added || 'reason' in added) throw new Error(added?.reason)
  return added.id
}

const search = (query: z.input<typeof materialQuerySchema> = {}) => materials.search(materialQuerySchema.parse(query))
const found = (query?: z.input<typeof materialQuerySchema>) => search(query).tiles.map((tile) => tile.name)
const save = (change: z.input<typeof collectionSchema>) => materials.saveCollection(collectionSchema.parse(change))
const collections = () => materials.state().collections.map(({ name, parent, count }) => ({ name, parent, count }))
const blobs = () => readdir(join(dir, 'library', 'blobs'))
const allRead = () => vi.waitFor(() => expect(materials.state().left).toBe(0), { timeout: 4_000 })
/** What stands in for the small picture that `thumbnail` answered. */
const textOf = (small: { bytes: Uint8Array } | null) => small?.bytes && String(Buffer.from(small.bytes))

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  dir = await mkdtemp(join(tmpdir(), 'picreation-materials-'))
  facts.clear()
  made.clear()
  reads.length = 0
  materials = await opened()
})

afterEach(async () => {
  await materials.close()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

describe('bringing files in', () => {
  it('keeps the same bytes once, with every way they came in, and says they are there', async () => {
    const path = await file('海.png')
    const web = { page: 'https://example.com/sea', title: '海边', author: '阿青' }
    const added = [
      await materials.add([materialEntrySchema.parse({ path, note: '反光' })]),
      await materials.add([materialEntrySchema.parse({ path, how: 'web', note: '别的', ...web })]),
      await materials.add([materialEntrySchema.parse({ path, how: 'web', ...web })]),
    ].flat() as Extract<AddedMaterial, { id: string }>[]
    expect(added.map((one) => one.was)).toEqual(['new', 'there', 'there'])
    expect(new Set(added.map((one) => one.id)).size).toBe(1)
    expect(await blobs()).toHaveLength(1)
    const [detail] = materials.details([added[0]!.id])
    expect(detail).toMatchObject({ name: '海', note: '反光', author: '阿青' })
    expect(detail?.sources).toMatchObject([
      { how: 'web', ...web },
      { how: 'dropped', name: '海.png' },
    ])
  })

  it('takes one back out of the 回收站 when its file is brought in again', async () => {
    const id = await keep('海.png')
    materials.delete([id])
    expect(await materials.add([await entry('海.png')])).toEqual([{ id, was: 'bin' }])
    expect(materials.state().counts).toEqual({ all: 1, unsorted: 1, bin: 0, results: 0 })
  })

  it('says why it does not take a file, takes the ones beside it, and leaves nothing of either behind', async () => {
    // Its small picture would be on its way, too, once it was read.
    facts.set('海.png', new Promise(() => {}))
    await mkdir(join(dir, 'folder'))
    const added = await materials.add([
      await entry('说明.txt'),
      materialEntrySchema.parse({ path: join(dir, 'gone.png') }),
      materialEntrySchema.parse({ path: join(dir, 'folder') }),
      await entry('海.png'),
    ])
    expect(added).toEqual([
      { reason: '不支持这种文件：素材库只收图片、视频和声音' },
      { reason: '文件已经不在了，请重新添加' },
      { reason: '不能添加文件夹' },
      { id: expect.any(String), was: 'new' },
    ])
    expect(await readdir(join(dir, 'library', 'incoming'))).toEqual([])
  })

  it('says that the disk is full when a file sent to it does not fit', async () => {
    // As the write of it fails.
    async function* body() {
      yield bytesOf('海.png')
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    }
    await expect(materials.upload(body())).rejects.toMatchObject({ code: 'unavailable', message: '磁盘空间不足，腾出空间后重试' })
    expect(await readdir(join(dir, 'library', 'incoming'))).toEqual([])
  })

  it.each([
    ['png', 'image', '\x89PNG\r\n'],
    ['jpg', 'image', '\xff\xd8\xff\xe1'],
    ['webp', 'image', 'RIFF\0\0\0\0WEBPVP8 '],
    ['gif', 'image', 'GIF89a'],
    ['avif', 'image', '\0\0\0\x1cftypmif1\0\0\0\0mif1avifmiaf'],
    ['heic', 'image', '\0\0\0\x18ftypheic\0\0\0\0mif1heic'],
    ['tif', 'image', 'II*\0'],
    ['svg', 'image', '\xef\xbb\xbf<?xml version="1.0"?>\n<!-- made by hand -->\n<svg xmlns="http://www.w3.org/2000/svg">'],
    ['mp4', 'video', '\0\0\0\x18ftypisom\0\0\0\0isomavc1'],
    ['mov', 'video', '\0\0\0\x14ftypqt  \0\0\0\0qt  '],
    ['webm', 'video', '\x1a\x45\xdf\xa3\x42\x82\x84webm'],
    ['mkv', 'video', '\x1a\x45\xdf\xa3\x42\x82\x88matroska'],
    ['avi', 'video', 'RIFF\0\0\0\0AVI LIST'],
    ['m4a', 'audio', '\0\0\0\x18ftypM4A \0\0\0\0M4A mp42'],
    ['mp3', 'audio', 'ID3\x04'],
    ['mp3', 'audio', '\xff\xfb\x90\x64'],
    ['aac', 'audio', '\xff\xf1\x50\x80'],
    ['flac', 'audio', 'fLaC'],
    ['ogg', 'audio', 'OggS'],
  ])('knows a file by its bytes, whatever it is called: %s', async (format, kind, bytes) => {
    const path = join(dir, 'file.bin')
    await writeFile(path, bytes, 'latin1')
    const [added] = await materials.add([materialEntrySchema.parse({ path })])
    expect(materials.details([(added as { id: string }).id])).toMatchObject([{ format, kind }])
  })

  it.each([
    ['a web page', '<!doctype html><html><svg></svg></html>'],
    ['a script', '<script>alert(1)</script>'],
    ['text of two bytes a character', '\xff\xfea\0b\0'],
    ['an archive', 'PK\x03\x04'],
    ['nothing', ''],
  ])('takes no file that is %s', async (_, bytes) => {
    const path = join(dir, 'picture.png')
    await writeFile(path, bytes, 'latin1')
    expect(await materials.add([materialEntrySchema.parse({ path })])).toMatchObject([{ reason: expect.stringContaining('不支持') }])
  })
})

describe('searching in words', () => {
  beforeEach(async () => {
    const night = save({ name: '夜色参考' })
    const harbour = save({ name: '港口', parent: night })
    const ferry = { title: '天星小轮', author: 'José がく', page: 'https://example.com/star-ferry' }
    await keep('渡轮.png', { note: '傍晚的霓虹灯，海面反光', ...ferry })
    const offers = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
    const recipe = defaultRecipe({ model: 'm', tier: 'standard', width: 64, height: 64, count: 1 }, offers, '雨夜的霓虹街道，35mm 胶片')
    const rain = await keep('街道.png', { recipe })
    materials.change([rain], { aspects: { add: ['light'] } })
    await keep('红伞.png', { author: 'Ｔｕｒｎｅｒ' }, harbour)
    await keep('录音机.wav', { note: '100%_完成' })
  })

  it.each([
    ['one character', '雨', ['街道']],
    ['one character of a 合集 above', '夜', ['红伞', '街道']],
    ['two characters', '霓虹', ['街道', '渡轮']],
    ['two characters of a 合集', '港口', ['红伞']],
    ['two characters of a mark', '光影', ['街道']],
    ['three characters', '录音机', ['录音机']],
    ['five characters of a prompt', '雨夜的霓虹', ['街道']],
    ['five characters of a note', '傍晚的霓虹', ['渡轮']],
    ['five characters no material has in a row', '雨夜霓虹街', []],
    ['four characters of a 合集 above', '夜色参考', ['红伞']],
    ['every word, long and short, wherever each is', '霓虹 天星小轮', ['渡轮']],
    ['a word in the item and one in its 合集', '红 夜色', ['红伞']],
    ['long words in the item and in its 合集, and a short one', 'turner 夜色参考 伞', ['红伞']],
    ['the page it came from', 'STAR-ferry', ['渡轮']],
    ['a file’s name with its extension', '渡轮.png', ['渡轮']],
    ['full-width letters as the plain ones', 'turner', ['红伞']],
    ['a name with accents by its plain letters', 'jose', ['渡轮']],
    ['plain letters by the ones with accents', 'Túrnér', ['红伞']],
    ['kana with their marks', 'がく', ['渡轮']],
    ['kana without marks as others', 'かく', []],
    ['signs that mean something to the index as themselves', '100%_', ['录音机']],
    ['a short sign of those', '%_', ['录音机']],
    ['a quotation mark', '"', []],
  ])('finds %s: %s', (_, text, names) => {
    expect(found({ text }).toSorted()).toEqual(names.toSorted())
  })

  it('finds a material by what is said of it now', async () => {
    const [ferry] = search({ text: '渡轮' }).tiles
    materials.change([ferry!.id], { name: '码头', note: '晨雾' })
    const [night] = materials.state().collections
    save({ id: night!.id, name: '黄昏' })
    expect([found({ text: '霓虹灯' }), found({ text: '晨雾' }), found({ text: '夜色' }), found({ text: '黄昏' })]).toEqual([
      [],
      ['码头'],
      [],
      ['红伞'],
    ])
  })
})

describe('filters, colours and likeness', () => {
  beforeEach(async () => {
    facts.set('横.png', { width: 4200, height: 1400, licence: 'CC BY 4.0' })
    facts.set('方.png', { width: 1000, height: 960 })
    facts.set('竖.png', { width: 600, height: 900 })
    facts.set('片.mp4', { width: 1920, height: 1080, duration: 12 })
    facts.set('歌.wav', { duration: 70 })
    for (const name of facts.keys()) await keep(name)
    await allRead()
  })

  it.each([
    [{ shape: ['wide'] }, ['横']],
    [{ shape: ['square', 'portrait'] }, ['方', '竖']],
    [{ shape: ['landscape'], kind: ['video'] }, ['片']],
    [{ size: ['huge', 'medium'] }, ['横', '方', '片']],
    [{ length: ['s15', 'longer'] }, ['片', '歌']],
    [{ format: ['png'], licence: ['CC BY 4.0'] }, ['横']],
    [{ kind: ['audio'], shape: ['square'] }, []],
  ])('keeps those that pass every filter: %j', (facets, names) => {
    const page = search({ facets })
    expect([page.tiles.map((tile) => tile.name).toSorted(), page.total]).toEqual([names.toSorted(), names.length])
  })

  it('counts a filter’s other values as if it were not asked, under every other filter', () => {
    const { facets, total } = search({ facets: { kind: ['image'], shape: ['square', 'portrait'] } })
    expect(total).toBe(2)
    expect(facets.shape).toEqual({ wide: 1, square: 1, portrait: 1 })
    expect(facets.kind).toEqual({ image: 2 })
    expect(facets.size).toEqual({ medium: 1, small: 1 })
  })

  it('orders by name as it is said, by size, and by when it was added, a page at a time', async () => {
    for (const name of ['Zoo.png', 'apple.png', '重庆 010.png', '安徽.png', '重庆 9.png']) await keep(name)
    const pictures = { facets: { kind: ['image'] } }
    expect(found({ ...pictures, order: 'name' })).toEqual(['安徽', '重庆 9', '重庆 010', '方', '横', '竖', 'apple', 'Zoo'])
    expect(found({ ...pictures, order: 'bytes', limit: 1 })).toEqual(['重庆 010'])
    expect(found({ ...pictures, order: 'oldest', limit: 2 })).toEqual(['横', '方'])
    expect(found({ ...pictures, offset: 1, limit: 2 })).toEqual(['安徽', '重庆 010'])
  })

  it('finds pictures near a colour, the nearest first, and of those as near the ones with more of it', async () => {
    const colour = (hex: string, share: number) => ({ colours: [{ ...oklabOf(hex), share }] })
    facts.set('暗红.png', colour('#8f1a22', 0.8))
    facts.set('一角红.png', colour('#c8202b', 0.3))
    facts.set('大红.png', colour('#c8202b', 0.8))
    facts.set('橙.png', colour('#d98a3a', 0.9))
    for (const name of ['暗红.png', '一角红.png', '大红.png', '橙.png']) await keep(name)
    await allRead()
    expect(found({ colour: '#C8202B' })).toEqual(['大红', '一角红', '暗红'])
  })

  it('marks pictures that look alike with how many there are, and finds more that look somewhat alike', async () => {
    facts.set('甲.png', { look: 'ff00ff00ff00ff00' })
    facts.set('乙.png', { look: 'ff00ff00ff00ff0f' })
    facts.set('丙.png', { look: 'ff00ff00ff000fff' })
    facts.set('丁.png', { look: '00ff00ff00ff00ff' })
    const [first, second] = [await keep('甲.png'), await keep('乙.png'), await keep('丙.png'), await keep('丁.png')]
    await allRead()
    const alike = () => materials.details([first])[0]!
    expect([alike().similar, alike().alike.map((tile) => tile.name)]).toEqual([1, ['乙']])
    expect([found({ like: { id: first } }), found({ like: { look: 'ff00ff00ff00ff00' } })]).toEqual([
      ['乙', '丙'],
      ['甲', '乙', '丙'],
    ])
    materials.delete([second])
    expect([alike().similar, alike().alike]).toEqual([0, []])
  })

  it('keeps with each picture the hundred that look most like it, whichever came first', async () => {
    const [look, other] = [{ look: 'ff00ff00ff00ff00' }, { look: 'ff00ff00ff00ff03' }]
    const names = ['先.png', ...Array.from({ length: 100 }, (_, n) => `${n}.png`), '后.png']
    for (const name of names) facts.set(name, name === '先.png' || name === '后.png' ? look : other)
    await materials.add(await Promise.all(names.map((name) => entry(name))))
    await allRead()
    const { tiles } = search({ like: look, limit: 200 })
    expect([tiles.length, new Set(tiles.map((tile) => tile.similar))]).toEqual([102, new Set([100])])
    const [first] = materials.details([tiles.find((tile) => tile.name === '先')!.id])
    expect(first!.alike[0]!.name).toBe('后')
  })
})

describe('合集', () => {
  it('counts what is in one and in those inside it, each once', async () => {
    const outer = save({ name: '外' })
    const inner = save({ name: '内', parent: outer })
    const first = await keep('一.png', {}, outer)
    await keep('二.png', {}, inner)
    materials.change([first], { collections: { add: [inner] } })
    expect(collections()).toEqual([
      { name: '外', parent: null, count: 2 },
      { name: '内', parent: outer, count: 2 },
    ])
    expect(found({ in: { collection: outer } })).toEqual(['二', '一'])
    expect(materials.state().counts.unsorted).toBe(0)
  })

  it('shows the newest picture in it as its cover, or the one chosen until that is deleted', async () => {
    const id = save({ name: '封面' })
    const [first] = [await keep('一.png', {}, id), await keep('二.png', {}, id), await keep('三.wav', {}, id)]
    const cover = () => search().tiles.find((tile) => tile.hash === materials.state().collections[0]?.cover)?.name
    await allRead()
    expect(cover()).toBe('二')
    save({ id, cover: first })
    expect(cover()).toBe('一')
    materials.delete([first])
    expect(cover()).toBe('二')
  })

  it('refuses to be put into itself or into one inside it', () => {
    const outer = save({ name: '外' })
    const inner = save({ name: '内', parent: outer })
    for (const parent of [outer, inner]) expect(() => save({ id: outer, parent })).toThrow('合集不能放进自己里面')
  })

  it('goes with those inside it and comes back with them, and what was in them stays', async () => {
    const outer = save({ name: '外' })
    const before = save({ name: '先删的', parent: outer })
    save({ name: '内', parent: outer })
    await keep('一.png', {}, outer)
    materials.deleteCollection(before)
    vi.advanceTimersByTime(1)
    materials.deleteCollection(outer)
    expect([collections(), found({ in: 'unsorted' })]).toEqual([[], ['一']])
    materials.restoreCollection(outer)
    expect(collections()).toEqual([
      { name: '外', parent: null, count: 1 },
      { name: '内', parent: outer, count: 0 },
    ])
  })

  it('keeps a search among them, which holds nothing itself', async () => {
    const kept = save({ name: '海', query: { text: '海' } })
    const id = await keep('海浪.png')
    expect(collections()).toEqual([{ name: '海', parent: null }])
    expect(() => materials.change([id], { collections: { add: [kept] } })).toThrow('保存的搜索里不能放素材或合集')
  })

  it('counts what kept searches find once nothing has changed for a second, or ten seconds after it was asked', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    const kept = save({ name: '海', query: { text: '海' } })
    let counts: Record<string, number> | undefined
    const ask = () => {
      counts = undefined
      void materials.countSaved().then((all) => (counts = all))
    }
    ask()
    await vi.advanceTimersByTimeAsync(900)
    await keep('海浪.png')
    await allRead()
    await vi.advanceTimersByTimeAsync(800)
    expect(counts).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    await vi.waitFor(() => expect(counts).toEqual({ [kept]: 1 }))
    const change = () => save({ id: kept, name: '海' })
    change()
    ask()
    for (let ms = 900; ms < 10_000; ms += 900) {
      await vi.advanceTimersByTimeAsync(900)
      expect(counts).toBeUndefined()
      change()
    }
    await vi.advanceTimersByTimeAsync(200)
    await vi.waitFor(() => expect(counts).toEqual({ [kept]: 1 }))
  })

  it('changes nothing when one of the materials named is gone', async () => {
    const id = await keep('一.png')
    const gone = '00000000-0000-4000-8000-000000000000'
    expect(() => materials.change([id, gone], { note: '改了' })).toThrow('素材已经不在了，刷新后重试')
    expect(materials.details([id, gone])).toMatchObject([{ id, note: '' }])
  })
})

describe('deleting', () => {
  it('hides a material until it is restored or the 回收站 is emptied, and only then deletes its file', async () => {
    const [kept, gone] = [await keep('留.png'), await keep('删.png')]
    materials.delete([kept, gone])
    expect([found(), found({ in: 'bin' }).toSorted(), (await blobs()).length]).toEqual([[], ['删', '留'].toSorted(), 2])
    materials.restore([kept])
    await materials.empty()
    expect([found(), found({ in: 'bin' }), await blobs()]).toEqual([['留'], [], [`${search().tiles[0]!.hash}.png`]])
  })

  it('empties the 回收站 of the materials named alone, and of nothing that is not in it', async () => {
    const [one, two, kept] = [await keep('一.png'), await keep('二.png'), await keep('留.png')]
    materials.delete([one, two])
    await materials.empty([one, kept])
    expect([found(), found({ in: 'bin' }), (await blobs()).length]).toEqual([['留'], ['二'], 2])
  })

  it('leaves what is taken back while the 回收站 is emptied, and says of the rest that it is too late', async () => {
    // It is emptied 500 at a time.
    const entries = await Promise.all(Array.from({ length: 501 }, (_, n) => entry(`${n}.png`)))
    const ids = (await materials.add(entries)).map((one) => ('id' in one ? one.id : one.reason))
    const [first, last] = [ids[0]!, ids[500]!]
    materials.delete(ids)
    const emptied = materials.empty()
    await vi.waitFor(async () => expect((await blobs()).length).toBeLessThan(501), { interval: 1 })
    expect(() => materials.restore([first])).toThrow('已彻底删除，无法恢复')
    expect(() => materials.restore([first, last])).toThrow('1 个素材已彻底删除，无法恢复')
    await emptied
    expect([found(), (await blobs()).length, found({ in: 'bin' })]).toEqual([['500'], 1, []])
    expect(() => materials.restore([first])).toThrow('已彻底删除，无法恢复')
  })

  it('is emptied though something made of a file cannot be deleted, as a program has it open', async () => {
    await materials.close()
    const dropped = () => Promise.reject(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }))
    materials = await openLibrary(join(dir, 'library'), { dropped })
    const ids = [await keep('一.png'), await keep('二.png')]
    await allRead()
    await mkdir(join(dir, 'library', 'derived', '64', `${search().tiles[0]!.hash}.webp`), { recursive: true })
    materials.delete(ids)
    await materials.empty()
    expect([found({ in: 'bin' }), await blobs()]).toEqual([[], []])
  })

  it('is emptied but for a file that cannot be deleted now, which it names, and which the next time deletes', async () => {
    const held = await keep('占用.png')
    const at = join(dir, 'library', 'blobs', (await blobs())[0]!)
    materials.delete([held, await keep('二.png'), await keep('三.png')])
    // What a program that has it open does on Windows alone: a folder is no file to delete anywhere.
    await rm(at)
    await mkdir(at)
    await expect(materials.empty()).rejects.toThrow(/^「占用」没有删除：需要文件，不是文件夹$/)
    expect([found({ in: 'bin' }), await blobs()]).toEqual([['占用'], [basename(at)]])
    await rmdir(at)
    await materials.empty()
    expect(found({ in: 'bin' })).toEqual([])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says why, and of how many, none could be deleted', async () => {
    materials.delete([await keep('一.png'), await keep('二.png')])
    await chmod(join(dir, 'library', 'blobs'), 0o555)
    try {
      await expect(materials.empty()).rejects.toThrow(/^「.」等 2 个素材没有删除：没有读写这个文件或文件夹的权限$/)
    } finally {
      await chmod(join(dir, 'library', 'blobs'), 0o755)
    }
    expect([found({ in: 'bin' }).length, (await blobs()).length]).toEqual([2, 2])
  })

  it('deletes for good what has been in the 回收站 for 30 days', async () => {
    materials.delete([await keep('旧.png')])
    vi.setSystemTime(Date.now() + 29 * 24 * 3_600_000)
    expect((await materials.refresh()).counts.bin).toBe(1)
    vi.setSystemTime(Date.now() + 2 * 24 * 3_600_000)
    expect([(await materials.refresh()).counts.bin, await blobs()]).toEqual([0, []])
  })
})

describe('reading files', () => {
  it.each([
    ['图片已损坏', new KernelError('refused', '图片已损坏')],
    ['没有读取这个文件的权限', Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' })],
    ['读取时出错', new Error('SQLITE_IOERR: disk I/O error')],
  ])('says why one could not be read, goes on with the rest, and reads it again when asked: %s', async (reason, error) => {
    facts.set('坏.png', error)
    facts.set('好.png', { width: 800, height: 600 })
    const bad = await keep('坏.png')
    await keep('好.png')
    await allRead()
    expect(materials.problems()).toEqual([{ id: bad, name: '坏', reason }])
    expect(search({ order: 'oldest' }).tiles).toMatchObject([
      { state: 'failed', reason },
      { state: 'ready', width: 800, height: 600 },
    ])
    facts.set('坏.png', { width: 10, height: 10 })
    materials.retry()
    await allRead()
    expect([materials.state().failed, materials.details([bad])[0]?.width]).toEqual([0, 10])
  })

  it.each([
    ['its reader', () => void facts.set('海.png', Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))],
    ['the index', () => void made.set('海.png', { prompt: '海'.repeat(9_000), from: 'a file' })],
  ])(
    'waits while the disk is full for %s, says so of what is brought in, and goes on when a page opens the library once there is room',
    async (_, fill) => {
      const index = vi.spyOn(MaterialsIndex, 'open')
      await materials.close()
      materials = await opened()
      const { index: db } = (await index.mock.results[0]!.value) as Opened
      index.mockRestore()
      const read = Promise.withResolvers<void>()
      facts.set(
        '先.png',
        read.promise.then(() => ({})),
      )
      const [first] = [await keep('先.png'), await keep('海.png')]
      db.run(`PRAGMA max_page_count = ${db.get<{ page_count: number }>('PRAGMA page_count')!.page_count}`)
      const reason = '磁盘空间不足，腾出空间后重试'
      const note = '说'.repeat(9_000)
      const long = await entry('长.png', { note })
      expect(await materials.add([long])).toEqual([{ reason }])
      expect(() => materials.change([first], { note })).toThrow(reason)
      fill()
      read.resolve()
      await vi.waitFor(() => expect(materials.state()).toMatchObject({ failed: 0, held: [{ reason }] }))
      db.run('PRAGMA max_page_count = 1000000')
      facts.clear()
      await materials.refresh()
      await allRead()
      expect([materials.state().failed, materials.problems(), (await materials.add([long]))[0]]).toMatchObject([0, [], { was: 'new' }])
    },
  )

  it('gives a reader as many files at a time as it takes, and goes on with pictures while videos are read', async () => {
    for (const name of ['一.mp4', '二.mp4', '三.mp4']) facts.set(name, new Promise(() => {}))
    for (const name of ['一.mp4', '二.mp4', '三.mp4', '图.png']) await keep(name)
    await vi.waitFor(() => expect(materials.state().left).toBe(3))
    expect(reads).toEqual(['一.mp4', '二.mp4', '图.png'])
  })

  it('reads next what someone wants to see, the last one asked for first, and shows it', async () => {
    const first = Promise.withResolvers<FileFacts>()
    const names = Array.from({ length: 10 }, (_, n) => `${n + 1}.png`)
    for (const name of names) {
      facts.set(name, name === '1.png' ? first.promise : { width: 8, height: 8 })
      await keep(name)
    }
    const { tiles } = search({ order: 'oldest' })
    const shown = [2, 4].map((n) => materials.thumbnail(tiles[n - 1]!.hash, 512))
    first.resolve({ width: 8, height: 8 })
    expect((await Promise.all(shown)).map(textOf)).toEqual(['small 2.png', 'small 4.png'])
    await allRead()
    expect(reads.map((name) => parseInt(name))).toEqual([1, 4, 2, 10, 9, 8, 7, 6, 5, 3])
  })

  it('answers who waits to see a file after ten seconds, or once three more came after them, as it stands then', async () => {
    facts.set('图.png', new Promise(() => {}))
    await keep('图.png')
    const { hash } = search().tiles[0]!
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const answers: unknown[] = []
    const asked = [1, 2, 3, 4].map(async (n) => answers.push([n, await materials.thumbnail(hash, 512)]))
    await asked[0]
    await vi.advanceTimersByTimeAsync(9_999)
    expect(answers).toEqual([[1, null]])
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all(asked)
    expect(answers.slice(1)).toEqual([2, 3, 4].map((n) => [n, null]))
  })

  it('has files wait for what their reader is missing, tells for what, and tries again once it may be there', async () => {
    const reason = '未安装：生成视频和音频的封面需要 FFmpeg'
    for (const name of ['先.mp4', '后.wav']) facts.set(name, new KernelError('unavailable', reason))
    await keep('先.mp4')
    await vi.waitFor(() => expect(materials.state().held).toEqual([{ reason, count: 1 }]))
    await keep('后.wav')
    await keep('图.png')
    await vi.waitFor(() => expect(materials.state()).toMatchObject({ left: 2, failed: 0, held: [{ reason, count: 2 }] }))
    expect(search().tiles.map(({ state, reason: why }) => [state, why])).toEqual([
      ['ready', undefined],
      ['waiting', reason],
      ['waiting', reason],
    ])
    facts.clear()
    materials.read()
    await allRead()
    expect([reads, materials.state().held]).toEqual([['先.mp4', '图.png', '后.wav', '先.mp4'], []])
  })

  it('takes a file for what is in it, whatever its format may hold', async () => {
    facts.set('歌.mp4', { kind: 'audio', duration: 70 })
    const id = await keep('歌.mp4')
    await allRead()
    expect([materials.details([id])[0]?.kind, found({ facets: { kind: ['audio'] } })]).toEqual(['audio', ['歌']])
  })

  it('shows the small picture made of a file when it was read, and none of a sound', async () => {
    facts.set('片.mp4', { width: 1920, height: 1080 })
    for (const name of ['片.mp4', '歌.wav']) await keep(name)
    await allRead()
    const shown = await Promise.all(search({ order: 'oldest' }).tiles.map((tile) => materials.thumbnail(tile.hash, 512)))
    expect(shown.map(textOf)).toEqual(['small 片.mp4', undefined])
  })

  describe('shown wider than it was read', () => {
    let hash = ''
    const wide = async () => {
      const shown = await materials.thumbnail(hash, 1024)
      return [textOf(shown), shown?.lasting]
    }
    beforeEach(async () => {
      facts.set('图.png', { width: 2000, height: 1000 })
      await keep('图.png')
      await allRead()
      hash = search().tiles[0]!.hash
    })

    it('is made by its reader, once for all who ask', async () => {
      expect(await Promise.all([wide(), wide(), wide()])).toEqual(Array.from({ length: 3 }, () => ['wide 图.png', true]))
      expect([await wide(), reads]).toEqual([
        ['wide 图.png', true],
        ['图.png', '图.png'],
      ])
    })

    it('is as small as it was read when it cannot be made, which is not tried twice', async () => {
      facts.set('图.png', new KernelError('refused', '读取时出错'))
      expect([await wide(), await wide(), reads]).toEqual([
        ['small 图.png', false],
        ['small 图.png', false],
        ['图.png', '图.png'],
      ])
      expect(await readdir(join(dir, 'library', 'incoming'))).toEqual([])
    })

    it('is as small as it was read for who waited ten seconds, and wide once it is made', async () => {
      const { promise, resolve } = Promise.withResolvers<FileFacts>()
      facts.set('图.png', promise)
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      const asked = wide()
      await vi.waitFor(() => expect(reads).toHaveLength(2))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await asked).toEqual(['small 图.png', false])
      resolve({ width: 2000, height: 1000 })
      expect(await wide()).toEqual(['wide 图.png', true])
    })
  })

  it('makes small pictures that someone cleared away again', async () => {
    facts.set('图.png', { width: 8, height: 8 })
    await keep('图.png')
    await allRead()
    await rm(join(dir, 'library', 'derived'), { recursive: true })
    expect(textOf(await materials.thumbnail(search().tiles[0]!.hash, 512))).toBe('small 图.png')
  })

  it('does not take what a file deleted for good while it was read says for what the next one does', async () => {
    const { promise, resolve } = Promise.withResolvers<FileFacts>()
    facts.set('先.png', promise)
    materials.delete([await keep('先.png')])
    await materials.empty()
    const next = await keep('后.png')
    resolve({ width: 100, height: 100 })
    await allRead()
    expect(materials.details([next])[0]).not.toHaveProperty('width')
  })

  it('lets what a person or a page said of the author and licence win over what the file says', async () => {
    facts.set('海.png', { author: '文件里的作者', licence: 'CC BY 4.0' })
    const id = await keep('海.png', { author: '阿青' })
    await allRead()
    expect(materials.details([id])).toMatchObject([{ author: '阿青', licence: 'CC BY 4.0' }])
  })
})

describe('what a material was made with', () => {
  it('is what its file says, and is searched, until it is kept with a recipe of a card', async () => {
    made.set('海.png', { prompt: '灯塔与海', from: 'A1111 / Forge 参数' })
    const id = await keep('海.png')
    await allRead()
    expect([found({ text: '灯塔' }), materials.details([id])[0]?.made]).toEqual([
      ['海'],
      { prompt: '灯塔与海', from: 'A1111 / Forge 参数' },
    ])
    const offers = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
    const recipe = defaultRecipe({ model: 'm', tier: 'standard', width: 64, height: 64, count: 1 }, offers, '晨雾')
    await keep('海.png', { recipe })
    expect(materials.details([id])[0]).toMatchObject({ made: { prompt: '晨雾' }, recipe })
  })

  it('is kept and searched no further than anyone writes, and not to the middle of a character', async () => {
    made.set('海.png', { prompt: `${'灯塔与海'.padEnd(19_999, '。')}🌊末尾的字` })
    const id = await keep('海.png')
    await allRead()
    expect([found({ text: '灯塔与海' }), found({ text: '末尾的字' })]).toEqual([['海'], []])
    expect(materials.details([id])[0]?.made?.prompt).toMatch(/^灯塔与海。{19995}$/)
  })
})

describe('the index', () => {
  const index = (folder = 'library') => join(dir, folder, 'index.sqlite')
  /** When the copy of it was made. */
  const copied = () => vi.waitFor(async () => (await stat(join(dir, 'library', 'index.backup.sqlite'))).mtimeMs)
  /** A copy of the folder of the library as it is while open, which is how a power cut leaves it. */
  const cutOff = async () => {
    // What is being written while it is copied may be gone the next moment.
    await allRead()
    await copied()
    await cp(join(dir, 'library'), join(dir, 'cut'), { recursive: true, preserveTimestamps: true })
    await materials.close()
    return join(dir, 'cut')
  }
  /** Writes over a page of `table` in the index of the library in `folder`, which nobody has open. */
  const damage = async (table: string, folder?: string) => {
    const db = new DatabaseSync(index(folder))
    const { page, size } = db.prepare('SELECT max(pageno) AS page, pgsize AS size FROM dbstat WHERE name = ?').get(table) as {
      page: number
      size: number
    }
    db.close()
    const handle = await open(index(folder), 'r+')
    await handle.write(Buffer.alloc(size, 0xff), 0, size, (page - 1) * size)
    await handle.close()
  }
  /** The library opened again after its index was written over. */
  const broken = async () => {
    await materials.close()
    await writeFile(index(), 'not an index '.repeat(1000))
    return opened()
  }

  it('is copied an hour after its last copy when something was sorted since', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    await keep('海.png')
    await vi.advanceTimersByTimeAsync(1)
    const first = await copied()
    save({ name: '整理过' })
    await vi.advanceTimersByTimeAsync(3_500_000)
    expect(await copied()).toBe(first)
    await vi.advanceTimersByTimeAsync(200_000)
    await vi.waitFor(async () => expect(await copied()).toBeGreaterThan(first))
    materials = await broken()
    expect(collections()).toMatchObject([{ name: '整理过' }])
  })

  it('gives way to its copy when it cannot be read, and files the copy lacks are found again', async () => {
    // The first copy starts once this turn of the event loop is over, so it has all three.
    const early = await keep('早.png')
    const id = save({ name: '夜色' })
    materials.change([early], { collections: { add: [id] } })
    await copied()
    await keep('晚.png', {}, id)
    materials = await broken()
    expect(found({ in: { collection: id } })).toEqual(['早'])
    expect(found({ in: 'unsorted' })).toEqual(['找回的素材'])
    expect(materials.state().restored).toEqual({ from: expect.any(Number), found: 1 })
  })

  it('is made anew from the files when there is no copy of it either', async () => {
    await keep('海.png')
    await copied()
    await materials.close()
    for (const name of ['index.sqlite', 'index.backup.sqlite']) await rm(join(dir, 'library', name))
    materials = await opened()
    expect([found(), materials.state().restored]).toEqual([['找回的素材'], { from: null, found: 1 }])
  })

  it('does not list a material whose file was deleted for good after the copy in its place was made', async () => {
    const id = await keep('海.png')
    await copied()
    materials.delete([id])
    await materials.empty()
    materials = await broken()
    expect(materials.state()).toMatchObject({ counts: { all: 0, bin: 0 }, restored: { found: 0 } })
  })

  it('answers at once after an end that did not close it, and gives way to its copy if it turns out to be damaged', async () => {
    const id = await keep('海.png', { note: '反光' })
    const from = await copied()
    const cut = await cutOff()
    await damage('item_text_content', 'cut')
    materials = await opened(cut)
    expect([materials.state().restored, found()]).toEqual([undefined, ['海']])
    await vi.waitFor(() => expect(materials.state().restored).toEqual({ from, found: 0 }))
    expect(materials.details([id])).toMatchObject([{ note: '反光' }])
  })

  it('never takes the place of its good copy when it is damaged, not at this start nor at the next', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const id = await keep('海.png', { note: '反光' })
    await vi.advanceTimersByTimeAsync(1)
    const from = await copied()
    await materials.close()
    await damage('item_text_content')
    materials = await opened()
    save({ name: '之后整理的' })
    await vi.advanceTimersByTimeAsync(3_700_000)
    await vi.waitFor(() => expect(materials.state().restored).toEqual({ from, found: 0 }))
    expect(await copied()).toBe(from)
    for (let start = 0; start < 2; start++) {
      await materials.close()
      materials = await opened()
      expect(materials.details([id])).toMatchObject([{ note: '反光' }])
    }
  })

  it('gives way to its copy as soon as something cannot be done because it is damaged', async () => {
    const id = await keep('海.png', { note: '反光' })
    await copied()
    await materials.close()
    await damage('item_text_content')
    materials = await opened()
    expect(() => materials.change([id], { note: '改了' })).toThrow(/^素材库正在恢复，请稍候$/)
    await vi.waitFor(() => expect(materials.state().restored).toMatchObject({ found: 0 }))
    materials.change([id], { note: '又改了' })
    expect(found({ text: '又改了' })).toEqual(['海'])
  })

  it('gives way to its copy when it is found to be damaged while it is being opened', async () => {
    const id = await keep('海.png', { note: '反光' })
    await copied()
    await materials.close()
    await damage('project')
    materials = await opened()
    await vi.waitFor(() => expect(materials.state().restored).toMatchObject({ found: 0 }))
    expect(materials.details([id])).toMatchObject([{ note: '反光' }])
  })

  it('that is damaged says that the disk is full when its copy has no room, and gives way to it once there is some', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const id = await keep('海.png', { note: '反光' })
    await vi.advanceTimersByTimeAsync(1)
    const from = await copied()
    await materials.close()
    await damage('item_text_content')
    materials = await opened()
    save({ name: '之后整理的' })
    const full = Object.assign(new Error(`ENOSPC: no space left on device, copyfile '${dir}'`), { code: 'ENOSPC' })
    vi.spyOn(MaterialsIndex.prototype, 'replace').mockRejectedValueOnce(full)
    expect(() => materials.change([id], { note: '改了' })).toThrow()
    await vi.waitFor(() => expect(() => materials.state()).toThrow(/^磁盘空间不足，腾出空间后重试$/))
    await materials.refresh()
    await vi.waitFor(() => expect(materials.state().restored).toEqual({ from, found: 0 }))
    expect(materials.details([id])).toMatchObject([{ note: '反光' }])
    save({ name: '又整理的' })
    await vi.advanceTimersByTimeAsync(3_700_000)
    await vi.waitFor(async () => expect(await copied()).toBeGreaterThan(from))
  })

  it('is closed without waiting for the copy that is being made of it, of which nothing is left', async () => {
    await materials.close()
    const { promise: made, reject: end } = Promise.withResolvers<boolean>()
    const whole = async (_: string, to = '') => {
      for (const part of ['', '-journal']) await writeFile(to + part, '')
      return made
    }
    materials = await openLibrary(join(dir, 'library'), { whole })
    const copies = async () => (await readdir(join(dir, 'library'))).filter((name) => name.startsWith('index.backup'))
    save({ name: '整理过' })
    await vi.waitFor(async () => expect(await copies()).toHaveLength(2))
    await materials.close(async () => end(new KernelError('unavailable', '素材库已关闭')))
    expect(await copies()).toEqual([])
  })

  it('is copied in an hour when it could not be this time, though nothing was sorted since', async () => {
    await materials.close()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    let isFull = true
    const whole = async (path: string, to?: string) => {
      if (to && isFull) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return isWhole(path, to)
    }
    materials = await openLibrary(join(dir, 'library'), { whole })
    save({ name: '整理过' })
    await vi.advanceTimersByTimeAsync(1)
    isFull = false
    await vi.advanceTimersByTimeAsync(3_600_000)
    await copied()
    materials = await broken()
    expect(collections()).toMatchObject([{ name: '整理过' }])
  })

  it('after an end that did not close it, takes in a file it lacks and ends a deletion, but keeps what was said of a lost file', async () => {
    const [lost, thrown] = [await keep('丢.png', { note: '说明' }), await keep('删.png')]
    materials.delete([thrown])
    const cut = await cutOff()
    for (const name of await readdir(join(cut, 'blobs'))) await rm(join(cut, 'blobs', name))
    const late = await file('晚.png')
    await cp(late, join(cut, 'blobs', `${await sha256Of(late)}.png`))
    materials = await opened(cut)
    await vi.waitFor(() => expect(materials.state().restored).toEqual({ found: 1 }))
    expect([found().toSorted(), found({ in: 'bin' })]).toEqual([['丢', '找回的素材'].toSorted(), []])
    expect(materials.details([lost])).toMatchObject([{ note: '说明' }])
  })

  it('has names sorted anew when it was written with another ICU', async () => {
    for (const name of ['一.png', '安徽.png', '重庆.png']) await keep(name)
    await materials.close()
    const db = new DatabaseSync(index())
    db.exec("UPDATE item SET by_name = name; UPDATE meta SET value = 1 WHERE name = 'icu'")
    db.close()
    materials = await opened()
    expect(found({ order: 'name' })).toEqual(['安徽', '重庆', '一'])
  })

  describe('of an earlier version', () => {
    /** Makes `item` anew, as SQLite can add no constraint to a table that is there. */
    const REMADE = `CREATE TABLE remade AS SELECT * FROM item; DROP TABLE item;
      CREATE TABLE item (key INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, file INTEGER, name TEXT NOT NULL CHECK (name <> 'no'));
      INSERT INTO item SELECT key, id, file, name FROM remade; DROP TABLE remade;`
    const count = (table: string) => `(SELECT count(*) FROM ${table}) AS ${table}`
    /** The index of a library with something in it, taken through one more step. */
    const upgraded = async (step: string) => {
      await keep('海.png', { how: 'web' }, save({ name: '夜色' }))
      await materials.close()
      return MaterialsIndex.open(join(dir, 'library'), { whole: isWhole, damaged: () => {}, versions: [...VERSIONS, step] })
    }

    it('keeps what points into a table that is made anew, and is there as it was', async () => {
      const { index: now, was } = await upgraded(REMADE)
      expect(now.get(`SELECT ${['item', 'member', 'source'].map(count).join()}`)).toEqual({ item: 1, member: 1, source: 1 })
      now.close()
      const before = new DatabaseSync(join(dir, 'library', 'index.before.sqlite'), { readOnly: true })
      expect([was, before.prepare('PRAGMA user_version').get()]).toEqual(['kept', { user_version: VERSIONS.length }])
      before.close()
    })

    it('stays as it is when the step would leave something that points to nothing', async () => {
      await expect(upgraded(`${REMADE} DELETE FROM item;`)).rejects.toThrow('point to nothing')
      materials = await opened()
      expect([found(), collections()]).toEqual([['海'], [{ name: '夜色', parent: null, count: 1 }]])
    })
  })

  it('of a newer app is left as it is, and every call says so', async () => {
    await keep('海.png')
    await materials.close()
    const version = (set?: number) => {
      const db = new DatabaseSync(index())
      if (set) db.exec(`PRAGMA user_version = ${set}`)
      const { user_version: now } = db.prepare('PRAGMA user_version').get()!
      db.close()
      return now
    }
    version(99)
    materials = await opened()
    expect(() => materials.state()).toThrow('素材库由更新版本的 PiCreation 写入：更新 PiCreation 后再打开')
    expect([version(), (await blobs()).length]).toEqual([99, 1])
  })
})
