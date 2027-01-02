import { existsSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import type { NodeRecord } from '@picreation/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FORMAT } from './formats'
import { KeptRuns } from './keptRuns'
import { OWNER } from './auth'
import { PrefsPersons } from './person'
import { PrefsStore } from './prefs'
import { lockProject } from './lock'
import { Project } from './project'
import { MOVING_NOW, Projects } from './projects'
import { emptyEpisode, filmEdit, filmPlace, readFilm } from './shared/film'
import { defaultRecipe, IMAGE, NOTHING_OFFERED } from './shared/image'
import { newScene, type SceneObject } from './shared/scene3d'
import { studioDefault } from './shared/studio'
import { emptyCut } from './shared/timeline'
import { Workspace } from './workspace'

// Lets a test put a folder on another disk, which rename cannot move a folder onto or off, have copying there end
// with something more once the copy is written, have removing a folder fail as Windows fails it while another
// program holds it, and have it never end, as when the app stops while it removes it.
const disk = vi.hoisted(() => ({
  other: undefined as string | undefined,
  afterCopy: undefined as (() => Promise<void>) | undefined,
  busy: undefined as ((path: string) => boolean) | undefined,
  renameFails: undefined as ((from: string, to: string) => boolean) | undefined,
  removeFails: undefined as ((path: string) => boolean) | undefined,
  asideFails: undefined as ((from: string, to: string) => boolean) | undefined,
  stops: undefined as ((path: string) => boolean) | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const onOther = (path: Parameters<typeof actual.rename>[0]) =>
    disk.other !== undefined && (String(path) === disk.other || String(path).startsWith(disk.other + sep))
  return {
    ...actual,
    rename: (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) =>
      disk.renameFails?.(String(from), String(to)) || disk.asideFails?.(String(from), String(to))
        ? Promise.reject(Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}'`), { code: 'EPERM' }))
        : onOther(from) === onOther(to)
          ? actual.rename(from, to)
          : Promise.reject(Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${String(from)}'`), { code: 'EXDEV' })),
    cp: async (...args: Parameters<typeof actual.cp>) => {
      await actual.cp(...args)
      await disk.afterCopy?.()
    },
    rm: (...args: Parameters<typeof actual.rm>) =>
      disk.stops?.(String(args[0]))
        ? new Promise<void>(() => undefined)
        : disk.removeFails?.(String(args[0])) || disk.busy?.(String(args[0]))
          ? Promise.reject(Object.assign(new Error(`EBUSY: resource busy or locked, rm '${String(args[0])}'`), { code: 'EBUSY' }))
          : actual.rm(...args),
  }
})

let root = ''
let folder = ''
let open: string | null = null
let workspace: Workspace
let persons: PrefsPersons
let library: Projects
let warn: (message: string) => void
let moved: (from: string, to: string) => Promise<void>
/** Each move the library told of, from where to where. */
let heard: [string, string][] = []

function newLibrary(moveJournal?: string): Projects {
  return new Projects({
    workspace,
    ...(moveJournal ? { moveJournal } : {}),
    persons,
    open: () => (open === null ? null : { dir: open, chosen: open }),
    close: () => {
      open = null
      return Promise.resolve()
    },
    moved,
    warn: (message) => warn(message),
  })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-projects-'))
  folder = join(root, 'projects')
  // Where the tests move projects to, as a folder a person chose, which the library does not make.
  for (const name of ['bigger', 'other disk']) await mkdir(join(root, name))
  open = null
  heard = []
  disk.other = undefined
  disk.afterCopy = undefined
  disk.busy = undefined
  disk.renameFails = undefined
  disk.removeFails = undefined
  disk.asideFails = undefined
  disk.stops = undefined
  moved = (from, to) => {
    heard.push([from, to])
    return Promise.resolve()
  }
  warn = (message) => {
    throw new Error(message)
  }
  workspace = new Workspace(folder, join(root, 'prefs.json'))
  const prefs = new PrefsStore(workspace)
  await prefs.load()
  persons = new PrefsPersons(prefs)
  library = newLibrary()
})

/** A folder without permissions only keeps out a process that is not root, on a system with POSIX permissions. */
const lockable = process.platform !== 'win32' && process.getuid?.() !== 0

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const asset = (n: number) => `${n.toString(16).padStart(64, '0')}.png`

const picture = (n: number, size: number): NodeRecord => ({
  id: `p${n}`,
  type: IMAGE,
  position: { x: n * 10, y: 0 },
  params: { name: `p${n}`, recipe: null, results: [{ asset: asset(n), width: 100, height: 50 }], current: 0, size, steps: [], outputs: {} },
})

async function project(dir: string, name = 'P', nodes: NodeRecord[] = []): Promise<string> {
  await mkdir(join(dir, 'assets'), { recursive: true })
  const document = { nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: {} }
  await writeFile(join(dir, 'project.json'), JSON.stringify({ version: FORMAT, app: '1.2.3', name, document }))
  return dir
}

/** A cross-volume move holder the app created before it stopped. */
async function moving(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '.picreation-moving'), 'PiCreation project move\n')
}

it('lists projects in the folder and recents outside it, which it marks as elsewhere', async () => {
  const a = await project(join(folder, 'A'))
  const b = await project(join(folder, 'B'))
  await mkdir(join(folder, 'not a project'))
  const outside = await project(join(root, 'elsewhere', 'C'))
  await library.opened(a, OWNER)
  await library.opened(outside, OWNER)
  open = a
  const listed = await library.list(OWNER)
  expect(listed.map((s) => [s.dir, s.opened, s.open, s.elsewhere])).toEqual([
    [outside, 0, false, true],
    [a, 1, true, undefined],
    [b, undefined, false, undefined],
  ])
})

it('lists the folders holding a project in a folder, and none in one that is gone', async () => {
  const before = join(root, 'before')
  const a = await project(join(before, 'A'))
  await mkdir(join(before, 'not a project'))
  await project(join(before, '.moving-abcdef'))
  expect([await library.projectsIn(before), await library.projectsIn(join(root, 'gone'))]).toEqual([[a], []])
})

it.each<[string, (gone: string) => Promise<unknown>]>([
  ['makes no new project', () => library.make(OWNER, '1.2.3')],
  ['brings none back from the trash', () => library.restore('A-20261222120000', OWNER)],
  ['moves none there', async (gone) => library.relocate([await project(join(folder, 'A'))], gone, OWNER)],
])('%s while the projects folder the person chose is gone, saying so, and does not make it', async (_, asked) => {
  const gone = join(root, '作品')
  workspace.projects = gone
  await expect(asked(gone)).rejects.toMatchObject({ code: 'folder-gone', message: '找不到项目文件夹「作品」' })
  expect(existsSync(gone)).toBe(false)
})

