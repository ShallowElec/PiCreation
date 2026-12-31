import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, stepChain, type ImageParams } from '@picreation/kernel/shared/image'
import { studioDefault } from '@picreation/kernel/shared/studio'
import { TEXT } from '@picreation/kernel/shared/text'
import { describe, expect, it } from 'vitest'
import { linOf, storyOf } from '../storyboard/fakeStory'
import { assetsOf, copy, namedHere, placed, settledIn, transfer, type Copied } from './clipboard'
import { incoming } from './incoming'
import { intersects } from './geometry'

const file = (c: string, ext = 'png') => `${c.repeat(64)}.${ext}`
const copied = (params: Record<string, unknown>): Copied => ({
  kind: 'picreation/pictures',
  nodes: [{ key: 'a', type: 'image', position: { x: 0, y: 0 }, params }],
  edges: [],
})

it('copies a card with its edit steps and without what a tool on it was set to and did not run', () => {
  const step = { id: 's', on: true, kind: 'acme.steps:tone', version: 1, settings: {} }
  const params = {
    name: '图',
    recipe: null,
    results: [],
    current: 0,
    size: 256,
    steps: [step, { ...step, id: 'd', on: false, draft: 'owner' }],
  }
  const doc: ProjectDocument = { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  expect(copy(doc, ['a'], () => ({ settings: {} }))?.nodes[0]?.params['steps']).toEqual([step])
})

describe('the files a copied picture brings along', () => {
  it.each([
    ['a video result and its poster', { results: [{ asset: file('1', 'mp4'), poster: file('2') }] }, [file('1', 'mp4'), file('2')]],
    [
      "every variant a step's run made, not only the one shown",
      { outputs: { s: { asset: file('3'), variants: [{ asset: file('3') }, { asset: file('4') }, { asset: file('5') }] } } },
      [file('3'), file('4'), file('5')],
    ],
    [
      'the masks a step and its older results were made with, which choosing one brings back',
      {
        steps: [{ settings: { mask: file('b'), strength: 1 } }],
        outputs: {
          s: {
            asset: file('3'),
            made: { step: { settings: { mask: file('b') } } },
            variants: [{ asset: file('3') }, { asset: file('4'), made: { step: { settings: { mask: file('e') } } } }],
          },
        },
      },
      [file('b'), file('3'), file('4'), file('e')],
    ],
    [
      "a video step's output and variants with their posters",
      {
        outputs: {
          s: {
            asset: file('6', 'mp4'),
            poster: file('7'),
            variants: [
              { asset: file('6', 'mp4'), poster: file('7') },
              { asset: file('8', 'mp4'), poster: file('9') },
            ],
          },
        },
      },
      [file('6', 'mp4'), file('7'), file('8', 'mp4'), file('9')],
    ],
    [
      'the clean line-art layer needed to erase hand-drawn strokes after a cross-project paste',
      { results: [{ asset: file('a'), drawing: { kind: 'lineart', base: file('b'), strokes: [] } }] },
      [file('a'), file('b')],
    ],
    [
      'every frozen input, hidden layer, tracking mask and poster, including a different design from history',
      {
        recipe: { creation: { studio: { media: [{ asset: file('1') }, { asset: file('2', 'wav') }] } } },
        results: [
          { asset: file('3'), layers: [{ asset: file('4'), visible: false }, { asset: file('5') }] },
          {
            asset: file('6', 'mp4'),
            made: { recipe: { creation: { studio: { media: [{ asset: file('7', 'mp4'), poster: file('8') }] } } } },
            tracking: { mask: { asset: file('9', 'webm'), poster: file('a') } },
          },
        ],
      },
      [
        file('1'),
        file('2', 'wav'),
        file('3'),
        file('4'),
        file('5'),
        file('6', 'mp4'),
        file('7', 'mp4'),
        file('8'),
        file('9', 'webm'),
        file('a'),
      ],
    ],
    [
      'every extra and poster on earlier results, without treating recognized text as another asset',
      {
        current: 1,
        results: [
          {
            asset: file('1'),
            extras: [{ asset: file('2', 'wav') }, { asset: file('3', 'mp4'), poster: file('4') }, { asset: file('5') }],
          },
          { asset: file('6'), studioData: { lines: [{ text: file('7') }] } },
        ],
      },
      [file('1'), file('2', 'wav'), file('3', 'mp4'), file('4'), file('5'), file('6')],
    ],
    [
      'only real model links, not file-like names, malformed links or ordinary plugin settings',
      {
        name: file('1', 'glb'),
        steps: [{ settings: { model: file('2', 'glb') } }],
        results: [
          { asset: file('3'), mesh: '../model.glb' },
          { asset: file('4'), mesh: file('5') },
        ],
      },
      [file('3'), file('4')],
    ],
    [
      'the workflow file its recipe came from',
      { recipe: { source: { model: 'workflow:b', plugin: 'flows', asset: file('b', 'json') } } },
      [file('b', 'json')],
    ],
    [
      'the workflow file a result was made with, once the card’s model changed',
      { results: [{ asset: file('c'), made: { recipe: { source: { model: 'workflow:d', plugin: 'flows', asset: file('d', 'json') } } } }] },
      [file('c'), file('d', 'json')],
    ],
  ])('include %s', (_, params, files) => {
    expect(assetsOf(copied(params)).sort()).toEqual(files.sort())
  })

  it('leave out what a plugin’s card names a file by that is no asset id, so the others still come along', () => {
    const board: Copied = {
      kind: 'picreation/pictures',
      nodes: [
        {
          key: 'b',
          type: 'acme.boards:board',
          position: { x: 0, y: 0 },
          params: { results: [{ asset: 'cover.png', poster: '../x.png' }, { asset: file('a') }] },
        },
      ],
      edges: [],
    }
    expect(assetsOf(board)).toEqual([file('a')])
  })
})

/** Picture `p`, described as 旧的描述 in its own recipe and 雾中灯塔 by text `t`, with values of a plugin's recipe field. */
function described(): ProjectDocument {
  const backend = { models: [], runsOn: {}, backends: [] } as unknown as BackendInfo
  const recipe = { ...defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '旧的描述'), plugins: PLUGINS }
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  return {
    nodes: {
      p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
      t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } },
    },
    edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } } },
  } as unknown as ProjectDocument
}
const PLUGINS = { 'acme.style': { style: 'ink' } }
const copiedRecipe = (ids: string[]) =>
  (copy(described(), ids, () => undefined)?.nodes.find((n) => n.key === 'p')?.params as ImageParams).recipe

