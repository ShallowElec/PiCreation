import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { shot } from './fakeFilm'
import { replying } from './fixtures/decided'
import { createKernel } from './kernel'
import { BUILTIN } from './shared/agentMode'
import type { History } from './shared/api'
import type { Principal } from './shared/auth'
import { activeCut, filmId, readFilm } from './shared/film'
import { followCut } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import { emptyCut, filmLength, playedCut } from './shared/timeline'

it('edits the open version in place, plays to the end of the closing title and undoes the turn without losing the storyboard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-agent-cut-'))
  const change: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role !== 'toolResult' || last.content[0]?.type !== 'text') throw new Error('No timeline was returned')
    const { documentId, rev, episodeId, cutId, clips } = JSON.parse(last.content[0].text) as {
      documentId: string
      rev: number
      episodeId: string
      cutId: string
      clips: { id: string }[]
    }
    return fauxAssistantMessage(
      fauxToolCall('edit_timeline', {
        documentId,
        rev,
        episodeId,
        cutId,
        operations: [
          { type: 'trim', clip: clips[1]!.id, edge: 'end', frames: 24 },
          { type: 'title', at: 72, frames: 24, text: '归航' },
        ],
      }),
      { stopReason: 'toolUse' },
    )
  }
  const models = fauxAgentModels([
    fauxAssistantMessage(fauxToolCall('read_cut', {}), { stopReason: 'toolUse' }),
    change,
    fauxAssistantMessage('好'),
  ])
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    agentModels: () => models,
  })
  try {
    const shots = [shot('dock', { duration: '2' }), shot('boat', { duration: '2' })]
    const story = { id: filmId('story', 'episode-1'), params: { title: '港口', script: '', shots } }
    const saved = await kernel.execute({ command: 'film.save', args: { put: [story], remove: [] } })
    if (!saved.ok) throw new Error(saved.message)
    const view = async () => {
      const { document } = await kernel.session()
      const episode = readFilm(document.nodes).film.episodes[0]!
      return { versions: episode.cuts.map((cut) => cut.id), cut: followCut(document, episode, activeCut(episode), NOTHING_OFFERED) }
    }
    const before = await view()
    const heard: History[] = []
    kernel.on('history', ({ history }) => heard.push(history))
    const { turn } = await kernel.agentPrompt('第二镜缩到一秒，片尾接一秒黑底标题「归航」')
    await expect
      .poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn))
      .toMatchObject({ outcome: 'done', wrote: true })
    const { cut, versions } = await view()
    expect(versions).toEqual(before.versions)
    expect(cut.clips.map((clip) => clip.frames)).toEqual([48, 24])
    expect(cut.captions).toMatchObject([{ text: '归航', start: 72, frames: 24 }])
    expect(filmLength(playedCut(cut))).toBe(96)
    // The page's own undo takes it too, which it heard as the turn ended, and names the cut it changes.
    const { history } = await kernel.session()
    expect(heard.at(-1)).toEqual(history)
    expect(history).toMatchObject({ undo: '小派：改了 1 处', undoCuts: [filmId('cut', 'episode-1', cut.id)] })
    expect(await kernel.undo()).toMatchObject({ ok: true, result: { turn } })
    expect(await view()).toEqual(before)
    expect(await kernel.redo()).toMatchObject({ ok: true })
    expect(filmLength(playedCut((await view()).cut))).toBe(96)
    expect(await kernel.undoTurn(turn)).toMatchObject({ ok: true })
    expect(await view()).toEqual(before)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('turns an unboarded script into editable subtitles under a zero-cost plan without asking for the same text twice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-script-cut-'))
  const page = {
    client: 'author',
    principal: {
      id: 'test',
      kind: 'owner',
      scopes: ['view', 'edit', 'run', 'own'],
      createdAt: 0,
      expiresAt: null,
      name: 'Author',
    } satisfies Principal,
  }
  const use = (name: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
  const script = '暮色渐深。\n塔灯亮了。'
  let edit: NonNullable<Parameters<typeof fauxToolCall>[1]>
  const models = fauxAgentModels(
    [
      use('read_story', {}),
      ({ messages }) => {
        const result = messages.at(-1)
        if (result?.role !== 'toolResult' || result.content[0]?.type !== 'text') throw new Error('Missing project context')
        const { episodeId, scene, rev } = JSON.parse(result.content[0].text) as { episodeId: string; scene: string; rev: number }
        return use('read_story', { episodeId, scene, rev })
      },
      use('read_cut', {}),
      ({ messages }) => {
        const reports = messages.flatMap((m) =>
          m.role === 'toolResult' && !m.isError && m.content[0]?.type === 'text' && ['read_story', 'read_cut'].includes(m.toolName)
            ? [m.content[0].text]
            : [],
        )
        const { source } = JSON.parse(reports[1]!) as { source: string }
        const { documentId, episodeId, rev, cutId, fps } = JSON.parse(reports[2]!) as {
          documentId: string
          episodeId: string
          rev: number
          cutId: string
          fps: number
        }
        edit = {
          documentId,
          episodeId,
          rev,
          cutId,
          operations: source.split('\n').map((text, i) => ({ type: 'subtitle', at: i * fps, frames: fps, text })),
        }
        return use('propose_plan', { summary: '为每句原文各留一秒', lines: [{ tool: 'edit_timeline', args: edit }] })
      },
      fauxAssistantMessage('[waiting] 请确认这两句字幕。'),
      () => use('edit_timeline', edit),
      fauxAssistantMessage('两句已上屏。'),
    ],
    { billing: 'plan', cost: 0.02 },
  )
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.0',
    agentModels: () => models,
  })
  try {
    kernel.connect(page.client, page.principal)
    await kernel.setAgentMode({ agent: BUILTIN, mode: 'review', here: false })
    const id = filmId('story', 'episode-1')
    const result = await kernel.execute({
      command: 'film.save',
      args: { put: [{ id, params: { title: '灯塔', script, shots: [] } }], remove: [] },
    })
    if (!result.ok) throw new Error(result.message)
    const { turn } = (await kernel.dispatch('agentPrompt', ['请按剧本每句做一秒字幕'], page)) as { turn: string }
    await expect.poll(async () => (await kernel.agentState()).receipts[0]).toMatchObject({ turn, outcome: 'waiting', wrote: false })
    const [ask] = (await kernel.session()).questions
    expect(ask).toMatchObject({ summary: '为每句原文各留一秒', lines: [{ effect: 'edit' }] })
    await kernel.dispatch('answerQuestion', [ask!.id, replying(ask!.lines, true)], page)
    await expect
      .poll(async () => (await kernel.agentState()).receipts[0])
      .toMatchObject({
        outcome: 'done',
        wrote: true,
        reply: '两句已上屏。',
        total: [{ currency: 'USD', amount: 0 }],
      })
    const episode = readFilm((await kernel.session()).document.nodes).film.episodes[0]!
    expect(episode.story).toMatchObject({ script, shots: [] })
    expect(activeCut(episode).captions).toMatchObject([
      { text: '暮色渐深。', start: 0, frames: 24 },
      { text: '塔灯亮了。', start: 24, frames: 24 },
    ])
    expect((await kernel.session()).runs).toEqual([])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('prepares a spoken line, waits for the approved take, then fits it to the cue as one undoable edit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-spoken-cut-'))
  const plugins = join(dir, 'plugins')
  await mkdir(plugins)
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(plugins, 'fake-backend'))
  const owner: Principal = {
    id: 'owner',
    name: 'Owner',
    kind: 'owner',
    scopes: ['view', 'edit', 'own', 'run'],
    createdAt: 1,
    expiresAt: null,
  }
  const page = { principal: owner, client: 'voice' }
  const use = (name: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
  let consent: { tool: string; args: NonNullable<Parameters<typeof fauxToolCall>[1]> } | undefined
  const propose = (summary: string, tool: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>) => {
    consent = { tool, args }
    return use('propose_plan', { summary, lines: [consent] })
  }
  let model: string
  let picture: string
  let target: { documentId: string; episodeId: string; cutId: string; rev: number }
  const fromReport = (text: string) => {
    const { documentId, episodeId, cutId, rev } = JSON.parse(text) as typeof target
    return { documentId, episodeId, cutId, rev }
  }
  const steps = [
    (text: string) => {
      target = fromReport(text)
      return propose('准备台词', 'prepare_cut_voice', { ...target, model, lines: [{ cue: 'fog', speaker: '阿遥', text: 'Foggy' }] })
    },
    (text: string) => {
      picture = JSON.parse(text).lines[0].picture
      return propose('为阿遥制作英文配音', 'generate', { items: [picture] })
    },
    (text: string) => use('wait_for_run', { runs: [/\br\d+\b/.exec(text)![0]], timeout_s: 10 }),
    (text: string) => (text.includes('done, 1 new result') ? use('read_cut', {}) : fauxAssistantMessage(text)),
    (text: string) => {
      target = fromReport(text)
      return use('search_cut_media', { ...target, picture, kind: 'audio' })
    },
    (text: string) =>
      propose('对齐配音和字幕', 'compose_cut', {
        ...target,
        apply: true,
        operation: {
          type: 'localize',
          language: '英语',
          mode: 'bilingual',
          fit: 'fit',
          lines: [{ cue: 'fog', text: 'Foggy', audio: JSON.parse(text).matches[0].ref }],
        },
      }),
  ]
  const answer: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role !== 'toolResult') {
      const approved = consent
      consent = undefined
      return approved ? use(approved.tool, approved.args) : use('read_cut', {})
    }
    const content = last.content[0]
    const text = content?.type === 'text' ? content.text : ''
    if (last.isError) return fauxAssistantMessage(text)
    if (last.toolName === 'propose_plan' && text.startsWith('Not done yet')) return fauxAssistantMessage('[waiting] 请确认。')
    return steps.shift()?.(text) ?? fauxAssistantMessage('配音完成')
  }
  vi.stubEnv('PICREATION_MOCK_STEP_MS', '1')
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    builtInPlugins: plugins,
    fakeBackend: true,
    agentModels: () => fauxAgentModels(Array.from({ length: 16 }, () => answer)),
  })
  try {
    kernel.connect(page.client, owner)
    await kernel.setAgentMode({ agent: BUILTIN, mode: 'review', here: false })
    const available = async () => (await kernel.session()).backend.models.find((m) => m.capabilities.includes('text-to-speech'))
    await expect.poll(available).toBeDefined()
    model = (await available())!.id
    const { id, ...base } = emptyCut('cut-1')
    const params = { ...base, captions: [{ id: 'fog', start: 12, frames: 18, text: '起雾了' }], created: 1 }
    const saved = await kernel.execute({
      command: 'film.save',
      args: {
        put: [{ id: filmId('cut', 'episode-1', id), params }],
        remove: [],
      },
    })
    if (!saved.ok) throw new Error(saved.message)
    const timeline = async () => {
      const { document } = await kernel.session()
      const episode = readFilm(document.nodes).film.episodes[0]!
      return playedCut(followCut(document, episode, activeCut(episode), NOTHING_OFFERED))
    }
    const before = await timeline()
    const { turn } = (await kernel.dispatch('agentPrompt', ['为这句对白制作英文配音，保留双语字幕'], page)) as { turn: string }
    const receipts = async () => (await kernel.agentState()).receipts
    await expect.poll(async () => (await receipts())[0]).toMatchObject({ turn, outcome: 'waiting' })
    const approve = async (summary: string, effect: string) => {
      const [plan] = (await kernel.session()).questions
      expect(plan, (await receipts())[0]?.reply).toMatchObject({ summary, lines: [{ effect }] })
      await kernel.dispatch('answerQuestion', [plan!.id, replying(plan!.lines, true)], page)
    }
    await approve('准备台词', 'edit')
    await expect.poll(receipts).toHaveLength(2)
    expect((await kernel.session()).runs).toEqual([])
    expect(await timeline()).toEqual(before)
    await approve('为阿遥制作英文配音', 'run')
    await expect.poll(receipts).toHaveLength(3)
    expect((await receipts())[0]).toMatchObject({ outcome: 'waiting', counts: { generated: 1 } })
    expect(await timeline()).toEqual(before)
    await approve('对齐配音和字幕', 'edit')
    await expect.poll(receipts).toHaveLength(4)
    const [completed] = await receipts()
    expect(completed).toMatchObject({ outcome: 'done', wrote: true, reply: '配音完成' })
    const after = await timeline()
    expect(after.sounds).toMatchObject([{ start: 12, track: 'dialogue', source: { kind: 'audio' } }])
    expect(after.captions[0]!.text).toContain('Foggy')
    expect(after.captions[0]!.text).toContain('起雾了')
    expect(await kernel.undoTurn(completed!.turn)).toMatchObject({ ok: true })
    expect(await timeline()).toEqual(before)
  } finally {
    vi.unstubAllEnvs()
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
