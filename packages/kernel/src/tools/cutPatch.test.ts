import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import sharp from 'sharp'
import { expect, it, onTestFinished } from 'vitest'
import { shot } from '../fakeFilm'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import type { Principal } from '../shared/auth'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import type { Box } from '../shared/finish'
import { storedCut } from '../shared/followCut'
import { IMAGE, readImage, type Result } from '../shared/image'
import { mediaOf } from '../shared/media'
import { emptyCut, type Cut, type FilmClip } from '../shared/timeline'
import type { ClientView } from '../shared/view'
import { localProcesses } from '../testing'

const page = 'drawing'
const owner: Principal = {
  id: 'owner',
  name: 'Owner',
  kind: 'owner',
  scopes: ['view', 'edit', 'run', 'own'],
  createdAt: 0,
  expiresAt: null,
}
const box: Box = [0.25, 0.25, 0.75, 0.5]
const frame = 12
const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))

/** Only the request is scripted; the page report, agent permissions, plugin, files and undo history are the project's. */
async function open(
  options: { plugin?: boolean; video?: boolean; width?: number; clip?: Partial<FilmClip>; locked?: boolean; follows?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-patch-'))
  const plugins = join(root, 'plugins')
  await mkdir(plugins)
  if (options.plugin !== false)
    await symlink(fileURLToPath(new URL('../../../../plugins/steps-basic', import.meta.url)), join(plugins, 'steps-basic'))
  let args: NonNullable<Parameters<typeof fauxToolCall>[1]>
  let reply: { error: boolean; text: string; images: number }
  const answer: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role !== 'toolResult') return fauxAssistantMessage(fauxToolCall('prepare_cut_patch', args), { stopReason: 'toolUse' })
    reply = {
      error: last.isError,
      text: last.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''),
      images: last.content.filter((b) => b.type === 'image').length,
    }
    return fauxAssistantMessage('完成')
  }
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    builtInPlugins: plugins,
    version: '1.0',
    agentModels: () => fauxAgentModels(Array.from({ length: 32 }, () => answer)),
    ...(bin && { ffmpeg: bin }),
  })
  const leave = [kernel.connect(page, owner), kernel.connect('other', owner)]
  onTestFinished(async () => {
    for (const disconnect of leave) disconnect()
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  if (options.plugin !== false)
    await expect
      .poll(async () => (await kernel.session()).plugins.plugins.find((p) => p.id === 'picreation.steps-basic')?.state)
      .toBe('active')

  const width = 160,
    height = 80
  let result: Result
  if (options.video) {
    const processes = localProcesses(() => {})
    onTestFinished(() => processes.close())
    const file = join(root, 'two-colours.mp4')
    const made = await processes.run({
      name: 'fixture',
      command: 'ffmpeg',
      args: [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=160x80:r=8:d=1',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x80:r=8:d=1',
        '-filter_complex',
        '[0:v][1:v]concat=n=2:v=1:a=0',
        '-c:v',
        'mpeg4',
        file,
      ],
    })
    if (made.code !== 0) throw new Error(made.tail.join('\n'))
    const asset = await kernel.importMedia(
      (async function* () {
        yield await readFile(file)
      })(),
    )
    result = { asset, width, height, kind: 'video', duration: 2, fps: 8 }
  } else {
    const image = await sharp({ create: { width, height, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    result = { width, height, asset: await kernel.importImage(image) }
  }
  const sourceCard = await kernel.execute({
    command: 'node.create',
    args: {
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: {
        name: '原片',
        recipe: null,
        results: [result, ...(options.follows ? [{ ...result, width: 80 }] : [])],
        current: 0,
        size: 260,
        shotId: 'pier',
      },
    },
  })
  if (!sourceCard.ok) throw new Error(sourceCard.message)
  const original = (sourceCard.result as { id: string }).id
  const clip: FilmClip = {
    id: 'target',
    name: '镜头',
    source: mediaOf('原片', result, original),
    frames: 8,
    inFrame: 0,
    speed: 1,
    volume: 1,
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
  }
  const cut: Cut = {
    ...emptyCut('cut-1'),
    fps: 8,
    width: options.width ?? width,
    height,
    locked: options.locked ? ['picture'] : [],
    clips: [
      { ...clip, id: 'previous' },
      { ...clip, ...options.clip, ...(options.follows && { shotId: 'pier', follows: true }) },
    ],
  }
  const {
    document: { nodes },
  } = await kernel.session()
  const { film } = readFilm(nodes)
  const next = replaceEpisode(film, {
    ...film.episodes[0]!,
    story: { title: '', script: '', shots: [shot('pier')] },
    cuts: [storedCut(cut)],
  })
  const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
  if (!saved.ok) throw new Error(saved.message)
  const selection = { episodeId: 'episode-1', cutId: cut.id, frame, selectedIds: [clip.id], box, range: { start: 8, end: 16 } }
  const report = (changes: Partial<NonNullable<ClientView['cut']>> = {}) =>
    kernel.dispatch(
      'reportView',
      [
        {
          viewport: { x: 0, y: 0, width: 640, height: 320, zoom: 1 },
          selection: [],
          focused: true,
          film: { episode: selection.episodeId, cuts: { [selection.episodeId]: cut.id } },
          cut: { ...selection, ...changes },
        },
      ],
      { client: page, principal: owner },
    )
  await report()
  const call = async (fields: object = {}, client = page) => {
    const { documentId, rev } = await kernel.session()
    args = { documentId, rev, episodeId: selection.episodeId, cutId: cut.id, frame, box, clip: clip.id, ...fields }
    const { turn } = (await kernel.dispatch('agentPrompt', ['只准备独立的修补候选'], { client, principal: owner })) as { turn: string }
    const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
    await expect.poll(receipt, { timeout: 8000 }).toMatchObject({ reply: '完成' })
    expect((await receipt())!.outcome).toBe(reply.error ? 'error' : 'done')
    return { ...reply, turn }
  }
  const candidate = async () => {
    const { document } = await kernel.session()
    const node = Object.values(document.nodes).find((n) => n.type === IMAGE && n.id !== original)
    const p = readImage(node)!
    const step = p.steps[0]!
    const file = kernel.assetPath(String(step.settings['mask']))!
    const mask = await sharp(file).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true })
    return { p, step, info: mask.info, at: (x: number, y: number) => mask.data[y * width + x] }
  }
  return { kernel, call, report, candidate, result, original }
}

it('projects cover, zoom and pan into an editable erase mask without sending the image, changing the cut or touching its shared card', async () => {
  const { kernel, call, candidate, result } = await open({ width: 80, clip: { zoom: 2, panX: 1, panY: -1 } })
  const before = (await kernel.session()).document
  const answer = await call()
  expect(answer.error, answer.text).toBe(false)
  expect(answer.images).toBe(0)
  expect(JSON.parse(answer.text)).toMatchObject({ picture: expect.stringMatching(/^p\d+$/), referenceOnly: false })
  const { p, step, info, at } = await candidate()
  expect(p.results).toEqual([result])
  expect(step).toMatchObject({ on: true, kind: 'picreation.steps-basic:erase' })
  expect(info).toMatchObject({ width: 160, height: 80, channels: 1 })
  expect([at(129, 10), at(130, 10), at(149, 19), at(150, 19), at(135, 20)]).toEqual([0, 255, 255, 0, 0])
  expect(answer.text).not.toContain(step.settings['mask'])
  const after = await kernel.session()
  expect(after.runs).toEqual([])
  expect(after.document.nodes).toMatchObject(before.nodes)
  expect((await kernel.undoTurn(answer.turn)).ok).toBe(true)
  expect((await kernel.session()).document).toEqual(before)
})

it('inverts interpolated translation, scale and 45-degree rotation at the local frame without painting the bounding corners', async () => {
  const { report, call, candidate } = await open({
    clip: {
      fit: 'contain',
      keyframes: [
        { frame: 0, x: 0, rotation: 0, scale: 1 },
        { frame: 8, x: 0.25, rotation: 90, scale: 1.5 },
      ],
    },
  })
  const square: Box = [0.5, 0.25, 0.75, 0.75]
  await report({ box: square })
  const answer = await call({ box: square, prompt: '一盏灯' })
  expect(answer.error, answer.text).toBe(false)
  const { step, at } = await candidate()
  expect(step).toMatchObject({ kind: 'picreation.steps-basic:inpaint', settings: { prompt: '一盏灯' } })
  expect([at(80, 40), at(60, 40), at(100, 40), at(60, 20), at(56, 40), at(100, 60)]).toEqual([255, 255, 255, 0, 0, 0])
})

async function editOldPatch(strength: number, patch: object) {
  const { kernel, original, result } = await open()
  const settings = { mask: result.asset, prompt: 'fog', strength, seed: 42, model: 'paint', count: 2 }
  const before = { id: 'paint', kind: 'picreation.steps-basic:inpaint', version: 2, on: true, settings }
  const saved = await kernel.execute({ command: 'image.setSteps', args: { id: original, steps: [before] } })
  if (!saved.ok) throw new Error(saved.message)
  const caller = agent(['view', 'edit'])
  const tool = async (name: string, args: object) =>
    (await modern({ fetch: (request, by) => kernel.mcp(request, by) }, caller, 'tools/call', { name, arguments: args })).body.result
  await tool('find_items', {})
  const reply = await tool('edit_steps', { item: 'p1', ops: [{ change: 1, settings: patch }] })
  const after = readImage((await kernel.session()).document.nodes[original])!.steps[0]
  return { before, after, reply }
}

it.each([
  [{ prompt: 'sunlight' }, 0],
  [{ feather: 0.12 }, 0.12],
] as const)('migrates a saved inpaint before applying the agent’s changes: %j', async (patch, feather) => {
  const { before, after } = await editOldPatch(0.65, patch)
  expect(after).toEqual({ ...before, version: 3, settings: { ...before.settings, ...patch, feather } })
})

it('reports a failed migration and leaves the patch untouched even when the agent supplied all the missing settings', async () => {
  const { before, after, reply } = await editOldPatch(2, { strength: 0.65, feather: 0.12 })
  expect(reply?.['isError']).toBe(true)
  expect(reply?.['content']).toContainEqual(expect.objectContaining({ text: expect.stringContaining('Step 1') }))
  expect(after).toEqual(before)
})

it('rejects a box drawn on a picture that the shot has shown another in place of since', async () => {
  const { kernel, call, original } = await open({ follows: true })
  const { rev } = await kernel.session()
  expect((await kernel.execute({ command: 'image.setCurrent', args: { id: original, index: 1 } })).ok).toBe(true)
  expect((await call({ rev })).error).toBe(true)
  expect((await call()).error).toBe(false)
})

it('rejects another page, stale targets, raw mask injection, mismatched frame, selection and range, and a box in a letterbox', async () => {
  const { kernel, call, report } = await open({ width: 80, clip: { fit: 'contain' } })
  const before = await kernel.session()
  const wrong: Box = [0.1, 0, 0.4, 0.1]
  expect((await call({}, 'other')).error).toBe(true)
  for (const bad of [
    { documentId: 'old' },
    { rev: 0 },
    { frame: 11 },
    { box: wrong },
    { clip: 'previous' },
    { mask: `${'a'.repeat(64)}.png` },
  ])
    expect((await call(bad)).error).toBe(true)
  await report({ selectedIds: [] })
  expect((await call()).error).toBe(true)
  await report({ range: { start: 8, end: frame } })
  expect((await call()).error).toBe(true)
  await report({ box: wrong })
  expect((await call({ box: wrong })).text).toContain('可见画面')
  expect((await kernel.session()).document).toEqual(before.document)
})

it.each([
  ['a protected picture', { clip: { protected: true as const } }],
  ['a locked track', { locked: true }],
  ['a missing step plugin', { plugin: false }],
] as const)('refuses %s before creating a candidate', async (_, options) => {
  const { kernel, call } = await open(options)
  const before = await kernel.session()
  expect((await call()).error).toBe(true)
  expect((await kernel.session()).document).toEqual(before.document)
})

it.skipIf(!bin)('uses the exact trimmed video frame as a reference, never as an automatic replacement', async () => {
  const { kernel, call, candidate } = await open({ video: true, clip: { inFrame: 8 } })
  const before = readFilm((await kernel.session()).document.nodes).film
  const answer = await call()
  expect(answer.error, answer.text).toBe(false)
  expect(answer.images).toBe(0)
  expect(JSON.parse(answer.text)).toMatchObject({ referenceOnly: true })
  const { p } = await candidate()
  const { channels } = await sharp(kernel.assetPath(p.results[0]!.asset)!).stats()
  expect(channels[2]!.mean).toBeGreaterThan(240)
  expect(readFilm((await kernel.session()).document.nodes).film).toEqual(before)
})