it('makes the app’s own projects folder when it is not there', async () => {
  expect([await library.make(OWNER, '1.2.3'), await readdir(folder)]).toEqual([join(folder, '未命名项目'), ['未命名项目']])
})

it('marks a recent whose folder is gone as missing', async () => {
  const gone = await project(join(root, 'elsewhere', 'D'))
  await library.opened(gone, OWNER)
  await rm(gone, { recursive: true })
  expect(await library.list(OWNER)).toMatchObject([{ dir: gone, missing: true }])
})

it('calls a recent that is gone or cannot be read what it was called when last listed', async () => {
  const gone = await project(join(root, '未命名项目 3'), '海边灯塔')
  const damaged = await project(join(root, '未命名项目 4'), '旧城')
  await library.opened(damaged, OWNER)
  await library.opened(gone, OWNER)
  await library.list(OWNER)
  await rm(gone, { recursive: true })
  await writeFile(join(damaged, 'project.json'), '{')
  // Told apart from the file last listed by its time, which a quick rewrite can leave the same.
  const later = new Date(Date.now() + 60_000)
  await utimes(join(damaged, 'project.json'), later, later)
  expect((await library.list(OWNER)).map((p) => p.name)).toEqual(['海边灯塔', '旧城'])
})

it('taking back that a project was opened leaves what else changed on the list meanwhile', async () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => join(folder, name)) as [string, string, string, string]
  for (const dir of [b, a]) await library.opened(dir, OWNER)
  await library.named({ [a]: 'A', [b]: 'B' }, OWNER)
  const back = await library.opened(b, OWNER)
  await library.named({ [b]: '改过的' }, OWNER)
  await library.opened(c, OWNER)
  await library.forget(a, OWNER)
  await back()
  expect(persons.get(OWNER)).toMatchObject({ lastProject: c, recentProjects: [c, b], projectNames: { [b]: 'B' } })
  const again = await library.opened(d, OWNER)
  await again()
  expect(persons.get(OWNER)).toMatchObject({ lastProject: c, recentProjects: [c, b], projectNames: { [b]: 'B' } })
})

it('taking back a project from a full list has the one it pushed off back, and once only', async () => {
  const recentProjects = Array.from({ length: 50 }, (_, n) => join(folder, `${n}`))
  const last = recentProjects[49]!
  await persons.patch(OWNER, { recentProjects })
  const back = await library.opened(join(folder, 'a'), OWNER)
  await back()
  expect(persons.get(OWNER).recentProjects).toEqual(recentProjects)
  const again = await library.opened(join(folder, 'a'), OWNER)
  await library.opened(last, OWNER)
  await again()
  expect(persons.get(OWNER).recentProjects?.filter((dir) => dir === last)).toEqual([last])
})

it('taking back the first project ever opened leaves none as the last', async () => {
  const back = await library.opened(join(folder, 'a'), OWNER)
  await back()
  expect(persons.get(OWNER)).toMatchObject({ recentProjects: [], projectNames: {} })
  expect(persons.get(OWNER).lastProject).toBeUndefined()
})

it.each([
  ['other JSON', { hello: 1 }],
  ['a list', []],
  ['a damaged format 12 node table', { version: 12, name: 'A', document: { nodes: [], edges: {} } }],
  ['a document with a card that is none', { version: FORMAT, name: 'A', document: { nodes: { a: 1 }, edges: {} } }],
])('lists a project whose file holds %s as damaged, as opening it says', async (_, json) => {
  const dir = await project(join(folder, 'A'))
  await writeFile(join(dir, 'project.json'), JSON.stringify(json))
  await expect(Project.open(dir, 'A', '1.2.3')).rejects.toThrow('项目文件已损坏，无法读取')
  expect(await library.list(OWNER)).toMatchObject([{ dir, problem: '项目文件已损坏，无法读取' }])
})

it('forgets a recent without touching its folder', async () => {
  const outside = await project(join(root, 'elsewhere', 'C'))
  await library.opened(outside, OWNER)
  await library.forget(outside, OWNER)
  expect(await library.list(OWNER)).toEqual([])
  expect(await readdir(outside)).toContain('project.json')
})

it('remembers the 50 projects opened last', async () => {
  for (let n = 0; n < 55; n++) await library.opened(join(root, `gone ${n}`), OWNER)
  const listed = await library.list(OWNER)
  expect(listed).toHaveLength(50)
  expect(listed[0]?.dir).toBe(join(root, 'gone 54'))
})

