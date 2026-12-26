import type { BackendCatalog, StudioSpec, StudioTool } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { requestFor } from './backend'
import { creativePlan } from './shared/creativePlan'
import { defaultRecipe, NOTHING_OFFERED, recipeSchema, studioRecipe } from './shared/image'
import { studioDefault, studioOutput, studioProblem, type Studio, type StudioMedia } from './shared/studio'

const picture = (n: string): StudioMedia => ({ kind: 'image', asset: n.repeat(64) + '.png', width: 800, height: 480 })
const first = picture('1'),
  second = picture('2'),
  third = picture('3')
const video: StudioMedia = { ...picture('4'), asset: '4'.repeat(64) + '.webm', kind: 'video', duration: 1.001, fps: 24 }
const audio: StudioMedia = { ...picture('5'), asset: '5'.repeat(64) + '.wav', kind: 'audio', duration: 4 }
const source = defaultRecipe({ model: 'original', tier: '', width: 1920, height: 1080, count: 3 }, NOTHING_OFFERED)
const catalog = (studio: StudioTool): BackendCatalog => ({
  local: true,
  ready: true,
  capabilities: [],
  models: [{ id: 'tool', name: 'Tool', tiers: [], creative: { studio } }],
  vaes: [],
  loras: [],
  samplers: [],
  schedulers: [],
  controls: [],
})
const asked = (spec: StudioSpec, media: StudioMedia[], prompt = '') => {
  const info = catalog({ kind: spec.kind, audio: true, video: true })
  const recipe = recipeSchema.parse(studioRecipe(source, 'tool', { spec, media }, prompt, info))
  return requestFor({ node: 'n', inputs: [], recipe }, 0, info, (a) => '/media/' + a, 'out')
}
const segment = { frames: 22, prompt: 'approach' }
const shot = { start: 0, end: 2, camera: 'dolly', action: 'turn' }
const motion = [
  { t: 0, x: 0.2, y: 0.4 },
  { t: 1, x: 0.9, y: 0.6 },
]
const mark = { shape: 'brush' as const, color: '#fa0304', text: '移除', diameter: 0.2, points: [{ x: 0.4, y: 0.6 }] }

