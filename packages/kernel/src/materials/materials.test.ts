import { readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import { defaultRecipe } from '../shared/image'
import {
  collectionSchema,
  MATERIAL_FORMATS,
  materialEntrySchema,
  materialQuerySchema,
  type AddedMaterial,
  type MaterialDetail,
} from '../shared/materials'
import { KernelError } from '../shared/rpc'
import { oklabOf } from './colour'
import { Materials, type FileFacts, type MaterialsIndexer } from './materials'

let dir = ''
let materials: Materials
/** What reading each file finds, by its name, or why it cannot be read. */
const facts = new Map<string, FileFacts | Error | Promise<FileFacts>>()
/** What each file says it was made with, by its name. */
const made = new Map<string, MaterialDetail['made']>()
/** The files read so far, by name, in turn. */
const reads: string[] = []

/** How a file of each kind begins. Its name follows, so that no two are alike and the reader below knows them apart. */
const HEAD: Record<string, string> = {
  '.png': '\x89PNG',
  '.mp4': '\0\0\0\x14ftypisom\0\0\0\0isom',
  '.wav': 'RIFF\0\0\0\0WAVE',
  '.txt': 'text ',
}
const headOf = (name: string) => Buffer.from(HEAD[extname(name)] ?? '', 'latin1')

/** The name the file at `path` was made with, which follows its head. */
const nameOf = (path: string) => {
  const bytes = readFileSync(path)
  const head = Object.values(HEAD).find((known) => bytes.subarray(0, known.length).equals(Buffer.from(known, 'latin1'))) ?? ''
  return bytes.subarray(head.length).toString()
}
/** Reads the files of `kinds`, `atOnce` at a time. */
const reader = (atOnce: number, ...kinds: string[]): MaterialsIndexer => ({
  formats: Object.keys(MATERIAL_FORMATS).filter((format) => kinds.includes(MATERIAL_FORMATS[format]!.kind)),
  atOnce,
  width: 512,
  async read(path, small) {
    const name = nameOf(path)
    reads.push(name)
    const found = (await facts.get(name)) ?? {}
    if (found instanceof Error) throw found
    if (small) await writeFile(small, `small ${name}`)
    return found
  },
})

async function opened(folder = join(dir, 'library')): Promise<Materials> {
  const library = new Materials({
    dir: folder,
    indexers: [reader(1, 'image'), reader(2, 'video', 'audio')],
    made: (path) => Promise.resolve(made.get(nameOf(path)) ?? null),
    changed: () => {},
    warn: () => {},
  })
  await library.open()
  return library
}

async function file(name: string): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, Buffer.concat([headOf(name), Buffer.from(name)]))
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
const allRead = () => vi.waitFor(() => expect(materials.state().left).toBe(0))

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
    expect(materials.state().counts).toEqual({ all: 1, unsorted: 1, bin: 0 })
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
    await keep('渡轮.png', { note: '傍晚的霓虹灯，海面反光', title: '天星小轮', page: 'https://example.com/star-ferry' })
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
    ['the page it came from', 'STAR-ferry', ['渡轮']],
    ['a file’s name with its extension', '渡轮.png', ['渡轮']],
    ['full-width letters as the plain ones', 'turner', ['红伞']],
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
    for (const name of ['重庆 10.png', '安徽.png', '重庆 9.png']) await keep(name)
    const pictures = { facets: { kind: ['image'] } }
    expect(found({ ...pictures, order: 'name' })).toEqual(['安徽', '重庆 9', '重庆 10', '方', '横', '竖'])
    expect(found({ ...pictures, order: 'bytes', limit: 1 })).toEqual(['重庆 10'])
    expect(found({ ...pictures, order: 'oldest', limit: 2 })).toEqual(['横', '方'])
    expect(found({ ...pictures, offset: 1, limit: 2 })).toEqual(['安徽', '重庆 10'])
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

  it('keeps a search among them, which counts what it finds now and holds nothing itself', async () => {
    const kept = save({ name: '海', query: { text: '海' } })
    const id = await keep('海浪.png')
    expect(collections()).toEqual([{ name: '海', parent: null, count: 1 }])
    expect(() => materials.change([id], { collections: { add: [kept] } })).toThrow('保存的搜索里不能放素材或合集')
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
    expect((await Promise.all(shown)).map((bytes) => String(Buffer.from(bytes!)))).toEqual(['small 2.png', 'small 4.png'])
    await allRead()
    expect(reads.map((name) => parseInt(name))).toEqual([1, 4, 2, 10, 9, 8, 7, 6, 5, 3])
  })

  it('answers who waits to see a file after ten seconds, or once three more came after them, as it stands then', async () => {
    facts.set('图.png', new Promise(() => {}))
    await keep('图.png')
    const { hash } = search().tiles[0]!
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const answers: [asked: number, bytes: Uint8Array | null][] = []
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
    expect(shown.map((bytes) => bytes && String(Buffer.from(bytes)))).toEqual(['small 片.mp4', null])
  })

  it('makes small pictures that someone cleared away again', async () => {
    facts.set('图.png', { width: 8, height: 8 })
    await keep('图.png')
    await allRead()
    await rm(join(dir, 'library', 'derived'), { recursive: true })
    expect(String(Buffer.from((await materials.thumbnail(search().tiles[0]!.hash, 512))!))).toBe('small 图.png')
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
})

describe('the index', () => {
  const index = () => join(dir, 'library', 'index.sqlite')
  /** When the copy of it was made. */
  const copied = () => vi.waitFor(async () => (await stat(join(dir, 'library', 'index.backup.sqlite'))).mtimeMs)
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

  it('is looked through after an end that did not close it, and replaced when it is damaged', async () => {
    for (let n = 0; n < 40; n++) await keep(`${n}.png`, { note: '一段说明'.repeat(50) })
    await copied()
    // As a power cut leaves it: the folder of a library that is open, then some of its pages written over.
    const cut = join(dir, 'cut')
    await cp(join(dir, 'library'), cut, { recursive: true })
    const left = new DatabaseSync(join(cut, 'index.sqlite'))
    left.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    left.close()
    const handle = await open(join(cut, 'index.sqlite'), 'r+')
    const { size } = await handle.stat()
    await handle.write(Buffer.alloc(16_384, 0xff), 0, 16_384, Math.floor(size / 2 / 4096) * 4096)
    await handle.close()
    await materials.close()
    materials = await opened(cut)
    expect(materials.state()).toMatchObject({ counts: { all: 40 }, restored: { found: expect.any(Number) } })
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