it('summarizes every episode and shows what the first shot with a picture shows as the project cover', async () => {
  const { film } = readFilm({})
  const blank = { number: '', action: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
  const source = (n: number) => ({ asset: asset(n), kind: 'image' as const, name: '画面' })
  const clip = {
    id: 'clip-1',
    name: '镜头 1',
    source: source(72),
    inFrame: 0,
    frames: 48,
    speed: 1,
    fit: 'cover' as const,
    transition: 'cut' as const,
    transitionFrames: 0,
    volume: 1,
  }
  const cuts = [{ ...emptyCut('cut-1'), clips: [clip] }]
  const story = (...ids: string[]) => ({ title: '潮汐来信', script: '', shots: ids.map((id) => ({ id, ...blank })) })
  const shown = picture(71, 1)
  const episodes = [
    { ...film.episodes[0]!, cuts, story: story('shot-1', 'shot-2') },
    { ...emptyEpisode('episode-2', '第 2 集'), cuts, story: story('shot-3') },
  ]
  const records = filmEdit(film, { ...film, episodes }, {}, 1).put.map(({ id, params }): NodeRecord => {
    return { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }
  })
  const cards = [picture(73, 1), { ...shown, params: { ...shown.params, shotId: 'shot-3' } }]
  await project(join(folder, 'Series'), '潮汐来信', [...records, ...cards])

  const [summary] = await library.list(OWNER)
  expect(summary).toMatchObject({ cover: asset(71), shots: 3, duration: 4, episodes: 2, pictures: 2 })
})

it('tells when each project was made, which saving it leaves as it was', async () => {
  const dir = await project(join(folder, 'A'))
  const { birthtimeMs: made } = await stat(dir)
  await rm(join(dir, 'project.json'))
  await project(dir, 'Saved again')
  expect(await library.list(OWNER)).toMatchObject([{ name: 'Saved again', created: made }])
})

it('reads a project again once its file changed', async () => {
  const dir = await project(join(folder, 'A'), 'Before')
  await library.list(OWNER)
  await project(dir, 'After')
  const later = new Date(Date.now() + 60_000)
  await utimes(join(dir, 'project.json'), later, later)
  expect((await library.list(OWNER))[0]?.name).toBe('After')
})

it.skipIf(!lockable)('lists the other projects when a project folder cannot be looked into', async () => {
  const a = await project(join(folder, 'A'))
  const recent = await project(join(folder, 'Recent'))
  const stranger = await project(join(folder, 'Stranger'))
  await library.opened(recent, OWNER)
  const warnings: string[] = []
  warn = (message) => warnings.push(message)
  await chmod(recent, 0)
  await chmod(stranger, 0)
  try {
    const listed = await library.list(OWNER)
    expect(listed.map((s) => [s.dir, s.problem])).toEqual([
      [recent, '没有读写这个文件或文件夹的权限'],
      [a, undefined],
    ])
    expect(warnings.toSorted()).toEqual([recent, stranger].map((at) => expect.stringMatching(`could not read ${at} .*EACCES`) as unknown))
  } finally {
    await chmod(recent, 0o755)
    await chmod(stranger, 0o755)
  }
})

it.skipIf(!lockable)('reads a project again once a failure to read it is gone', async () => {
  const dir = await project(join(folder, 'A'), 'A', [picture(1, 1)])
  await writeFile(join(dir, 'assets', asset(1)), 'x')
  await library.opened(dir, OWNER)
  await chmod(join(dir, 'assets'), 0)
  warn = () => {}
  try {
    expect((await library.list(OWNER))[0]?.problem).toBeDefined()
  } finally {
    await chmod(join(dir, 'assets'), 0o755)
  }
  const [summary] = await library.list(OWNER)
  expect(summary?.problem).toBeUndefined()
  expect(summary).toMatchObject({ pictures: 1, bytes: 1 })
})

it('refuses to trash the open project', async () => {
  open = await project(join(folder, 'A'))
  await expect(library.trash(open, OWNER)).rejects.toThrow('先打开其他项目')
  expect(await readdir(open)).toContain('project.json')
})

it('refuses to trash a project while it is copied to another disk, saying it moves', async () => {
  disk.other = join(root, 'other disk')
  const a = await project(join(folder, 'A'), 'A')
  let said: unknown
  disk.afterCopy = async () => {
    said = await library.trash(a, OWNER).catch((error: unknown) => (error as Error).message)
  }
  await library.relocate([a], join(root, 'other disk'), OWNER)
  expect(said).toBe(MOVING_NOW)
})

it('refuses to trash a project while an export reads it, and trashes it after', async () => {
  const a = await project(join(folder, 'A'))
  const said = await library.exporting(a, () => library.trash(a, OWNER).catch((error: unknown) => (error as Error).message))
  expect([said, await library.trash(a, OWNER)]).toEqual(['请等待导出完成', { batch: expect.stringMatching(/^A-/) }])
})

it.each([
  ['a project outside the projects folder', () => join(root, 'elsewhere', 'C')],
  ['the trash', () => join(folder, '.trash')],
  ['the projects folder itself', () => folder],
])('refuses to trash %s', async (_, dir) => {
  await project(dir())
  await expect(library.trash(dir(), OWNER)).rejects.toMatchObject({ code: 'refused' })
  expect(await readdir(dir())).toContain('project.json')
})

it('restores a trashed project under a free name when its name was taken', async () => {
  const b = await project(join(folder, 'B'), 'Old B')
  const { batch } = await library.trash(b, OWNER)
  await project(b, 'New B')
  await library.restore(batch, OWNER)
  expect(JSON.parse(await readFile(join(folder, 'B 2', 'project.json'), 'utf8'))).toMatchObject({ name: 'Old B' })
  expect(await readdir(join(folder, '.trash'))).toEqual([])
})

it('puts a restored project back where it was among the recent ones', async () => {
  const a = await project(join(folder, 'A'))
  const b = await project(join(folder, 'B'))
  await library.opened(b, OWNER)
  await library.opened(a, OWNER)
  const { batch } = await library.trash(b, OWNER)
  expect((await library.list(OWNER)).map((s) => s.opened)).toEqual([0])
  await library.restore(batch, OWNER)
  expect((await library.list(OWNER)).map((s) => [s.dir, s.opened])).toEqual([
    [a, 0],
    [b, 1],
  ])
})

const NO_BACKEND = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }

/** A picture made with `model` and the LoRA `lora`. */
const madeWith = (n: number, model: string, lora: string): NodeRecord => {
  const recipe = {
    ...defaultRecipe({ model, tier: 'high', width: 512, height: 512, count: 1 }, NO_BACKEND),
    loras: [{ id: lora, strength: 1 }],
  }
  return { ...picture(n, 256), params: { ...picture(n, 256).params, recipe } }
}

it('lists each project with the models and LoRAs its recipes name, the open one as it stands rather than as saved', async () => {
  await project(join(folder, 'A'), '海报', [madeWith(1, 'sha256:aa', 'path:/loras/ink.safetensors')])
  open = await project(join(folder, 'B'), '封面', [madeWith(2, 'sha256:aa', 'sha256:bb')])
  const live = { nodes: { p3: madeWith(3, 'sha256:cc', 'sha256:dd') }, edges: {} }
  const named = await library.models(OWNER, live, () => undefined)
  expect(named.sort((x, y) => x.name.localeCompare(y.name))).toEqual([
    { name: '封面', refs: ['sha256:cc', 'sha256:dd'] },
    { name: '海报', refs: ['sha256:aa', 'path:/loras/ink.safetensors'] },
  ])
})

it('moves projects into another folder, under a free name where theirs is taken, and the recent ones follow them', async () => {
  const a = await project(join(folder, 'A'), 'A')
  const b = await project(join(folder, 'B'), 'B')
  const into = join(root, 'bigger')
  await project(join(into, 'B'), 'Other B')
  await library.opened(a, OWNER)
  const moved = await library.relocate([a, b], into, OWNER)
  expect(moved).toEqual([
    { from: a, to: join(into, 'A') },
    { from: b, to: join(into, 'B 2') },
  ])
  expect([await readdir(folder), (await library.list(OWNER)).map((p) => p.dir)]).toEqual([[], [join(into, 'A')]])
})

it('clears its local rename record after a same-volume move completes', async () => {
  const journal = join(root, 'data', 'local-project-moves')
  const a = await project(join(folder, 'A'), 'A')
  library = newLibrary(journal)
  await library.relocate([a], join(root, 'bigger'), OWNER)
  expect(await readdir(journal)).toEqual([])
})

