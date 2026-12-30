import type { BackendCatalog, StudioSpec, StudioTool } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { requestFor } from './backend'
import { creativePlan } from './shared/creativePlan'
import { letteringOf } from './shared/regions'
import { defaultRecipe, NOTHING_OFFERED, recipeSchema, studioRecipe } from './shared/image'
import { studioDefault, studioOutput, studioProblem, type Studio, type StudioMedia } from './shared/studio'
import { newScene, sceneObject, defaultRig, autoJoints } from './shared/scene3d'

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
  const model = { ...first, mesh: 'a'.repeat(64) + '.glb' }
  const secondModel = { ...video, mesh: 'b'.repeat(64) + '.glb' }
  it.each(['trellis2', 'pixal3d'] as const)('keeps the PBR settings of %s separate from TripoSR', (reconstruction) => {
    const tool: StudioTool = { kind: 'model3d', reconstruction }
    const info = catalog(tool)
    const draft = studioDefault('model3d', first, reconstruction)
    const recipe = studioRecipe(source, 'tool', draft, '', info)
    const request = requestFor({ node: 'n', inputs: [], recipe }, 0, info, (a) => '/media/' + a, 'out')
    expect(request).toMatchObject({
      media: ['/media/' + first.asset],
      creation: { studio: { kind: 'model3d', resolution: 1024, background: 'remove' } },
      width: 768,
      height: 768,
    })
    expect(() => studioRecipe(source, 'tool', draft, '', catalog({ kind: 'model3d' }))).toThrow('网格')
    const tripo = studioDefault('model3d', first)
    expect(studioProblem(tripo, tool, 'image')).toContain('1024')
    if (draft.spec.kind !== 'model3d') throw new Error('Expected a reconstruction')
    for (const patch of [{ texture: 0 }, { texture: 512 }, { background: 'alpha' }, { background: 'keep' }] as const)
      expect(studioProblem({ spec: { ...draft.spec, ...patch }, media: draft.media }, tool, 'image')).toContain('1024')
  })
  it('sends the scene objects in order without disclosing file identities in the controls', () => {
    const spec = newScene()
    const a = spec.objects[0]!
    a.material.texture = 2
    a.rig = { ...defaultRig(), joints: autoJoints(2, 1.5), motion: 3 }
    spec.objects.push(sceneObject('道具'))
    spec.output = 'video'
    spec.camera.orbit = 90
    spec.seconds = 2
    const request = asked(spec, [model, secondModel, second, video])
    expect(request).toMatchObject({
      kind: 'video',
      meshes: ['/media/' + model.mesh, '/media/' + secondModel.mesh],
      width: 768,
      height: 768,
      fps: 12,
      duration: 2,
      creation: { studio: spec },
    })
    expect(request.media).toEqual([model, secondModel, second, video].map((m) => '/media/' + m.asset))
    expect(JSON.stringify(request.creation)).not.toContain('.glb')
    expect(() => asked(spec, [model, secondModel, video, second])).toThrow('材质')
    expect(() => asked(spec, [model, first, second, video])).toThrow('三维模型')
    expect(() => asked(spec, [model, secondModel, second, video, first])).toThrow('没有使用')
  })
  it('reuses the rendered picture in an unrelated tool without carrying its model', () => {
    const request = asked({ kind: 'ink', style: 0 }, [model])
    expect(request.media).toEqual(['/media/' + first.asset])
    expect(request.meshes).toBeUndefined()
    const info = catalog({ kind: 'ink' })
    const recipe = studioRecipe(source, 'tool', studioDefault('ink', model), '', info)
    expect(recipe.creation?.studio?.media).toEqual([first])
  })
  it('can render a single motion frame without asking for a movie', () => {
    const spec = newScene()
    spec.objects[0]!.rig = { ...defaultRig(), motion: 1 }
    spec.frame = 35
    const request = asked(spec, [model, video])
    expect(request.kind).toBe('image')
    expect(request.creation?.studio).toMatchObject({ frame: 35 })
    expect(request.duration).toBeUndefined()
    expect(() => asked({ ...spec, frame: 36 }, [model, video])).toThrow()
    expect(() => asked(spec, [model, { ...video, duration: 60.1 }])).toThrow('60 秒')
    expect(() => asked({ ...spec, camera: { ...spec.camera, position: [0, 5, 0] } }, [model, video])).toThrow()
  })
  it('voices only the script and explicit design, never a picture that happened to be selected', () => {
    const spec = { kind: 'voice' as const, description: '温暖、慢速的旁白', language: 'zh' as const }
    const r = asked(spec, [], '第一场，雨夜。')
    expect(r).toMatchObject({ kind: 'audio', prompt: '第一场，雨夜。', media: [], creation: { studio: spec } })
    expect(r.duration).toBeUndefined()
    expect(() => asked(spec, [first], '第一场')).toThrow()
    expect(() => asked(spec, [], '台'.repeat(1501))).toThrow('1500')
  })

  it('honours a five-minute alignment without sending the recipe duration or rewriting the transcript', () => {
    const spec = { kind: 'align' as const, language: 'zh' as const, transcript: '片头。\n新的故事。' }
    expect(asked(spec, [{ ...video, duration: 300 }])).toMatchObject({ kind: 'audio', duration: 300, creation: { studio: spec } })
    expect(() => asked(spec, [{ ...audio, duration: 300.001 }])).toThrow('5 分钟')
  })

  it('preserves native geometry independently of slider limits when extracting lines or matching a reference', () => {
    const wide = { ...first, width: 7680, height: 1280 }
    expect(asked({ kind: 'ink', style: 1 }, [wide, second])).toMatchObject({
      width: 7680,
      height: 1280,
      media: ['/media/' + wide.asset, '/media/' + second.asset],
    })
    const clip = { ...video, duration: 0.52, fps: 23.976 }
    expect(asked({ kind: 'grade', strength: 0.5 }, [clip, first])).toMatchObject({ kind: 'video', duration: 0.52, fps: 23.976 })
    expect(asked({ kind: 'grade', strength: 0.25, lut: 'A'.repeat(39304) }, [first])).toMatchObject({
      kind: 'image',
      media: ['/media/' + first.asset],
    })
    expect(asked({ kind: 'tween', count: 2, fps: 16 }, [first, second])).toMatchObject({ kind: 'video', fps: 16, duration: 0.25 })
    expect(asked({ kind: 'tryon', steps: 20, free: true, category: 'tops', photo: 'flat-lay' }, [first, second])).toMatchObject({
      width: 576,
      height: 864,
      steps: 20,
    })
  })

  it('binds four corners in clockwise order and rejects a crossed or collapsed surface', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ]
    const spec = { kind: 'pins' as const, points, mode: 'surface' as const, size: 0.3, opacity: 0.9 }
    expect(asked(spec, [video, first]).creation?.studio).toEqual(spec)
    expect(() => asked({ ...spec, points: points.toReversed() }, [video, first])).toThrow('顺时针')
    expect(() => asked({ ...spec, points: points.with(1, points[3]!) }, [video, first])).toThrow('不同')
    expect(() => asked({ ...spec, points: points.toSpliced(1, 2, points[2]!, points[1]!) }, [video, first])).toThrow('不交叉')
  })

  it('accepts the first mask frame for matting but requires every frame for removal or a full green screen hint', () => {
    const hint = { ...video, asset: '6'.repeat(64) + '.webm', duration: 0.5 }
    const clean = { kind: 'clean' as const, grow: 5, scale: 0.4, window: 25 }
    const matte = { kind: 'matte' as const, background: 'image' as const, color: '#ffffff' }
    const keyer = { kind: 'keyer' as const, hint: 'video' as const, lowMemory: true }
    expect(asked(matte, [video, hint, first]).media).toEqual([video, hint, first].map((m) => '/media/' + m.asset))
    expect(() => asked(clean, [video, hint])).toThrow('逐帧对齐')
    expect(() => asked(clean, [{ ...video, duration: 0.04 }, first])).toThrow('至少两帧')
    expect(() => asked(clean, [video, { ...hint, duration: video.duration!, fps: 24.005 }])).toThrow('逐帧对齐')
    expect(() => asked(keyer, [video, hint])).toThrow('逐帧对齐')
    expect(asked({ ...keyer, hint: 'none' }, [video]).media).toEqual(['/media/' + video.asset])
  })

  it('keeps page order separate from the character bank and refuses missing or ambiguous roles', () => {
    const spec = { kind: 'manga' as const, names: ['林', '月'], ocr: true }
    expect(asked(spec, [third, first, second]).media).toEqual([third, first, second].map((m) => '/media/' + m.asset))
    expect(() => asked(spec, [first, second])).toThrow('1–12')
    expect(() => asked({ ...spec, names: ['林', ' 林 '] }, [first, second, third])).toThrow('不同的名字')
    expect(() => asked(spec, [first, second, { ...third, width: 9 }])).toThrow('10 像素')
  })
  it('reuses visible lettering boxes in reading order, without treating captions or hidden drafts as text', () => {
    const captions = letteringOf({
      ...source,
      creation: {
        regions: [
          { label: 'text', caption: 'title', text: ' 海报 ', bbox: [0.6, 0.2, 1, 0.4] },
          { label: 'text', caption: 'subtitle', text: '日期', bbox: [0, 0.8, 0.3, 1] },
          { label: 'text', caption: 'logo', text: '品牌', bbox: [0, 0.2, 0.4, 0.4] },
          { label: 'text', caption: 'hidden', text: '内部', hidden: true, bbox: [0, 0, 0.3, 0.1] },
          { label: 'text', caption: 'draft', text: '作废', bbox: [0, 0, 0, 0.1] },
          { label: 'character', caption: 'empty', bbox: [0.1, 0.5, 0.4, 0.7] },
        ],
      },
    })
    expect(captions.map((c) => c.text)).toEqual(['品牌', '海报', '日期'])
    const result = asked({ kind: 'retype', edits: captions, verify: true, repairs: 2 }, [first])
    expect(result.creation?.studio).toMatchObject({ edits: captions, repairs: 2 })
    expect(result.prompt).toBe('')
  })

  it('keeps reference roles in source order and respects the installed device limit', () => {
    const spec = { kind: 'fusion' as const, roles: ['coat', 'person', 'background'] }
    const media = [second, first, third]
    const r = asked(spec, media, 'harbour')
    expect(r.media).toEqual(media.map((m) => '/media/' + m.asset))
    expect(r.prompt).toBe('Image 1: coat\nImage 2: person\nImage 3: background\nharbour')
    expect(studioProblem({ spec, media }, { kind: 'fusion', maxInputs: 2 }, 'image')).toContain('2')
  })

  it('does not stretch short recordings, round a lip performance to whole fps or pass retarget padding as visible frames', () => {
    const recording = { ...video, duration: 22 / 24 }
    expect(asked({ kind: 'remake', frames: [0, 21] }, [recording, first, second], 'snow')).toMatchObject({ duration: 22 / 24, fps: 24 })
    expect(asked({ kind: 'lip', face: [0, 0, 1, 1], offset: -0.1 }, [{ ...recording, fps: 23.976 }, audio])).toMatchObject({
      duration: 22 / 24,
      fps: 23.976,
    })
    expect(asked({ kind: 'retarget', steps: 18 }, [first, { ...video, duration: 2.04 }])).toMatchObject({
      steps: 18,
      duration: 33 / 16,
      fps: 16,
    })
    expect(asked({ kind: 'separate', visual: 'none', anchors: [] }, [{ ...audio, duration: 0.25 }], 'waves')).toMatchObject({
      kind: 'audio',
      duration: 0.25,
    })
  })

  it('only adapts a non-native edit grid if explicitly requested, preserving a partially visible last frame', () => {
    const media = [{ ...video, duration: 1.01, fps: 30 }, first]
    const spec = { kind: 'remake' as const, frames: [24] }
    expect(studioProblem({ media, spec }, { kind: 'remake' }, 'video')).toContain('适配')
    expect(asked({ ...spec, conform: true }, media, 'night').duration).toBe(1.01)
    expect(
      studioProblem(
        { media: [{ ...video, duration: 0.916667 }, first], spec: { ...spec, conform: true, frames: [22] } },
        { kind: 'remake' },
        'video',
      ),
    ).toContain('超出')
  })

  it('plans a colour sequence from the target size and a spatial clip from the first photo, not a fixed generation preset', () => {
    const large = { ...third, width: 1600, height: 960 }
    expect(
      asked({ kind: 'colorize', closeGaps: true, propagate: true, corrections: [{ index: 0, x: 0.2, y: 0.3, color: '#cdef23' }] }, [
        first,
        second,
        large,
      ]),
    ).toMatchObject({ width: 1600, height: 960 })
    expect(asked({ kind: 'spatial', amount: 0.2, seconds: 3, path: 'push' }, [large, second])).toMatchObject({
      width: 960,
      height: 576,
      fps: 24,
      duration: 3,
    })
  })

  it.each<[string, Studio]>([
    [
      'a visible text string exceeding the edit limit',
      { media: [first], spec: { kind: 'retype', edits: [{ text: 'x'.repeat(121), box: [0, 0, 1, 1] }], verify: true, repairs: 1 } },
    ],
    [
      'extra attempts without a verifier',
      { media: [first], spec: { kind: 'retype', edits: [{ text: '鹿', box: [0, 0, 1, 1] }], verify: false, repairs: 1 } },
    ],
    ['a thumbnail too short for text detection', { media: [{ ...first, height: 63 }], spec: { kind: 'ocr' } }],
    [
      'an oversized poster for text correction',
      {
        media: [{ ...first, width: 4097 }],
        spec: { kind: 'retype', edits: [{ text: '鹿', box: [0, 0, 1, 1] }], verify: false, repairs: 0 },
      },
    ],
    ['an unsupported concept language', { media: [first], spec: { kind: 'concept', query: '自行车', threshold: 0.4, limit: 1 } }],
    [
      'an entire soundtrack selected as dialogue',
      {
        media: [video],
        spec: { kind: 'videoEdit', mode: 'dub', conform: true, invert: false, grow: 0, feather: 0, strength: 1, lock: [0, 1.001] },
      },
    ],
    [
      'a short moving mask',
      {
        media: [video, { ...video, duration: 0.8 }],
        spec: { kind: 'videoEdit', mode: 'paint', conform: true, invert: true, grow: 4, feather: 4, strength: 0.4 },
      },
    ],
    ['a duplicate pinned frame', { media: [video, first, second], spec: { kind: 'remake', frames: [1, 1], conform: true } }],
    [
      'a time hint beyond the sound',
      { media: [audio], spec: { kind: 'separate', anchors: [{ start: 1, end: 5, positive: true }], visual: 'none' } },
    ],
    ['a visual mask without a reference video', { media: [audio, first], spec: { kind: 'separate', anchors: [], visual: 'image' } }],
    ['a reference without a role', { media: [first, second], spec: { kind: 'fusion', roles: ['person'] } }],
    [
      'a correction on a deleted frame',
      {
        media: [first, second, third],
        spec: { kind: 'colorize', closeGaps: false, propagate: true, corrections: [{ index: 1, x: 0.1, y: 0.2, color: '#123456' }] },
      },
    ],
    [
      'an oversized drawing at the end of a sequence',
      {
        media: [first, second, third, { ...third, width: 4096, height: 4097 }],
        spec: { kind: 'colorize', closeGaps: false, propagate: true, corrections: [] },
      },
    ],
    [
      'a timelapse with fewer than one frame per second',
      { media: [{ ...video, duration: 3, fps: 0.5 }, audio], spec: { kind: 'lip', offset: 0, face: [0, 0, 1, 1] } },
    ],
    ['a motion donor shorter than one second', { media: [first, { ...video, duration: 0.3 }], spec: { kind: 'retarget', steps: 3 } }],
    ['two copies of a single view', { media: [first, first], spec: { kind: 'spatial', seconds: 3, path: 'orbit', amount: 0.4 } }],
    [
      'misaligned view aspect ratios',
      { media: [first, { ...second, height: 300 }], spec: { kind: 'spatial', seconds: 3, path: 'slide', amount: 0.4 } },
    ],
    ['a voice offset past the clip', { media: [video, audio], spec: { kind: 'lip', offset: 1, face: [0, 0, 0.8, 0.8] } }],
  ])('will not send %s to a local engine', (_, studio) => {
    const tool = { kind: studio.spec.kind, audio: true, video: true } as const
    expect(studioProblem(studio, tool, studioOutput(studio))).toBeTruthy()
  })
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
