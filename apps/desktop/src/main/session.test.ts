import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RunState } from '../shared/api'
import { freshness, IMAGE, readImage, type ImageParams } from '../shared/image'
import { MockBackend } from './backend'
import { Project } from './project'
import { Session } from './session'

let dir: string
const sessions: Session[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-session-'))
})
afterEach(async () => {
  // Saves still in flight would write into the folder while it is removed.
  await Promise.all(sessions.splice(0).map((s) => s.flush()))
  await rm(dir, { recursive: true, force: true })
})

const params = (overrides: Partial<ImageParams['recipe'] & object> = {}): ImageParams => ({
  name: '灯塔',
  recipe: {
    prompt: '雾中灯塔',
    negative: '',
    model: 'moss-image-sft',
    tier: 'high',
    loras: [],
    sampler: 'euler',
    scheduler: 'normal',
    vae: 'auto',
    clipSkip: 1,
    steps: 4,
    cfg: 4.5,
    seed: 7,
    width: 96,
    height: 64,
    count: 2,
    strength: 0.6,
    ...overrides,
  },
  results: [],
  current: 0,
  size: 260,
})

async function open() {
  let ids = 0
  let runs: RunState[] = []
  const waiting: (() => void)[] = []
  const busy = () => runs.some((r) => r.state !== 'failed')
  const session = new Session(
    await Project.open(dir, 'p'),
    new MockBackend(0),
    {
      update: () => undefined,
      runs: (r) => {
        runs = r
        if (!busy()) waiting.splice(0).forEach((resolve) => resolve())
      },
      error: (e) => {
        throw e
      },
    },
    () => `id${++ids}`,
  )
  sessions.push(session)
  const create = (p: ImageParams) => {
    const outcome = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params: p } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  /** Resolves once no run is queued or running. */
  const idle = () => (busy() ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve())
  return { session, create, idle, runs: () => runs }
}

describe('Session', () => {
  it('adds a finished run as the current results of the picture, made from the recipe it ran with', async () => {
    const { session, create, idle } = await open()
    const id = create(params())
    session.runs.start([id])
    await idle()
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.results.map((r) => [r.width, r.height, r.made?.seed])).toEqual([
      [96, 64, 7],
      [96, 64, 8],
    ])
    expect(p?.current).toBe(0)
    expect(freshness(session.bus.document, id)).toBe('fresh')
  })

  it('keeps a finished run when undo takes back the edit made before it', async () => {
    const { session, create, idle } = await open()
    const id = create(params())
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { steps: 8 } } })
    session.runs.start([id])
    await idle()
    session.bus.undo({ actor: 'user' })
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.recipe?.steps).toBe(4)
    expect(p?.results).toHaveLength(2)
  })

  it('changes only the recipe fields it is given, so an edit from an older copy keeps the newer ones', async () => {
    const { session, create } = await open()
    const id = create(params())
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { prompt: '新描述' } } })
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { tier: 'turbo' } } })
    expect(readImage(session.bus.document.nodes[id])?.recipe).toMatchObject({ prompt: '新描述', tier: 'turbo' })
  })

  it.each([
    ['a seed too large to store', 'image.setRecipe', (id: string) => ({ id, recipe: { seed: 1e17 } })],
    ['a picture with no size', 'node.setParams', (id: string) => ({ id, params: { size: 0 } })],
  ])('refuses %s instead of hiding the picture', async (_, command, args) => {
    const { session, create } = await open()
    const id = create(params())
    const outcome = session.execute({ command, args: args(id) })
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('图的参数不对') })
    expect(readImage(session.bus.document.nodes[id])).not.toBeNull()
  })

  it('reports a run the backend refuses as failed with its reason', async () => {
    const { session, create, idle, runs } = await open()
    const id = create(params({ width: 4096, height: 4096 }))
    session.runs.start([id])
    await idle()
    expect(runs()).toEqual([{ node: id, state: 'failed', message: expect.stringContaining('显存不足') }])
    expect(readImage(session.bus.document.nodes[id])?.results).toEqual([])
  })

  it('saves every change to the project folder', async () => {
    const { session, create } = await open()
    const id = create(params())
    await session.flush()
    expect((await Project.open(dir, 'p')).document.nodes[id]?.type).toBe(IMAGE)
  })
})