it.each([
  ['without the text keeps the text’s description in its own recipe', ['p'], '雾中灯塔'],
  ['with the text keeps its own description under the text', ['p', 't'], '旧的描述'],
])('a picture a text describes on an old line copied %s', (_, ids, prompt) => {
  expect(copiedRecipe(ids)?.prompt).toBe(prompt)
})

it.each([
  ['alone', ['p']],
  ['with the text that describes it', ['p', 't']],
])('a picture copied %s keeps the values of plugins’ recipe fields', (_, ids) => {
  expect(copiedRecipe(ids)?.plugins).toEqual(PLUGINS)
})

describe('a copied card that follows a shot of a film', () => {
  const doc = described()
  const p = doc.nodes['p']!
  const film = {
    nodes: {
      p: {
        ...p,
        params: { ...p.params, shotId: 's1', shotSince: 5, lastWords: true, recipe: { ...copiedRecipe(['p', 't']), prompt: '' } },
      },
      ...storyOf('s1', '船靠岸'),
    },
    edges: {},
  } as unknown as ProjectDocument
  const copied = copy(film, ['p'], () => undefined)!

  it.each<[string, ProjectDocument, { shotId?: string; prompt: string }]>([
    ['goes on following it where the shot is', film, { shotId: 's1', prompt: '' }],
    ['is of no shot elsewhere, with what the shot said as its own prompt', described(), { prompt: '船靠岸' }],
  ])('%s', (_, into, { prompt, ...shot }) => {
    const [{ params, ...node }] = settledIn(copied.nodes, into) as [Copied['nodes'][number]]
    const { shotId, recipe } = params as unknown as ImageParams
    // When it came to its shot, and whose words its prompt is, are told of the card itself, not of a copy.
    expect(Object.keys(params)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(shotSince|lastWords)$/)]))
    expect({ words: 'words' in node, shotId, prompt: recipe?.prompt }).toEqual({ words: false, shotId: undefined, ...shot, prompt })
  })

  it.each<[string, ProjectDocument, string]>([
    ['stays without a name of its own where the shot is', film, '未命名'],
    ['has the name it showed as its own elsewhere', described(), '船靠岸'],
  ])('named by its shot, %s', (_, into, name) => {
    const unnamed = { ...film, nodes: { ...film.nodes, p: { ...p, params: { ...film.nodes['p']!.params, name: '未命名' } } } }
    const [node] = settledIn(copy(unnamed, ['p'], () => undefined)!.nodes, into)
    expect(node!.params['name']).toBe(name)
    expect(node).not.toHaveProperty('title')
  })

  it('without a recipe is of no shot elsewhere, and is as it was', () => {
    const plain = { ...film, nodes: { ...film.nodes, p: { ...p, params: { ...p.params, shotId: 's1', recipe: null } } } }
    const [node] = settledIn(copy(plain, ['p'], () => undefined)!.nodes, described())
    expect(node!.params).toMatchObject({ recipe: null })
    expect(node!.params).not.toHaveProperty('shotId')
  })

  const own = { ...p, params: { ...p.params, shotId: 's1', recipe: { ...copiedRecipe(['p', 't']), prompt: '雨中的码头' } } }
  const cast = { nodes: { p: own, ...storyOf('s1', '船靠岸'), ...linOf(file('8'), 's1') }, edges: {} } as unknown as ProjectDocument
  it.each<[string, ProjectDocument, object]>([
    [
      'them as its own where the project has them',
      { nodes: linOf(file('8')), edges: {} },
      { cast: ['lin'], prompt: '雨中的码头', negative: '' },
    ],
    ['what they look like elsewhere', described(), { cast: undefined, prompt: '雨中的码头。林夏：短发。', negative: '眼镜' }],
  ])('keeps, of the people of a shot that is gone, %s', (_, into, kept) => {
    const [node] = settledIn(copy(cast, ['p'], () => undefined)!.nodes, into)
    const { cast: refs, recipe } = node!.params as unknown as ImageParams
    expect({ cast: refs?.map((r) => r.entityId), prompt: recipe?.prompt, negative: recipe?.negative }).toEqual(kept)
  })

  it('gives other apps what the shot says', () => {
    expect(transfer(copied).text).toBe('船靠岸')
  })
})