it('leaves an uncleared record without stopping recovery when its rename never happened', async () => {
  const journal = join(root, 'data', 'local-project-moves')
  const a = await project(join(folder, 'A'), 'A')
  const to = join(root, 'bigger', 'A')
  disk.renameFails = (from, destination) => from === a && destination === to
  library = newLibrary(journal)
  await expect(library.relocate([a], dirname(to), OWNER)).rejects.toThrow('EPERM')
  disk.renameFails = undefined
  disk.removeFails = (path) => dirname(path) === journal
  const warnings: string[] = []
  warn = (message) => void warnings.push(message)
  await library.recoverRelocations()
  expect([await readdir(journal), warnings]).toEqual([[expect.stringMatching(/\.json$/)], [expect.stringContaining('could not recover')]])
})

it('replays a renamed project’s outside state once after a restart', async () => {
  const journal = join(root, 'data', 'local-project-moves')
  const a = await project(join(folder, 'A'), 'A')
  const to = join(root, 'bigger', 'A')
  await library.opened(a, OWNER)
  moved = () => Promise.reject(new Error('the app stopped'))
  library = newLibrary(journal)
  await expect(library.relocate([a], dirname(to), OWNER)).rejects.toThrow('the app stopped')
  moved = (from, destination) => {
    heard.push([from, destination])
    return Promise.resolve()
  }
  library = newLibrary(journal)
  await library.recoverRelocations()
  await library.recoverRelocations()
  expect([persons.get(OWNER).lastProject, persons.get(OWNER).recentProjects, heard, await readdir(journal)]).toEqual([
    to,
    [to],
    [[a, to]],
    [],
  ])
})

it('leaves a rename record alone when another project replaced its destination', async () => {
  const journal = join(root, 'data', 'local-project-moves')
  const a = await project(join(folder, 'A'), 'A')
  const to = join(root, 'bigger', 'A')
  await library.opened(a, OWNER)
  moved = () => Promise.reject(new Error('the app stopped'))
  library = newLibrary(journal)
  await expect(library.relocate([a], dirname(to), OWNER)).rejects.toThrow('the app stopped')
  await rm(to, { recursive: true })
  await project(to, 'Replacement')
  const warnings: string[] = []
  warn = (message) => void warnings.push(message)
  library = newLibrary(journal)
  await library.recoverRelocations()
  expect([persons.get(OWNER).lastProject, heard, await readdir(journal), warnings]).toEqual([
    a,
    [],
    [expect.stringMatching(/\.json$/)],
    [expect.stringContaining('not the moved project')],
  ])
})

/** What another computer sharing the projects folder writes in a project it has open. */
const ELSEWHERE_LOCK = '4242\nanother-machine\n0\n工作室\n'

it.each([
  ['the open one', async () => (open = await project(join(folder, 'A')))],
  ['one no longer there', () => Promise.resolve(join(folder, 'Gone'))],
  [
    'one an export reads',
    async () => {
      const a = await project(join(folder, 'A'))
      void library.exporting(a, () => new Promise(() => undefined))
      return a
    },
  ],
  [
    'one another computer has open',
    async () => {
      const a = await project(join(folder, 'A'))
      await writeFile(join(a, '.lock'), ELSEWHERE_LOCK)
      return a
    },
  ],
])('moves the other projects into another folder and leaves %s out', async (_, made) => {
  const left = await made()
  const b = await project(join(folder, 'B'))
  expect(await library.relocate([left, b], join(root, 'bigger'), OWNER)).toEqual([{ from: b, to: join(root, 'bigger', 'B') }])
})

it('moves a project in under a free name where only a letter’s case tells its name from a folder there', async () => {
  const into = join(root, 'bigger')
  await mkdir(join(into, 'poster'), { recursive: true })
  const a = await project(join(folder, 'Poster'))
  expect(await library.relocate([a], into, OWNER)).toEqual([{ from: a, to: join(into, 'Poster 2') }])
})

/** Every file and folder in `dir`, by its path there, in order. */
const contents = async (dir: string) => (await readdir(dir, { recursive: true })).sort()

it('moves a project within a disk without the lock it takes to move it, which would tell another computer it is open', async () => {
  const into = join(root, 'bigger')
  const a = await project(join(folder, 'A'), 'A')
  await library.relocate([a], into, OWNER)
  expect(await contents(join(into, 'A'))).toEqual(['assets', 'project.json'])
})

it('moves a project to another disk by copying it, leaving it only at its new place, with its files and their times', async () => {
  const into = join(root, 'other disk')
  disk.other = into
  const a = await project(join(folder, 'A'), 'A')
  await writeFile(join(a, 'assets', asset(1)), 'picture')
  await utimes(join(a, 'assets', asset(1)), 1_000_000, 1_000_000)
  expect(await library.relocate([a], into, OWNER)).toEqual([{ from: a, to: join(into, 'A') }])
  const file = join(into, 'A', 'assets', asset(1))
  expect([await readdir(folder), await contents(into), await readFile(file, 'utf8'), (await stat(file)).mtimeMs]).toEqual([
    [],
    ['A', join('A', 'assets'), join('A', 'assets', asset(1)), join('A', 'project.json')],
    'picture',
    1_000_000_000,
  ])
})

it('lists no project in the projects folder a project is copied into from another disk until the copy is whole', async () => {
  const into = join(root, 'other disk')
  disk.other = into
  workspace.projects = into
  const a = await project(join(folder, 'A'), 'A')
  let listed: string[] | undefined
  disk.afterCopy = async () => {
    listed = (await library.list(OWNER)).map((p) => p.dir)
  }
  await library.relocate([a], into, OWNER)
  expect(listed).toEqual([])
})

it.each([
  ['copying it there fails', [], () => Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))],
  [
    'a folder takes its name there meanwhile',
    ['A', join('A', 'mine.txt')],
    async () => {
      await mkdir(join(root, 'other disk', 'A'))
      await writeFile(join(root, 'other disk', 'A', 'mine.txt'), 'mine')
    },
  ],
])('leaves a project whole where it was, and the other disk as it was, when moving it to another disk %s', async (_, there, meanwhile) => {
  const into = join(root, 'other disk')
  disk.other = into
  disk.afterCopy = meanwhile
  const a = await project(join(folder, 'A'), 'A')
  await writeFile(join(a, 'assets', asset(1)), 'picture')
  await expect(library.relocate([a], into, OWNER)).rejects.toThrow()
  expect([await contents(a), await readFile(join(a, 'assets', asset(1)), 'utf8'), await contents(into)]).toEqual([
    ['assets', join('assets', asset(1)), 'project.json'],
    'picture',
    there,
  ])
})

