import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { loadSharp } from '../loadSharp'
import { applyProduction } from '../shared/applyProduction'
import { emptyEpisode } from '../shared/film'
import { addFindings } from '../shared/filmReview'
import type { Finding } from '../shared/finish'
import { storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { repairLoopSchema, type RepairLoopOp } from '../shared/repairLoop'
import { KernelError } from '../shared/rpc'
import { emptyCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { localProcesses } from '../testing'
import type { ProductionInput } from './productionInput'
import { repairLoop, repairPlanFor } from './repairLoop'

const width = 96,
  height = 64,
  fps = 10
const source = (id: string, duration?: number): FilmSource =>
  duration === undefined
    ? { name: id, asset: id.repeat(64) + '.png', kind: 'image' }
    : { name: id, asset: id.repeat(64) + '.mp4', kind: 'video', duration }
const clip = (id: string, media: FilmSource): FilmClip => ({
  id,
  name: id,
  shotId: id,
  source: media,
  inFrame: 0,
  frames: 16,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
})
const timeline = (...clips: FilmClip[]): Cut => ({ ...emptyCut('cut-1'), width, height, fps, clips })
const held = (id: string): Finding => ({ frame: id === 'one' ? 5 : 21, code: 'frozen', item: id, text: 'The picture stops early' })
const short = clip('one', source('c', 0.5))
const cap = { amount: 2, currency: 'credits' }
const generate: RepairLoopOp = { type: 'repairLoop', ids: ['review-1'], rounds: 3, generate: true, cap }
const local: RepairLoopOp = { type: 'repairLoop', ids: ['review-1'], rounds: 2 }
function reviewed(cut: Cut, findings: Finding[]) {
  const episode = emptyEpisode('episode', 'Test')
  episode.cuts = [storedCut(cut)]
  episode.story.shots = cut.clips.map(({ id }) => ({
    id,
    number: id,
    action: '',
    source: '',
    duration: '',
    people: '',
    scene: '',
    sound: '',
    references: '',
    imageIds: [],
  }))
  let n = 0
  return addFindings(episode, cut, findings, () => `review-${++n}`, 1)
}

it('rejects duplicate work, uncontrolled rounds and missing or invalid generation ceilings', () => {
  for (const value of [
    { ...local, ids: ['one', 'one'] },
    { ...local, rounds: 4 },
    { ...local, rounds: 0 },
    { ...local, generate: true },
    { ...generate, cap: { ...cap, amount: -1 } },
    { ...generate, cap: { ...cap, currency: ' ' } },
  ])
    expect(repairLoopSchema.safeParse(value).success).toBe(false)
})

it('excludes ignored and already-reviewed notes, replaced sources, protected pictures and locked tracks from the payable plan', () => {
  const cut = timeline(short)
  const episode = reviewed(cut, [held('one')])
  const review = episode.reviews[0]!
  const ignored = { ...review, finding: { ...review.finding!, ignored: true } }
  expect(repairPlanFor(episode, cut, generate).generate).toEqual(['one'])
  expect(repairPlanFor(episode, cut, local).generate).toEqual([])
  for (const updated of [ignored, { ...review, status: 'approved' as const }])
    expect(repairPlanFor({ ...episode, reviews: [updated] }, cut, generate).generate).toEqual([])
  for (const changed of [
    timeline({ ...short, protected: true }),
    timeline({ ...short, source: source('d', 2) }),
    { ...cut, locked: ['picture'] } satisfies Cut,
  ]) {
    const plan = repairPlanFor(episode, changed, generate)
    expect(plan.generate).toEqual([])
    expect(plan.warnings.join(' ')).toMatch(/保护|变更|锁定/)
  }
})

const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? ''
const available = encoders.includes('libx264') && spawnSync('ffprobe', ['-version']).status === 0
describe.skipIf(!available)('rendered repair decisions', () => {
  let dir: string
  const processes = localProcesses(() => {})
  const path = (media: FilmSource) => join(dir, media.asset)
  const longer = source('d', 1.6)
  const tooShort = source('e', 0.8)
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-repair-'))
    const sharp = await loadSharp()
    for (const [id, background] of [
      ['a', '#aaaaaa'],
      ['b', '#555555'],
    ] as const)
      await sharp({ create: { width, height, channels: 3, background } })
        .png()
        .toFile(path(source(id)))
    for (const media of [short.source!, longer, tooShort]) {
      execFileSync('ffmpeg', [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `testsrc2=s=${width}x${height}:r=${fps}:d=${media.duration}`,
        '-c:v',
        'libx264',
        '-threads',
        '1',
        path(media),
      ])
    }
  })
  afterAll(async () => {
    await processes.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })
  const job = (cut: Cut, ...issues: Finding[]): ProductionInput => {
    const episode = reviewed(cut, issues)
    const unexpected = () => {
      throw new Error('Unexpected external work')
    }
    return {
      cut,
      episode,
      doc: { nodes: {}, edges: {} },
      film: { episodes: [episode], entities: [], materials: [] },
      dir,
      models: dir,
      local: true,
      offering: NOTHING_OFFERED,
      media: unexpected,
      newId: unexpected,
      deliver: unexpected,
      signal: new AbortController().signal,
      room: async () => {},
      progress: () => {},
      resolve: async (asset) => join(dir, asset),
      runtime: async () => ({ process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libx264', 'aac'] }),
      async put(file) {
        const asset =
          createHash('sha256')
            .update(await readFile(file))
            .digest('hex') + extname(file)
        await copyFile(file, join(dir, asset))
        return asset
      },
    }
  }
  const bright = clip('one', source('a'))
  const dim = clip('two', source('b'))
  const light: Finding = { code: 'light', item: dim.id, reference: bright.id, frame: 16, text: 'Sudden change in light' }

  it('offers an improved local grade and decoded before/after frames; only applying the proposal updates the review', async () => {
    const input = job(timeline(bright, dim), light)
    const result = await repairLoop(input, local)
    expect(result.resolved, JSON.stringify(result.points)).toEqual(local.ids)
    expect(result.cut?.clips[1]?.grade?.exposure).toBeGreaterThan(0)
    expect(result.scores?.[0]?.after).toBeGreaterThan(result.scores![0]!.before)
    const comparison = result.comparisons![0]!
    const sharp = await loadSharp()
    const mean = async (image: FilmSource) => (await sharp(path(image)).stats()).channels[0]!.mean
    expect(await mean(comparison.after)).toBeGreaterThan((await mean(comparison.before)) + 40)
    expect(input.cut.clips[1]?.grade).toBeUndefined()
    expect(input.episode.reviews[0]?.status).toBe('open')
    const changed = applyProduction(input.film, input.episode, input.cut, result, input.doc, input.offering, input.newId, 2)
    expect(changed.episodes[0]?.reviews[0]?.status).toBe('changed')
  })

  it('rolls back a corrected incoming cut that introduces a new flash on the outgoing cut', async () => {
    const input = job(timeline(bright, dim, clip('three', source('b'))), light)
    const result = await repairLoop(input, local)
    expect(result.cut).toBeUndefined()
    expect(result.resolved).toEqual([])
    expect(result.scores?.[0], JSON.stringify(result.points)).toMatchObject({ accepted: false })
    expect(result.comparisons?.[0]?.frame).toBe(16)
    expect(input.cut.clips[1]?.grade).toBeUndefined()
  })

  it('pins a verified longer generated take without shifting the cut or changing the original', async () => {
    const input = job(timeline({ ...short, follows: true }), held('one'))
    input.generate = async () => ({ source: longer, spent: [cap] })
    const result = await repairLoop(input, generate)
    expect(result.resolved, JSON.stringify(result.points)).toEqual(generate.ids)
    expect(result.cut?.clips[0]).toMatchObject({ id: 'one', source: { asset: longer.asset }, frames: short.frames })
    expect(result.cut?.clips[0]?.follows).toBeUndefined()
    expect(input.cut.clips[0]?.source?.asset).toBe(short.source!.asset)
    expect(input.episode.reviews[0]?.status).toBe('open')
  })

  it('charges a discarded short candidate against the shared cap and never resubmits it or a second shot', async () => {
    const input = job(timeline(short, { ...short, id: 'two', shotId: 'two' }), held('one'), held('two'))
    const calls: string[] = []
    input.generate = async (id) => {
      calls.push(id)
      return { source: tooShort, spent: [cap] }
    }
    const result = await repairLoop(input, { ...generate, ids: [...generate.ids, 'review-2'] })
    expect(calls).toEqual(['one'])
    expect(result.notices.join(' ')).toContain('2 credits')
    expect(result.resolved).toEqual([])
    expect(result.cut).toBeUndefined()
  })

  it('plans and charges only one candidate for two reviewed clips of the same shot', async () => {
    const issue = { code: 'anatomy' as const, text: 'Check the shape' }
    const input = job(
      timeline({ ...bright, id: 'head' }, bright),
      { ...issue, item: 'head', frame: 3 },
      { ...issue, item: bright.id, frame: 19 },
    )
    const op = { ...generate, ids: ['review-1', 'review-2'] }
    expect(repairPlanFor(input.episode, input.cut, op).generate).toEqual(['head'])
    const calls: string[] = []
    input.generate = async (id) => {
      calls.push(id)
      return { source: source('b'), spent: [{ ...cap, amount: 1 }] }
    }
    const result = await repairLoop(input, op)
    expect(calls).toEqual(['head'])
    expect(result.comparisons?.map(({ frame }) => frame)).toEqual([3])
    expect(result.resolved).toEqual([])
  })

  it('offers visual evidence but never infers a semantic repair from a clean technical check', async () => {
    const input = job(timeline(bright), { code: 'anatomy', item: 'one', frame: 3, text: 'Check the shape' })
    input.generate = async () => ({ source: source('b'), spent: [] })
    const result = await repairLoop(input, { ...generate, cap: { ...cap, amount: 0 } })
    expect(result.comparisons?.[0]?.frame).toBe(3)
    expect(result.cut).toBeUndefined()
    expect(result.resolved).toEqual([])
    expect(result.scores?.[0]?.accepted).toBe(false)
  })

  it.each(['refused', 'unavailable', 'conflict'] as const)(
    'stops on %s during a paid attempt without retrying or returning a stale edit',
    async (code) => {
      const input = job(timeline(short), held('one'))
      let requests = 0
      input.generate = async () => {
        requests++
        if (code !== 'conflict') throw new KernelError(code, 'Generation stopped')
        input.episode.reviews[0]!.finding!.ignored = true
        return { source: longer, spent: [cap] }
      }
      await expect(repairLoop(input, generate)).rejects.toMatchObject({ code })
      expect(requests).toBe(1)
      expect(input.cut.clips).toEqual([short])
    },
  )
})