describe('copied cards on the system clipboard', () => {
  const copied = () => copy(described(), ['p', 't'], () => undefined)!

  it.each([
    ['a picture alone', ['p']],
    ['a picture with the text that describes it', ['p', 't']],
  ])('give other apps the prompt of %s as words, never the cards’ data', (_, ids) => {
    expect(transfer(copy(described(), ids, () => undefined)!).text).toBe('雾中灯塔')
  })

  it('give other apps the prompt of a picture a copied text adds to as its own words joined with the text’s', () => {
    const doc = described()
    const p = doc.nodes['p']!
    const added = { ...doc, nodes: { ...doc.nodes, p: { ...p, params: { ...p.params, textMode: 'after' } } } }
    expect(transfer(copy(added, ['p', 't'], () => undefined)!).text).toBe('旧的描述，雾中灯塔\n\n雾中灯塔')
  })

  it('copies a model and scene together with distinct frozen models from the current and historical scenes', () => {
    const p = described().nodes['p']!
    const preview = { kind: 'image' as const, asset: file('1'), width: 768, height: 768 }
    const model = { ...preview, mesh: file('2', 'glb') }
    const previous = {
      ...preview,
      kind: 'video' as const,
      asset: file('3', 'webm'),
      poster: file('4'),
      duration: 3,
      fps: 12,
      mesh: file('5', 'glb'),
    }
    const base = copiedRecipe(['p'])!
    const recipe = { ...base, creation: { studio: studioDefault('scene3d', model) } }
    const made = { recipe: { ...base, creation: { studio: studioDefault('scene3d', previous) } }, inputs: [], at: 1 }
    const results = [
      { ...preview, mesh: file('6', 'glb'), made },
      { ...preview, mesh: file('7', 'glb') },
    ]
    const nodes = {
      p: { ...p, params: { ...p.params, recipe, results } },
      m: { ...p, id: 'm', params: { ...p.params, recipe: null, results: [model] } },
    }
    const { html, text } = transfer(copy({ nodes, edges: {} }, ['m', 'p'], () => undefined)!)
    const pasted = incoming([], (type) => (type === 'text/html' ? html : text))
    if (pasted?.kind !== 'copied') throw new Error('not a group')
    expect(pasted.copied.nodes[1]?.params).toMatchObject({ recipe, results })
    expect(assetsOf(pasted.copied).sort()).toEqual([
      preview.asset,
      model.mesh,
      previous.asset,
      previous.poster,
      previous.mesh,
      file('6', 'glb'),
      file('7', 'glb'),
    ])
  })

  it('keeps historical timed words and ordered video outputs on the card without copying their text as assets or prompts', () => {
    const p = described().nodes['p']!
    const media = { asset: file('1', 'mp4'), kind: 'video' as const, width: 64, height: 64, fps: 23.976, duration: 2 }
    const spec = { kind: 'align' as const, transcript: file('a'), language: 'zh' as const }
    const base = copiedRecipe(['p'])!
    const recipe = { ...base, output: 'audio' as const, prompt: '', creation: { studio: { spec, media: [media] } } }
    const words = [{ text: file('b'), start: 0, end: 1 }]
    const first = {
      asset: file('2', 'wav'),
      kind: 'audio' as const,
      width: 64,
      height: 64,
      duration: 2,
      studioData: { words },
      made: { recipe, inputs: [], at: 1 },
    }
    const extras = [
      { ...media, asset: file('4', 'webm'), poster: file('5') },
      { ...media, asset: file('3', 'webm') },
    ]
    const results = [first, { ...media, extras }]
    const card = { ...p, params: { ...p.params, current: 1, results } }
    const copyOf = copy({ nodes: { p: card }, edges: {} }, ['p'], () => undefined)!
    const { text, html } = transfer(copyOf)
    expect(text).toBe('旧的描述')
    const pasted = incoming([], (type) => (type === 'text/html' ? html : text))
    if (pasted?.kind !== 'copied') throw new Error('not a card')
    expect(pasted.copied.nodes[0]?.params['results']).toEqual(results)
    expect(assetsOf(pasted.copied).sort()).toEqual([media.asset, first.asset, file('3', 'webm'), file('4', 'webm'), file('5')])
  })

  it.each([
    ['as copied', (html: string) => html],
    ['wrapped in a document of the system’s', (html: string) => `<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`],
  ])('paste back as the same cards from the HTML %s', (_, wrap) => {
    const words = transfer(copied())
    expect(incoming([], (type) => ({ 'text/plain': words.text, 'text/html': wrap(words.html) })[type] ?? '')).toEqual({
      kind: 'copied',
      copied: copied(),
    })
  })
})