it('counts a project copied whole to another disk as moved though the emptied folder it was copied in will not go', async () => {
  const into = join(root, 'other disk')
  disk.other = into
  disk.busy = (path) => dirname(path) === into && basename(path).startsWith('.picreation-moving-')
  const warned: string[] = []
  warn = (message) => void warned.push(message)
  const a = await project(join(folder, 'A'), 'A')
  expect(await library.relocate([a], into, OWNER)).toEqual([{ from: a, to: join(into, 'A') }])
  expect([heard, await readdir(folder), await contents(join(into, 'A')), warned.length]).toEqual([
    [[a, join(into, 'A')]],
    [],
    ['assets', 'project.json'],
    1,
  ])
})

it('has the projects opened last lead to a project copied to another disk, and nothing where it was, before deleting the folder it came from', async () => {
  const into = join(root, 'other disk')
  disk.other = into
  const a = await project(join(folder, 'A'), 'A')
  await library.opened(a, OWNER)
  const deleting = Promise.withResolvers<void>()
  // The app stops as it deletes the folder the project came from.
  disk.stops = (path) => {
    if (dirname(path) !== folder) return false
    deleting.resolve()
    return true
  }
  void library.relocate([a], into, OWNER)
  await deleting.promise
  const there = await stat(a).then(
    () => true,
    () => false,
  )
  expect([persons.get(OWNER).lastProject, (await library.list(OWNER)).map((p) => p.dir), there]).toEqual([
    join(into, 'A'),
    [join(into, 'A')],
    false,
  ])
})

it('keeps the source whole when it cannot set it aside after copying across disks', async () => {
  const into = join(root, 'other disk')
  disk.other = into
  const a = await project(join(folder, 'A'), 'A')
  await writeFile(join(a, 'assets', asset(1)), 'picture')
  disk.asideFails = (from, to) => from === a && dirname(dirname(to)) === folder && basename(dirname(to)).startsWith('.picreation-moving-')
  await expect(library.relocate([a], into, OWNER)).rejects.toThrow('EPERM')
  expect([await contents(a), await readFile(join(a, 'assets', asset(1)), 'utf8'), await contents(join(into, 'A'))]).toEqual([
    ['assets', join('assets', asset(1)), 'project.json'],
    'picture',
    ['assets', join('assets', asset(1)), 'project.json'],
  ])
})

it('removes at start only old move holders it owns, in the projects folder and the one before it', async () => {
  const before = join(root, 'before')
  await persons.patch(OWNER, { preferences: { formerProjects: before } })
  const weekAgo = (Date.now() - 7 * 24 * 60 * 60 * 1000 - 60_000) / 1000
  for (const left of [
    join(folder, '.picreation-moving-a1b2c3d4-e5f6-4a7b-8c9d-a1b2c3d4e5f6'),
    join(before, '.picreation-moving-0b1c2d3e-4f50-4617-8899-aabbccddeeff'),
  ]) {
    await moving(left)
    await project(join(left, 'A'))
    await utimes(left, weekAgo, weekAgo)
  }
  const unmarked = join(folder, '.picreation-moving-d4e5f6a7-b8c9-4d0e-8f1a-b2c3d4e5f6a7')
  const backup = join(folder, '.moving-backup')
  const fresh = join(folder, '.picreation-moving-e5f6a7b8-c9d0-4e1f-8a2b-c3d4e5f6a7b8')
  await mkdir(join(unmarked, 'B'), { recursive: true })
  await mkdir(join(backup, 'B'), { recursive: true })
  await moving(fresh)
  await mkdir(join(fresh, 'B'))
  await utimes(unmarked, weekAgo, weekAgo)
  await utimes(backup, weekAgo, weekAgo)
  await project(join(folder, 'C'))
  await library.sweep()
  expect([(await readdir(folder)).sort(), await readdir(before)]).toEqual([
    [
      '.moving-backup',
      '.picreation-moving-d4e5f6a7-b8c9-4d0e-8f1a-b2c3d4e5f6a7',
      '.picreation-moving-e5f6a7b8-c9d0-4e1f-8a2b-c3d4e5f6a7b8',
      'C',
    ],
    [],
  ])
})

it('refuses to open a project, here or in another kernel, while it is copied to another disk, which deletes the folder it is in once whole', async () => {
  const into = join(root, 'other disk')
  disk.other = into
  const a = await project(join(folder, 'A'), 'A')
  const tried = (opening: () => unknown) =>
    Promise.resolve()
      .then(opening)
      .then(
        () => '打开了',
        (error: unknown) => (error as Error).message,
      )
  let said: string[] = []
  disk.afterCopy = async () => {
    said = [
      await tried(() => library.refuseMoving(a)),
      await tried(() => library.other(a, '1.2.3')),
      // As another kernel opens it, which another computer's is refused at the same lock.
      await tried(() => lockProject(a)),
    ]
  }
  await library.relocate([a], into, OWNER)
  expect(said).toEqual([MOVING_NOW, MOVING_NOW, '另一个 PiCreation 正在使用这个项目'])
})

it('counts the videos among a project’s pictures, which the library counts apart', async () => {
  const video: NodeRecord = {
    ...picture(2, 1),
    params: { ...picture(2, 1).params, results: [{ kind: 'video', asset: asset(2).replace('png', 'mp4'), width: 100, height: 50 }] },
  }
  await library.opened(await project(join(folder, 'Mixed'), 'Mixed', [picture(1, 1), video]), OWNER)
  expect(await library.list(OWNER)).toEqual([expect.objectContaining({ pictures: 2, videos: 1 })])
})

it('empties trash older than 30 days', async () => {
  await mkdir(join(folder, '.trash', 'Old-20200101000000'), { recursive: true })
  const { batch } = await library.trash(await project(join(folder, 'B')), OWNER)
  await library.list(OWNER)
  expect(await readdir(join(folder, '.trash'))).toEqual([batch])
})