describe('a local studio run', () => {
  it('counts shared frames once, even below one second for a single segment', () => {
    expect(asked({ kind: 'direct', segments: [segment] }, [first, second]).duration).toBe(22 / 24)
    const r = asked({ kind: 'direct', segments: [segment, { frames: 39, prompt: 'turn <Audio 1>' }], audio: true }, [
      first,
      second,
      third,
      audio,
    ])
    expect(r).toMatchObject({
      duration: 60 / 24,
      fps: 24,
      media: [first, second, third, audio].map((m) => '/media/' + m.asset),
      creation: { studio: { segments: [{ prompt: expect.stringContaining('<Audio 1>') }, { prompt: 'turn <Audio 1>' }] } },
    })
  })

  it('numbers image, video and audio sources independently and keeps the spoken words on the selected face', () => {
    const media = [first, second, video, audio]
    const subjects = ['room', 'host', 'walk', 'voice'].map((role, index) => ({ index, role }))
    const r = asked(
      {
        kind: 'reference',
        seconds: 3,
        subjects,
        shots: [
          { ...shot, dialogue: '下午好', speaker: 1 },
          { ...shot, start: 2, end: 3, dialogue: '旁白' },
        ],
      },
      media,
      'In the studio',
    )
    expect(r.prompt).toContain('<Subject 2> from <Picture 2>: host')
    expect(r.prompt).toContain('<Video 1>: walk')
    expect(r.prompt).toContain('<Audio 1>: voice')
    expect(r.prompt).toContain('Camera: dolly. turn <Subject 2> (S2) <d>下午好</d>')
    expect(r.prompt).toContain('Voice-over <d>旁白</d>')
    expect(r.prompt).not.toContain(video.asset)
  })

  it('keeps guide arrows and colour-indexed image references out of the original project image', () => {
    const arrow = { ...mark, shape: 'arrow' as const, points: motion.map(({ x, y }) => ({ x, y })), reference: 2 }
    const r = asked({ kind: 'annotate', mode: 'guide', marks: [arrow] }, [first, second, third])
    expect(r.prompt).toContain('箭头指向处（参考图 3）')
    expect(r.media).toEqual([first, second, third].map((m) => '/media/' + m.asset))
  })

  it('passes a timed track as native conditioning, not as text or a generic first frame', () => {
    const tracks = [{ name: 'lantern', radius: 0.1, points: motion }]
    const r = asked({ kind: 'move', steps: 12, tracks }, [first], 'night')
    expect(r).toMatchObject({
      width: 832,
      height: 480,
      steps: 12,
      duration: 81 / 16,
      fps: 16,
      creation: { studio: { tracks } },
      prompt: 'night',
    })
    expect(r.firstFrame).toBeUndefined()
  })

  it('refuses an existing source when its device starts charging per run', () => {
    const info = catalog({ kind: 'layerd' })
    const recipe = studioRecipe(source, 'tool', studioDefault('layerd', first), '', info)
    info.models[0]!.prices = [{ amount: 1, currency: 'CNY', per: 'run', tier: '' }]
    const plan = creativePlan(info, recipe, [])
    expect(plan.problem).toContain('本机模型')
    expect(plan.creation).toBeUndefined()
  })
  it('will not apply unrelated tools or wire another input to a stored background request', () => {
    const { spec } = studioDefault('relight', first)
    if (spec.kind !== 'relight') throw new Error('missing relight controls')
    const info = catalog({ kind: 'relight' })
    const recipe = studioRecipe(source, 'tool', { spec: { ...spec, mode: 'background' }, media: [first, second] }, '', info)
    const operation = { ...recipe, creation: { ...recipe.creation, transparent: true, motion: { subject: '伞', points: motion } } }
    expect(creativePlan(info, operation, []).creation).toEqual({ studio: recipe.creation?.studio?.spec })
    expect(creativePlan(info, operation, [{ role: 'reference' }]).problem).toContain('断开')
  })

  it.each<[string, Studio]>([
    ['an unbound image', { media: [first], spec: { kind: 'annotate', mode: 'guide', marks: [{ ...mark, reference: 1 }] } }],
    [
      'an arrow without a mask area',
      {
        media: [first],
        spec: {
          kind: 'annotate',
          mode: 'strict',
          marks: [
            {
              ...mark,
              shape: 'arrow',
              points: [
                { x: 0.1, y: 0.4 },
                { x: 0.8, y: 0.3 },
              ],
            },
          ],
        },
      },
    ],
    ['a frame outside a broken-up segment', { media: [first, second], spec: { kind: 'direct', segments: [{ ...segment, frames: 23 }] } }],
    [
      'more than one minute',
      { media: Array<StudioMedia>(6).fill(first), spec: { kind: 'direct', segments: Array(5).fill({ ...segment, frames: 345 }) } },
    ],
    [
      'an MP4 sound',
      { media: [first, second, { ...audio, asset: '6'.repeat(64) + '.mp4' }], spec: { kind: 'direct', segments: [segment], audio: true } },
    ],
    [
      'a clip too short for the encoder',
      {
        media: [{ ...video, duration: 0.4 }],
        spec: { kind: 'reference', seconds: 4, subjects: [{ index: 0, role: 'walk' }], shots: [shot] },
      },
    ],
    [
      'overlapping shots',
      {
        media: [first],
        spec: { kind: 'reference', seconds: 4, subjects: [{ index: 0, role: 'host' }], shots: [shot, { ...shot, start: 1, end: 4 }] },
      },
    ],
    [
      'an audio file as a speaker',
      {
        media: [audio],
        spec: { kind: 'reference', seconds: 4, subjects: [{ index: 0, role: 'voice' }], shots: [{ ...shot, dialogue: 'hey', speaker: 0 }] },
      },
    ],
    [
      'a correction after the last frame',
      {
        media: [video],
        spec: { kind: 'track', points: [0, 24].map((frame) => ({ x: 0.5, y: 0.5, frame, positive: true })), effect: 'blur', amount: 0.5 },
      },
    ],
    [
      'a missing tracking caption',
      { media: [video], spec: { kind: 'track', points: [{ x: 0.5, y: 0.5, frame: 0, positive: true }], effect: 'caption', amount: 0.5 } },
    ],
    [
      'a gaze beyond its limits',
      {
        media: [first],
        spec: {
          kind: 'portrait',
          face: [0.1, 0.1, 0.7, 0.8],
          pitch: 0,
          roll: 0,
          yaw: 0,
          motion: 1,
          eyes: 0,
          mouth: 0,
          smile: 0,
          gazeX: 1.1,
        },
      },
    ],
    ['an unselected driving face', { ...studioDefault('portrait', first), media: [first, video] }],
    [
      'a missing background',
      { media: [first], spec: { kind: 'relight', mode: 'background', strength: 0.7, x: 0.1, y: 0.1, color: '#33FF88' } },
    ],
    [
      'a discontinuous motion path',
      { media: [first], spec: { kind: 'move', steps: 12, tracks: [{ name: 'boat', radius: 0.1, points: motion.slice().reverse() }] } },
    ],
  ])('rejects %s before a request can reach the engine', (_, studio) => {
    expect(studioProblem(studio, { kind: studio.spec.kind, audio: true, video: true }, studioOutput(studio))).toBeTruthy()
  })
})