describe('a copied picture’s models', () => {
  const home = '/home/zoe7'
  const sha256 = 'c'.repeat(64)
  const model = `path:${home}/models/juggernaut-xl.safetensors`
  const lora = `path:${home}/loras/ink.safetensors`
  const step = `${home}/rembg/u2net.onnx`
  const control = 'C:\\Users\\zoe7\\cn\\depth.safetensors'
  const remove = { kind: 'acme.steps:remove', version: 1, settings: { model: step } }
  const fields = () => ({ settings: { model: { type: 'model' as const, title: '模型', task: 'remove-background' } } })

  /**
   * A picture whose model only its result’s provenance knows the hash of, with a LoRA, a ControlNet, a grid axis and a
   * step that are paths.
   */
  function pathed(): ProjectDocument {
    const backend = { models: [], runsOn: {}, backends: [] } as unknown as BackendInfo
    const made = defaultRecipe({ model, tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
    const recipe = { ...made, loras: [{ id: lora, strength: 1 }], control: { ...made.control, adapter: control } }
    const provenance = {
      app: '1.0.0',
      backend: { id: 'b', plugin: 'acme.b', version: '1.0.0' },
      models: [{ kind: 'model' as const, id: model, name: 'J', sha256 }],
    }
    const params: ImageParams = {
      name: '灯塔',
      recipe,
      results: [{ asset: file('1'), width: 64, height: 64, made: { recipe, inputs: [], seed: 1, provenance } }],
      current: 0,
      size: 256,
      steps: [{ id: 's1', on: true, ...remove }],
      outputs: { s1: { asset: file('2'), width: 64, height: 64, made: { input: file('1'), step: remove } } },
      gridAxes: [{ kind: 'lora', id: lora }],
    }
    return { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } as unknown as ProjectDocument
  }
  const copiedParams = () => copy(pathed(), ['p'], fields)?.nodes[0]?.params as ImageParams

  it('are named by their hash or their file’s name, and the copied text names no path', () => {
    const text = JSON.stringify(copy(pathed(), ['p'], fields))
    expect(text).not.toMatch(/zoe7/)
    // No string starts with a path, alone or after an id's prefix: not the models', nor the project folder's.
    expect(text).not.toMatch(/"(?:[a-z][\w+.-]*:)?(?:\/(?!\/)|~[\\/]|[a-z]:\\\\)/i)
    expect(text).toContain(`sha256:${sha256}`)
    expect(text).toContain('"ink"')
  })

  it('leave its step outputs current', () => {
    expect(stepChain(copiedParams()).map((link) => link.fresh)).toEqual([true])
  })

  it('come back, pasted on the machine they were copied on, to the step model and ControlNet they were', () => {
    const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [{ id: control, name: 'Depth', kinds: ['depth'] }] }
    const here = {
      models: [{ id: step, name: 'U2Net', tiers: [], backend: 'b', capabilities: ['remove-background'] }],
      runsOn: {},
      backends: [{ id: 'b', name: 'B', plugin: 'acme.b', ready: true, offers }],
    } as unknown as BackendInfo
    const pasted = namedHere(copy(pathed(), ['p'], fields)?.nodes ?? [], here, fields)[0]?.params as ImageParams
    expect([pasted.steps[0]?.settings['model'], pasted.recipe?.control.adapter]).toEqual([step, control])
    expect(stepChain(pasted).map((link) => link.fresh)).toEqual([true])
  })
})

describe('where pasted pictures go', () => {
  const one = copied({ name: '图', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} })
  const box = (nodes: Copied['nodes']) => ({ ...nodes[0]!.position, w: 320, h: 240 })

  it('puts a second paste at the same point clear of the first, so the copies do not stack', () => {
    const first = box(placed(one, { x: 0, y: 0 }, []))
    expect(intersects(box(placed(one, { x: 0, y: 0 }, [first])), first)).toBe(false)
  })

  it('keeps a paste at the window’s edge inside the room in view, its ports clear of the tool rail', () => {
    // The room a new card lands in, its left past the tool rail (useBringIn); the paste asked for at its edge.
    const view = { x: 64, y: 40, w: 1500, h: 900 }
    const { x } = box(placed(one, { x: 200, y: 600 }, [], view))
    // The ports hang 26 px left of the picture (CARD_CHROME), which is what must clear the room's edge.
    expect(x - 26).toBeGreaterThanOrEqual(view.x)
  })
})