it.each([9, 10, 12])('blocks rollback to %i until new jobs and unwritten results are safe, without blocking earlier jobs', async (to) => {
  const one = await project(join(folder, 'One'), '甲', [picture(1, 100)])
  const two = await project(join(folder, 'Two'), '乙', [picture(2, 100)])
  const file = KeptRuns.fileOf(root, two)
  await mkdir(dirname(file), { recursive: true })
  const kept = await KeptRuns.open(file, (error) => {
    throw error
  })
  const base = defaultRecipe({ model: 'm', tier: 'high', width: 64, height: 64, count: 1 }, NOTHING_OFFERED)
  const media = { kind: 'image' as const, width: 64, height: 64, asset: asset(2) }
  const studio = to === 12 ? studioDefault('model3d', media, 'trellis2') : studioDefault(to === 10 ? 'model3d' : 'ink', media)
  const recipe = { ...base, creation: { studio } }
  await kept.set({ job: { node: 'p2', recipe, inputs: [] }, results: [], index: 0 })
  const queued = await readFile(file, 'utf8')
  await expect(library.downgrade(to, true, root)).rejects.toThrow('完成或取消待处理的任务')
  expect(await readFile(file, 'utf8')).toBe(queued)
  const result = to === 10 ? { ...media, mesh: `${'b'.repeat(64)}.glb` } : { ...media, made: { recipe, inputs: [], at: 1 } }
  const finished = { node: 'p2', results: [result], shown: 1 }
  await kept.finish(finished, { run: true })
  await expect(library.downgrade(to, false, root)).rejects.toThrow('恢复生成结果')
  for (const dir of [one, two]) expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: FORMAT })
  await kept.written(finished)
  const previous = { ...base, creation: { studio: studioDefault(to === 12 ? 'model3d' : to === 10 ? 'ink' : 'ocr', media) } }
  const job = { node: 'p2', recipe: previous, inputs: [] }
  await kept.set({ job, results: [result], index: 1 })
  await expect(library.downgrade(to, true, root)).rejects.toThrow('恢复生成结果')
  await kept.set({ job, results: [], index: 0 })
  const compatible = await readFile(file, 'utf8')
  await library.downgrade(to, false, root)
  expect(await readFile(file, 'utf8')).toBe(compatible)
  for (const dir of [one, two]) expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: to })
})

it('allows legacy scene jobs in 12 but protects new placement and surface choices even after restoring an older file', async () => {
  const dir = await project(join(folder, 'Scene'), '船', [picture(1, 100)])
  const image = { kind: 'image' as const, asset: asset(1), width: 768, height: 768 }
  const model = { ...image, mesh: `${'b'.repeat(64)}.glb` }
  const scene = newScene()
  const { autoLevel: _auto, ...item } = scene.objects[0]!
  const swap = { ...item, material: { ...item.material, roughness: 0, metalness: 0.5, texture: 1 } }
  const queued = (object: SceneObject) => {
    const media = object.material.texture === undefined ? [model] : [model, image]
    const studio = { media, spec: { ...scene, objects: [object] } }
    return { job: { node: 'p1', recipe: { ...recipe, creation: { studio } }, inputs: [] }, results: [], index: 0 }
  }
  const file = await journal(dir, [queued(swap)])
  const kept = await KeptRuns.open(file, (error) => expect.fail(String(error)))
  await kept.save()
  await library.downgrade(12, false, root)
  expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')).version).toBe(12)
  const fixed = { ...swap, material: { ...swap.material, replaceSurface: true as const } }
  for (const current of [swap, { ...fixed, autoLevel: false }, { ...item, material: { color: '#ffffff', relief: 0, metalness: 0 } }]) {
    await kept.set(queued(current))
    const before = await readFile(file, 'utf8')
    await expect(library.downgrade(12, true, root)).rejects.toThrow('完成或取消待处理的任务')
    expect(await readFile(file, 'utf8')).toBe(before)
  }
})

it.each(['queued', 'damaged'])('protects a %s scene journal when the project file alone was restored to format 10', async (state) => {
  const dir = await project(join(folder, 'Scene'), '船', [picture(1, 100)])
  await Project.downgrade(dir, 10)
  const file = KeptRuns.fileOf(root, dir)
  await mkdir(dirname(file), { recursive: true })
  const preview = { kind: 'image' as const, width: 768, height: 768, asset: asset(1), mesh: `${'b'.repeat(64)}.glb` }
  const base = defaultRecipe({ model: 'm', tier: 'high', width: 768, height: 768, count: 1 }, NOTHING_OFFERED)
  const recipe = { ...base, creation: { studio: studioDefault('scene3d', preview) } }
  const run = { job: { node: 'p1', recipe, inputs: [] }, results: [], index: 0 }
  const journal = JSON.stringify([run])
  const original = state === 'queued' ? journal : journal.slice(0, -8)
  if (state === 'damaged') warn = vi.fn()
  await writeFile(file, original)
  await expect(library.downgrade(10, true, root)).rejects.toThrow('完成或取消待处理的任务')
  expect(await readFile(file, 'utf8')).toBe(original)
})

it('backs up the model link before flattening its preview and the format 10 file before reopening', async () => {
  const card = picture(1, 100)
  const preview = { asset: asset(1), width: 100, height: 50 }
  const result = { ...preview, mesh: `${'a'.repeat(64)}.glb` }
  const node = { ...card, params: { ...card.params, results: [result] } }
  const dir = await project(join(folder, 'Model'), '船', [node])
  const file = join(dir, 'project.json')
  const before = await readFile(file, 'utf8')
  const plan = await library.downgrade(10, false, root)
  expect(plan[0]?.lost).toEqual([expect.stringContaining('3D 模型')])
  expect(await readFile(file, 'utf8')).toBe(before)
  await library.downgrade(10, true, root)
  expect(await readFile(join(dir, `project.v${FORMAT}.json`), 'utf8')).toBe(before)
  const flat = await readFile(file, 'utf8')
  expect(JSON.parse(flat)).toMatchObject({ version: 10, document: { nodes: { p1: card } } })
  expect(flat).not.toContain(result.mesh)
  await Project.open(dir, '船', '1.2.3')
  expect(await readFile(join(dir, 'project.v10.json'), 'utf8')).toBe(flat)
})

it.each([9, 11])('rolls unopened experimental cuts back to official format %i without rewriting ordinary projects', async (to) => {
  const { id, ...cut } = emptyCut('cut-1')
  const key = `cut/episode-1/${id}`
  const original = { ...cut, created: 1 }
  const edit = { ...original, adjustments: [{ id: 'fog', name: '雾', start: 0, frames: 12, effects: [{ type: 'blur', amount: 0.4 }] }] }
  const save = async (name: string, params: object) => {
    const dir = await project(join(folder, name), name)
    const record = { id: key, type: 'cut', position: { x: 0, y: 0 }, params }
    const text = JSON.stringify({ version: 9, name, document: { nodes: { [key]: record }, edges: {} } })
    const file = join(dir, 'project.json')
    await writeFile(file, text)
    return { dir, file, text }
  }
  const normal = await save('正式版', original)
  const experiment = await save('实验剪辑', edit)
  const report = [{ dir: experiment.dir, name: '实验剪辑', lost: ['1 个调整图层'] }]
  expect(await library.downgrade(to, false, root)).toEqual(report)
  expect(await readFile(experiment.file, 'utf8')).toBe(experiment.text)
  expect(await library.downgrade(to, true, root)).toEqual(report)
  expect(await readFile(join(experiment.dir, 'project.v9.json'), 'utf8')).toBe(experiment.text)
  const converted = JSON.parse(await readFile(experiment.file, 'utf8')) as {
    version: number
    document: { nodes: Record<string, NodeRecord> }
  }
  expect(converted.version).toBe(to)
  expect(converted.document.nodes[key]?.params).toEqual({ ...original, edited: true })
  expect(await readFile(normal.file, 'utf8')).toBe(normal.text)
  expect(existsSync(join(normal.dir, 'project.v9.json'))).toBe(false)
  expect(await library.downgrade(to, true, root)).toEqual([])
})

it.each([
  ['an unknown field', { overlays: [], unknownLayer: { clips: [] } }],
  ['a damaged overlay', { overlays: [{ id: 'a', lane: 0 }] }],
  ['a missing sound anchor', { captions: [{ id: 'words', start: ['gone', 0], text: '海边', frames: 24 }] }],
])('refuses to rewrite a legacy cut with %s on open, preview or forced rollback', async (_, fields) => {
  const { id, ...empty } = emptyCut('cut-1')
  const key = `cut/episode-1/${id}`
  const cut = { id: key, type: 'cut', position: { x: 0, y: 0 }, params: { ...empty, created: 1, ...fields } }
  const dir = await project(join(folder, 'Film'))
  const file = join(dir, 'project.json')
  const before = JSON.stringify({ version: 8, name: '海边', document: { nodes: { [key]: cut }, edges: {} } })
  await writeFile(file, before)
  await expect(Project.open(dir, '海边', '1.2.3')).rejects.toThrow('无法确认项目中的剪辑数据')
  await expect(Project.downgradeLoss(dir, 11)).rejects.toThrow('无法确认项目中的剪辑数据')
  await expect(Project.downgrade(dir, 6)).rejects.toThrow('无法确认项目中的剪辑数据')
  expect(await library.downgrade(6, true, root)).toEqual([])
  expect(await readFile(file, 'utf8')).toBe(before)
  expect(existsSync(join(dir, 'project.v8.json'))).toBe(false)
})

it('leaves a damaged document untouched even when the experimental cut itself is valid', async () => {
  const { id, ...empty } = emptyCut('cut-1')
  const key = `cut/episode-1/${id}`
  const cut = { id: key, type: 'cut', position: { x: 0, y: 0 }, params: { ...empty, created: 1, direction: '远景' } }
  const dir = await project(join(folder, 'Film'))
  const file = join(dir, 'project.json')
  const before = JSON.stringify({ version: 9, name: '海边', document: { nodes: { [key]: cut }, edges: [] } })
  await writeFile(file, before)
  await expect(Project.downgradeLoss(dir, 11)).rejects.toThrow('项目文件已损坏')
  await expect(Project.downgrade(dir, 11)).rejects.toThrow('项目文件已损坏')
  expect(await readFile(file, 'utf8')).toBe(before)
  expect(existsSync(join(dir, 'project.v9.json'))).toBe(false)
})

it('backs up the original experimental number before opening a cut and preserves the new file on re-open', async () => {
  const { id, ...empty } = emptyCut('cut-1')
  const key = `cut/episode-1/${id}`
  const direction = '  黄昏，推进  '
  const params = { ...empty, created: 1, direction, memory: [{ key: '灯塔', value: '白色' }] }
  const record = { id: key, type: 'cut', position: { x: 0, y: 0 }, params }
  const dir = await project(join(folder, 'Old'))
  const file = join(dir, 'project.json')
  const before = { version: 10, name: '海边', document: { nodes: { [key]: record }, edges: {} } }
  await writeFile(file, JSON.stringify(before))
  await Project.open(dir, '海边', '1.2.3')
  expect(await readFile(join(dir, 'project.v10.json'), 'utf8')).toBe(JSON.stringify(before))
  const current = await readFile(file, 'utf8')
  expect(JSON.parse(current)).toEqual({ ...before, version: FORMAT, app: '1.2.3' })
  const reopened = await Project.open(dir, '海边', '2.0.0')
  expect(readFilm(reopened.document.nodes).film.episodes[0]?.cuts[0]).toMatchObject({ direction, memory: params.memory })
  expect(await readFile(file, 'utf8')).toBe(current)
})

it('reports what a lossy down step drops and touches no project until forced', async () => {
  const video: NodeRecord = {
    ...picture(2, 1),
    params: { ...picture(2, 1).params, results: [{ kind: 'video', asset: asset(2).replace('png', 'mp4'), width: 100, height: 50 }] },
  }
  const dirs = [await project(join(folder, 'Lossy'), 'Lossy', [video]), await project(join(folder, 'Plain'), 'Plain', [picture(1, 1)])]
  const files = () => Promise.all(dirs.map((dir) => readFile(join(dir, 'project.json'), 'utf8')))
  const before = await files()
  const report = [
    { dir: dirs[0], name: 'Lossy', lost: ['1 个视频结果'] },
    { dir: dirs[1], name: 'Plain', lost: [] },
  ]
  const byName = (r: { name: string }[]) => [...r].sort((a, b) => a.name.localeCompare(b.name))
  expect(byName(await library.downgrade(2, false, root))).toEqual(report)
  expect(await files()).toEqual(before)
  expect(byName(await library.downgrade(2, true, root))).toEqual(report)
  expect((await files()).map((text) => (JSON.parse(text) as { version: number }).version)).toEqual([2, 2])
  expect(await Promise.all(dirs.map((dir) => readFile(join(dir, `project.v${FORMAT}.json`), 'utf8')))).toEqual(before)
})

const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count: 1 }, NO_BACKEND)
const plain = { node: 'p1', recipe, inputs: [] }
const job = { ...plain, recipe: { ...recipe, creation: { transparent: true } } }
const run = { job, results: [], index: 0 }
const order = { id: 'order', node: job.node, title: '生成', at: 1, of: { kind: 'generate', job, index: 0 }, state: { id: 'remote' } }
const finished = { node: job.node, results: [{ asset: asset(2), width: 100, height: 50 }], shown: 1 }

async function journal(dir: string, entries: object[]): Promise<string> {
  const file = KeptRuns.fileOf(root, dir)
  await mkdir(dirname(file))
  await writeFile(file, JSON.stringify(entries))
  return file
}

it.each([
  ['a dialogue card', { ...plain, recipe: { ...recipe, output: 'audio', speech: { backend: 'desk', plugin: 'reader' } } }],
  ['a single production take', { ...plain, bound: { on: 'cloud', plugin: 'platform', cloud: true, cost: { amount: 1, currency: 'CNY' } } }],
] as const)('keeps a held order for %s intact rather than losing its approval constraints on rollback to 11', async (_, job) => {
  const dir = await project(join(folder, 'Held'), '未打开', [picture(1, 256)])
  const file = await journal(dir, [{ ...run, job }])
  const before = await readFile(file, 'utf8')
  await expect(library.downgrade(11, true, root)).rejects.toThrow(/未打开.*完成或取消/)
  expect(await readFile(file, 'utf8')).toBe(before)
  expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')).version).toBe(FORMAT)
})

it.each<[string, object, RegExp]>([
  ['a queued design', run, /「B」.*完成或取消/],
  [
    'a control map awaiting a redraw',
    { ...run, job: { ...plain, drawing: { kind: 'lineart', strokes: [], base: asset(1) } } },
    /「B」.*完成或取消/,
  ],
  ['a submitted design', { ...run, sent: true, state: order.state }, /「B」.*完成或取消/],
  ['a paid design still to fetch', { paid: { ...order, status: 'lost' } }, /「B」.*完成或取消/],
  [
    'an outstanding request with a design only in the submitted settings',
    { paid: { ...order, status: 'sent', of: { ...order.of, job: plain }, request: { creation: job.recipe.creation } } },
    /「B」.*完成或取消/,
  ],
  ['a result missing from its card', { finished }, /「B」.*恢复并保存/],
])('leaves the whole library and queue intact even when forced to downgrade with %s', async (_, entry, reason) => {
  const a = await project(join(folder, 'A'), 'A')
  await library.opened(a, OWNER)
  const b = await project(join(folder, 'B'), 'B', [picture(1, 256)])
  open = a
  const file = await journal(b, [entry])
  const files = () => Promise.all([join(a, 'project.json'), join(b, 'project.json'), file].map((path) => readFile(path, 'utf8')))
  const before = await files()
  await expect(library.downgrade(6, false, root)).rejects.toThrow(reason)
  await expect(library.downgrade(6, true, root)).rejects.toThrow(reason)
  expect([open, await files()]).toEqual([a, before])
})

it.each([
  [7, { kind: 'layerd', layers: 2 }],
  [8, { kind: 'fusion', roles: ['主角'] }],
  [9, { kind: 'ink', style: 1 }],
] as const)('keeps a queued studio job from resuming as a plain generation on format %i', async (to, spec) => {
  const dir = await project(join(folder, 'A'), 'A', [picture(1, 256)])
  const media = [{ kind: 'image', asset: asset(1), width: 512, height: 512 }]
  const pending = { ...plain, recipe: { ...recipe, creation: { studio: { spec, media } } } }
  const file = await journal(dir, [{ ...run, job: pending }])
  const before = await readFile(file, 'utf8')
  await expect(library.downgrade(to, true, root)).rejects.toThrow(/完成或取消/)
  expect(await readFile(file, 'utf8')).toBe(before)
})

it.each([
  [7, { kind: 'layerd', layers: 2 }],
  [8, { kind: 'ocr' }],
  [9, { kind: 'ink', style: 1 }],
  [10, { kind: 'model3d', resolution: 128, texture: 1024, fill: 0.85, background: 'remove' }],
] as const)('checks both the job and the submitted studio spec of a paid request before returning to format %i', async (to, spec) => {
  // A 3D order is invalid even in the current app: these jobs must never reach a paid platform.
  const warnings: string[] = []
  warn = (message) => warnings.push(message)
  const dir = await project(join(folder, 'A'), 'A', [picture(1, 256)])
  const media = [{ kind: 'image', asset: asset(1), width: 512, height: 512 }]
  const pending = { ...plain, recipe: { ...recipe, creation: { studio: { spec, media } } } }
  const paid = { ...order, status: 'lost' }
  const file = await journal(dir, [{ paid: { ...paid, of: { ...order.of, job: pending } } }])
  await expect(library.downgrade(to, true, root)).rejects.toThrow(/完成或取消/)
  const request = { creation: { studio: spec } }
  const sent = JSON.stringify([{ paid: { ...paid, of: { ...order.of, job: plain }, request } }])
  await writeFile(file, sent)
  await expect(library.downgrade(to, true, root)).rejects.toThrow(/完成或取消/)
  expect(await readFile(file, 'utf8')).toBe(sent)
  expect(warnings.some((message) => message.includes('任务记录'))).toBe(to === 10)
  expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: FORMAT })
})

it('keeps a restored old file from hiding a newer paid request, even if another project is ready to roll back', async () => {
  const dir = await project(join(folder, 'Restored'), '原稿', [picture(1, 256)])
  await Project.downgrade(dir, 8)
  const other = await project(join(folder, 'Other'), '新稿')
  const request = { creation: { studio: { kind: 'ink', style: 1 } } }
  const file = await journal(dir, [{ paid: { ...order, status: 'sent', of: { ...order.of, job: plain }, request } }])
  const before = await readFile(file, 'utf8')
  await expect(library.downgrade(9, true, root)).rejects.toThrow(/「原稿」.*完成或取消/)
  expect(await readFile(file, 'utf8')).toBe(before)
  expect(JSON.parse(await readFile(join(other, 'project.json'), 'utf8'))).toMatchObject({ version: FORMAT })
})

it('keeps partially completed runs intact when the next app cannot read their detached analysis', async () => {
  const dir = await project(join(folder, 'A'), 'A', [picture(1, 256)])
  const studioData = { words: [{ start: 0, end: 1, text: '海浪' }] }
  const results = [{ ...finished.results[0], studioData }]
  const file = await journal(dir, [{ ...run, job: plain, results }])
  const before = await readFile(file, 'utf8')
  await expect(library.downgrade(9, true, root)).rejects.toThrow(/完成或取消/)
  expect(await readFile(file, 'utf8')).toBe(before)
})

it('downgrades with a plain queued job, a settled order and a result already on its card without changing the journal', async () => {
  const card = picture(1, 256)
  const dir = await project(join(folder, 'A'), 'A', [card])
  const file = await journal(dir, [
    { ...run, job: plain },
    { paid: { ...order, status: 'failed' } },
    { finished: { ...finished, results: card.params['results'] } },
  ])
  const before = await readFile(file, 'utf8')
  await library.downgrade(6, false, root)
  expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: 6 })
  expect(await readFile(file, 'utf8')).toBe(before)
})
