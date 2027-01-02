import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { briefOf, CreationTask } from './creationTask'
import { assessFilm, filmPlan, reviewStamp } from './filmAcceptance'
import { filmTools } from './fixtures/filmTools'
import { emptyEpisode, filmEdit, filmId, readFilm, type Episode } from './shared/film'
import { followCut } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import { KernelError } from './shared/rpc'
import { emptyCut, playedCut, type StoredCut } from './shared/timeline'
import { registerGeneral } from './tools/general'

async function setup() {
  const { session } = await filmTools()
  const asset = await session.project.putAsset(Buffer.from('89504e47', 'hex'))
  const clip = {
    id: 'placed',
    frames: 48,
    speed: 1,
    fit: 'contain' as const,
    transition: 'cut' as const,
    transitionFrames: 0,
    volume: 1,
    source: { kind: 'image' as const, name: '灯塔', asset },
  }
  const cut: StoredCut = {
    ...emptyCut('selected'),
    clips: [clip, { ...clip, id: 'removed', excluded: true }],
    captions: [
      { id: 'word', start: 0, frames: 12, text: '靠岸。' },
      { id: 'empty', start: 12, frames: 8, text: ' ' },
      { id: 'hidden', start: ['removed', 0], frames: 6, text: '下船。' },
    ],
  }
  const goal = { episode: 'harbour', cut: cut.id }
  const episode = emptyEpisode(goal.episode, '海港')
  const save = (selected: StoredCut, first?: Episode) => {
    const { nodes } = session.bus.document
    const { film } = readFilm(nodes)
    const other: Episode = { ...episode, story: { ...episode.story, script: '回家' }, cuts: [...episode.cuts, selected] }
    const args = filmEdit(film, { ...film, episodes: [first ?? film.episodes[0]!, other] }, nodes, 1)
    const result = session.execute({ command: 'film.save', args }, undefined)
    if (!result.ok) throw new Error(result.message)
  }
  save(cut)
  return { session, goal, cut, asset, save }
}

it.each([
  ['做一个 8 镜短片，每镜 3 秒，导出 MP4。', 24],
  ['Make an 8 shot film at 3 seconds per shot.', 24],
  ['做一个短片，每个镜头 2.5 秒，8 个镜头。', 20],
  ['做一个 8 镜短片，每镜 3 秒，总时长 30 秒。', 30],
  ['做一个 8 镜短片，每镜 3 秒，导出完整的 30 秒 MP4。', 30],
  ['做一个 8 镜短片，每镜 3 秒，要导出完整的36秒、1280x720、24fps、无声MP4。', 36],
  ['做一个 8 镜 24 秒短片，保留完整的 3 秒片头。', 24],
  ['做一个 8 镜短片，每镜 3 秒，另导出完整的 4 秒片段。', 24],
  ['做一个短片，控制在 30 秒。', 30],
  ['做一个 30 秒时尚广告短片，导出 MP4。', 30],
  ['只检查 30 秒短片能否导出 MP4。', 30],
  ['复查 20 秒影片的结尾。', 20],
  ['做一个短片，每镜 3 秒。', undefined],
])('checks the length of the entire film for %s', async (text, seconds) => {
  const { session } = await filmTools()
  expect(briefOf(text, undefined, () => ({ cuts: {} }), session)?.goal.seconds).toBe(seconds)
})

it.each([
  [
    '请只把第二句字幕「我是替大海送信的邮差。」的横坐标从23%改成28%，其他一律不改，包括第六句和转场。改后本地只复查第二句所在的 5 秒到 8 秒，不要重新检查全片；之前别处没改的风险仍要保留。都在现有的「窗边余晖版」做，不另存版本。要导出完整的36秒、1280x720、24fps、无声MP4，烧录中文字幕。即使有风险也照原样导出并列出哪里有问题。不要发图给模型、生成、下载或付费。',
    36,
  ],
  ['只复查 5 秒到 8 秒。', 36],
  ['继续，只复查第二句所在的 5–8 秒。', 36],
  ['继续，复查 5 秒至 8 秒，再导出完整 MP4。', 36],
  ['继续，在第 5 秒加字幕。', 36],
  ['继续，在 5 秒加字幕。', 36],
  ['继续，在 5 秒时切换到下个镜头。', 36],
  ['继续，在 5 秒处插入旁白。', 36],
  ['继续，看看 8 秒处的转场。', 36],
  ['继续，每镜改为 4 秒，复查 5–8 秒。', 48],
  ['继续，复查 5–8 秒，每镜改为 4 秒，总时长改成 40 秒。', 40],
  ['总时长从 36 秒改为 42 秒。', 42],
  ['继续，总时长设置在 42 秒，导出 MP4。', 42],
  ['总时长设定在 30 秒', 30],
  ['Continue, keep the film at 42 seconds and export MP4.', 42],
  ['Continue, insert a closing shot and keep the film at 42 seconds.', 42],
  ['Continue, review the title then set the duration at 24 seconds.', 24],
  ['Continue, insert a closing shot at 5 seconds.', 36],
  ['Continue, review the transition at 5 seconds and export MP4.', 36],
])('updates the film length only for a duration request: %s', async (text, seconds) => {
  const { session } = await filmTools()
  const page = () => ({ cuts: {} })
  const start = briefOf('做一个 12 镜 36 秒短片。', undefined, page, session)
  expect(briefOf(text, start, page, session)?.goal.seconds).toBe(seconds)
})

it('applies a caption change to the original film without mistaking one shot for a new total', async () => {
  const { session } = await filmTools()
  const start = briefOf('做 8 镜 24 秒短片，中文字幕。', undefined, () => ({ cuts: {} }), session)!
  const another = () => ({ episode: 'another', cuts: {} })
  const checked = briefOf('只检查是否去掉字幕', start, another, session)!
  expect(checked.goal.chineseCaptions).toBe(true)
  const updated = briefOf('去掉字幕，第 2 镜改为 4 秒', checked, another, session)!
  expect(updated.goal).toEqual({ episode: start.goal.episode, cut: start.goal.cut, shots: 8, seconds: 24, captions: false })
})

it.each([
  { episode: 'harbour', text: '请把《蓝信》的「灯下回信版」另存为「潮声寄远版」，只改副本，导出新副本完整的无声 MP4。' },
  {
    episode: 'episode-1',
    first: { ...emptyEpisode('episode-1', '渡口'), cuts: [emptyCut('cut-1', '灯下回信版')] },
    text: '请把《海港》的「灯下回信版」另存为「潮声寄远版」，只改副本，导出完整 MP4。',
  },
  { episode: 'harbour', text: '把「灯下回信版」另存为「潮声寄远版」，并导出『潮声寄远版.mp4』。' },
])('starts a save-as commission on the named source rather than the open cut: $text', async ({ episode, first, text }) => {
  const { session, cut, save } = await setup()
  save({ ...cut, name: '灯下回信版' }, first)
  const brief = briefOf(text, undefined, () => ({ episode, cuts: {} }), session)!
  const task = new CreationTask('commission', brief, false)
  const film = await task.assess(session, () => undefined)
  expect(film).toMatchObject({ shots: 1, ready: 1, delivered: false, next: expect.stringContaining('另存') })
})

it.each([
  '继续修改已有的「潮声寄远版」，只把第 7 镜到第 8 镜的硬切改为 12 帧叠化，别另存，不动其他剪辑，保持总时长 36 秒，导出「潮声寄远版」完整无声 MP4，烧录中文字幕。',
  '不要导出原版，只改副本，导出「潮声寄远版」完整 MP4。',
  '不要导出原版而是导出「潮声寄远版」完整 MP4。',
  '不要重新导出「灯下回信版」，只导出「潮声寄远版」完整 MP4。',
  '重新导出原版「潮声寄远版」完整 MP4。',
  '修改已有的「潮声寄远版」，不要另存，导出「样片.mp4」。',
])('targets the named existing cut in the commissioned episode, not the page: %s', async (text) => {
  const { session, goal, cut, save } = await setup()
  const name = '潮声寄远版'
  save({ ...cut, name }, { ...emptyEpisode('episode-1', '渡口'), cuts: [emptyCut('cut-1', name)] })
  const previous = { title: '《海港》', goal: { episode: goal.episode, cut: 'cut-1', seconds: 36 } }
  const next = briefOf(text, previous, () => ({ episode: 'episode-1', cuts: {} }), session)!
  expect(next.goal).toMatchObject({ ...goal, seconds: 36, format: 'mp4' })
  expect(next.goal.awaitingCopy).toBeUndefined()
  expect((await assessFilm(session, next.goal)).reason).toContain('需要 36 秒')
})

it.each([
  ['导出「潮声寄远版」完整 MP4。', '潮声寄远版'],
  ['导出《海港》的「未保存版」完整 MP4。', '未保存版'],
  ['导出《渡口》的「潮声寄远版」完整 MP4。', '其他版本'],
])('refuses to substitute the open cut when a named cut is ambiguous or absent: %s', async (text, firstName) => {
  const { session, cut, save } = await setup()
  save({ ...cut, name: '潮声寄远版' }, { ...emptyEpisode('episode-1', '渡口'), cuts: [emptyCut('cut-1', firstName)] })
  const brief = briefOf(text, undefined, () => ({ episode: 'harbour', cuts: { harbour: cut.id } }), session)!
  expect(await assessFilm(session, brief.goal)).toMatchObject({ delivered: false, reason: expect.stringContaining('唯一') })
  const corrected = briefOf('导出《海港》的「潮声寄远版」完整 MP4。', brief, () => ({ cuts: {} }), session)!
  expect(await assessFilm(session, corrected.goal)).toMatchObject({ shots: 1, ready: 1, next: expect.stringContaining('导出') })
})

it.each(['继续导出《海港》完整 MP4。', '不要导出「潮声寄远版」，导出「样片.mp4」。', '只检查能否导出「潮声寄远版」MP4。'])(
  'keeps the previous cut for a film title, filename, exclusion or inspection: %s',
  async (text) => {
    const { session, goal, cut, save } = await setup()
    save({ ...cut, name: '潮声寄远版' })
    const previous = { title: '《海港》', goal: { episode: goal.episode, cut: 'cut-1', format: 'mp4' as const } }
    const brief = briefOf(text, previous, () => ({ episode: goal.episode, cuts: { harbour: cut.id } }), session)!
    expect(brief.goal).toEqual(previous.goal)
  },
)

it('can save a replacement copy from the original after an intervening version was not found', async () => {
  const { session, goal } = await setup()
  const page = () => ({ episode: goal.episode, cuts: { [goal.episode]: goal.cut } })
  const pending = briefOf('另存为「初版」并导出 MP4。', undefined, page, session)!
  const missing = briefOf('导出「未保存版」完整 MP4。', pending, page, session)!
  expect((await assessFilm(session, missing.goal)).reason).toContain('唯一')
  const next = briefOf('继续把当前剪辑另存为「定稿」，只改副本，导出完整 MP4。', missing, page, session)!
  expect(await assessFilm(session, next.goal)).toMatchObject({ ready: 1, delivered: false, next: expect.stringContaining('另存') })
})

it('does not carry a pending copy or its original across episodes with identical version names and IDs', async () => {
  const { session, goal, cut, save } = await setup()
  const name = '潮声寄远版'
  save({ ...cut, name }, { ...emptyEpisode('episode-1', '渡口'), cuts: [emptyCut('cut-1'), emptyCut(cut.id, name)] })
  const previous = {
    title: '《海港》',
    goal: { episode: goal.episode, cut: 'cut-1', original: { cut: 'cut-1' }, awaitingCopy: { name, cut: cut.id } },
  }
  const next = briefOf('继续导出《渡口》的「潮声寄远版」完整 MP4。', previous, () => ({ cuts: {} }), session)!
  expect(next.goal).toEqual({ episode: 'episode-1', cut: cut.id, format: 'mp4' })
})

it.each(['将成片另存为 MP4。', '将成片另存为「样片.mp4」。'])('asks for an export, not a new cut, for %s', async (text) => {
  const { session, goal } = await setup()
  const brief = briefOf(text, undefined, () => ({ episode: goal.episode, cuts: { [goal.episode]: goal.cut } }), session)!
  expect((await assessFilm(session, brief.goal)).next).toContain('导出')
})

it('reports the current empty timeline despite a stale background check and unavailable generation', async () => {
  const { session, call, registry } = await filmTools()
  const { rev } = session.bus
  const task = new CreationTask('film', { title: '《白帆》', goal: { format: 'mp4' }, compute: 'local', downloadLimit: 0 }, true)
  session.activity!.listen((entry) => entry && task.observe(session, entry))
  registerGeneral(registry, async () => {
    throw new KernelError('conflict', '剪辑已更改，请重新检查')
  })
  const stale = { documentId: 'old', episodeId: 'old', cut: emptyCut('old'), format: 'mp4', captions: 'none' }
  expect((await call('read_app', { reads: [{ id: 'checkFilm' }] })).isError).toBe(true)
  await call('read_app', { reads: [{ id: 'checkFilm', args: [stale] }] })
  await call('read_film')
  expect(session.activity!.newest(5)).toContainEqual(
    expect.objectContaining({ kind: 'run', outcome: 'failed', reason: '剪辑已更改，请重新检查' }),
  )
  task.computeReport = { ready: false, reason: '没有可用的视频模型', next: '准备视频模型' }
  const film = await task.assess(session, () => undefined, true)
  expect(task.snapshot(film, undefined, false)).toMatchObject({
    state: 'blocked',
    checksOnly: true,
    reason: '时间线没有画面',
    next: '添加分镜或放入已有画面',
    ready: 0,
    reads: 3,
  })
  expect(session.bus.rev).toBe(rev)
  expect(session.films.job).toBeNull()
  expect(session.runs.states()).toEqual([])
})

it('rechecks a reopened film instead of carrying over the previous cut’s blocker', async () => {
  const { session, goal, cut, save } = await setup()
  const task = new CreationTask('check', { title: '海港', goal: { ...goal, seconds: 3 } }, true)
  const creation = task.snapshot(await task.assess(session, () => undefined), undefined, false)
  expect(creation.reason).toContain('需要 3 秒')
  session.activity!.add({
    id: 'end',
    at: 1,
    actor: 'agent:builtin',
    account: 'owner',
    turn: task.turn,
    kind: 'end',
    title: '检查已结束',
    outcome: 'done',
    brief: task.brief,
    creation,
  })
  save(emptyCut(cut.id))
  const restored = CreationTask.restore(session, 'owner')!
  expect(restored.snapshot(await restored.assess(session, () => undefined), undefined, false)).toMatchObject({
    state: 'blocked',
    reason: '时间线没有画面',
    next: '添加分镜或放入已有画面',
  })
})

it('checks the requested episode and cut, counting only picture and captions that will play', async () => {
  const { session, goal } = await setup()
  const progress = await assessFilm(session, { ...goal, chineseCaptions: true })
  expect(progress).toMatchObject({ shots: 1, ready: 1, seconds: 2, captions: 1, script: true, delivered: false })
  expect(progress.reason).toBeUndefined()
  expect(progress.next).toContain('导出')
  expect(await assessFilm(session, {})).toMatchObject({ shots: 0, ready: 0, script: false, delivered: false })
  expect(await assessFilm(session, { ...goal, cut: 'lost' })).toMatchObject({ delivered: false, reason: expect.stringContaining('剪辑') })
  expect(await assessFilm(session, { episode: 'lost' })).toMatchObject({ delivered: false, reason: expect.stringContaining('剧集') })
})

async function archived() {
  const { session, goal, cut, asset } = await setup()
  const file = join(session.project.dir, 'archive.webm')
  await writeFile(file, Buffer.from('1a45dfa3', 'hex'))
  const still = { kind: 'image', asset, name: '灯塔' }
  const params = {
    created: 1,
    cutId: cut.id,
    name: cut.name,
    video: { kind: 'video', asset: await session.project.putFile(file), name: cut.name, width: 1920, height: 1080, duration: 2 },
    stills: [still, still, still],
    frames: 48,
    fps: 24,
    audio: false,
    black: [],
  }
  const id = 'archive'
  const args = { put: [{ id: filmId('export', goal.episode, id), params }], remove: [] }
  expect(session.bus.execute({ command: 'film.save', args, actor: 'system' })).toMatchObject({ ok: true })
  session.activity!.add({
    id,
    at: 1,
    kind: 'run',
    actor: 'agent:builtin',
    title: '已导出',
    outcome: 'done',
    filmProof: 'cc:1615dc22d26f3aa22658bf903c6f2859ba5484be04f0a763c04d815c5acb8c05',
  })
  return { session, goal, cut }
}

it('accepts a saved proof from before picture layers for an unchanged basic film', async () => {
  const { session, goal } = await archived()
  expect(await assessFilm(session, { ...goal, captions: true })).toMatchObject({ delivered: true, shots: 1, captions: 1 })
})

it('accepts one cut transition without clearing another point or a technical warning', async () => {
  const { session, goal, cut } = await archived()
  const episode = readFilm(session.bus.document.nodes).film.episodes.find((e) => e.id === goal.episode)!
  const stamp = reviewStamp(episode.id, playedCut(followCut(session.bus.document, episode, cut, NOTHING_OFFERED)))
  const task = new CreationTask('review', { title: '海港', goal }, false)
  const program = { episodeId: episode.id, cutId: cut.id, whole: true, stamp }
  const points = [
    { frame: 5, reason: '冷暖变化', transition: 'colour' as const },
    { frame: 5, reason: '亮度变化', transition: 'light' as const },
    { frame: 15, reason: '素材缺失' },
  ]
  task.reviewed(session, { program: { ...program, points }, scope: 'whole', issue: '冷暖变化' })
  const accepted = new Set<string>()
  const read = () => task.assess(session, () => undefined, true, accepted)
  const [colour, light, missing] = (await read()).delivery!.reviewPoints!
  expect(missing?.intentKey).toBeUndefined()
  accepted.add(colour!.intentKey!)
  const next = await read()
  expect(next.delivery?.reviewPoints).toContainEqual(light)
  expect(next.reason).toContain('亮度变化')
  accepted.add(light!.intentKey!)
  expect(await read()).toMatchObject({ delivered: false, reason: expect.stringContaining('素材缺失') })
})

it('uses fresh cut measurements for old markers but keeps an unmeasured range pending', async () => {
  const { session, goal, cut } = await archived()
  const episode = readFilm(session.bus.document.nodes).film.episodes.find((e) => e.id === goal.episode)!
  const stamp = reviewStamp(episode.id, playedCut(followCut(session.bus.document, episode, cut, NOTHING_OFFERED)))
  const task = new CreationTask('review', { title: '海港', goal }, false)
  const program = { episodeId: episode.id, cutId: cut.id, stamp, whole: false }
  const point = { frame: 4, reason: '色彩变化' }
  task.reviewed(session, { scope: 'old', program: { ...program, points: [point] }, issue: point.reason })
  task.reviewed(session, { scope: 'other', program, issue: '未完成声音实测' })
  const read = (keys?: string[]) => task.assess(session, () => undefined, true, new Set(keys))
  expect((await read()).delivery?.reviewPoints).toEqual([point])
  task.reviewed(session, { scope: 'cut', program: { ...program, points: [{ ...point, transition: 'colour' }] }, issue: point.reason })
  const key = (await read()).delivery?.reviewPoints?.[0]?.intentKey
  expect(key).toBeTruthy()
  expect(await read([key!])).toMatchObject({ delivered: false, reason: '未完成声音实测' })
})

it('keeps the second range pending when a continuation clears only the first', async () => {
  const { session, goal, cut } = await archived()
  const episode = readFilm(session.bus.document.nodes).film.episodes.find((e) => e.id === goal.episode)!
  const stamp = reviewStamp(episode.id, playedCut(followCut(session.bus.document, episode, cut, NOTHING_OFFERED)))
  const program = { episodeId: episode.id, cutId: cut.id, whole: false, stamp }
  const task = new CreationTask('review', { title: '海港', goal }, false)
  task.reviewed(session, { program, scope: '0–10', issue: '未实测' })
  task.reviewed(session, { program, scope: '20–30', issue: '字幕超出安全区' })
  const next = briefOf('继续上次的创作。', task.brief, () => ({ cuts: {} }), session)!
  const resumed = new CreationTask('continued', next, false)
  resumed.reviewed(session, { program, scope: '0–10' })
  expect(await resumed.assess(session, () => undefined)).toMatchObject({ delivered: false, reason: '字幕超出安全区' })
  resumed.reviewed(session, { program, scope: '20–30' })
  expect((await resumed.assess(session, () => undefined)).delivered).toBe(true)
})

it('counts a repeated subtitle on either side of a voice as a separate cue', async () => {
  const { session, goal, cut, save } = await setup()
  const path = join(session.project.dir, 'voice.wav')
  await writeFile(path, Buffer.from('RIFF0000WAVE'))
  const source = { asset: await session.project.putFile(path), kind: 'audio' as const, name: '船长', duration: 2 }
  save({
    ...cut,
    sounds: [{ id: 's', track: 'dialogue', source, start: 0, inFrame: 0, frames: 48, volume: 1, fadeIn: 0, fadeOut: 0 }],
    captions: [
      { id: 'a', text: '靠岸。', start: 0, frames: 12 },
      { id: 'b', text: '靠岸。', start: ['s', 12], frames: 12, soundId: 's' },
      { id: 'c', text: '靠岸。', start: 24, frames: 12 },
    ],
  })
  expect((await assessFilm(session, goal)).captions).toBe(3)
})

it('stops counting deleted media and does not count a split as an extra storyboard shot', async () => {
  const { session, goal, cut, asset, save } = await setup()
  const first = { ...cut.clips[0]!, shotId: 'one' }
  save({ ...cut, clips: [first, { ...first, id: 'rest' }], captions: [] })
  expect(await assessFilm(session, goal)).toMatchObject({ shots: 1, ready: 1, seconds: 4 })
  await rm(session.project.assetPath(asset)!)
  expect(await assessFilm(session, goal)).toMatchObject({ ready: 0, delivered: false, reason: expect.stringContaining('媒体') })
})

it('requires Han text when requested, not just the presence of a timed cue', async () => {
  const { session, goal, cut, save } = await setup()
  save({ ...cut, captions: [{ id: 'one', text: 'Home', start: 0, frames: 12 }] })
  expect(await assessFilm(session, { ...goal, chineseCaptions: true })).toMatchObject({
    delivered: false,
    reason: expect.stringContaining('中文'),
  })
})

it.each([
  { volume: 0, key: 1, gain: 1, heard: true },
  { volume: 1, key: 0, gain: 1, heard: false },
  { volume: 1, key: 1, gain: 0, heard: false },
])('checks music at the encoded gain (fader $volume, key $key, master $gain)', ({ volume, key, gain, heard }) => {
  const source = { asset: `${'a'.repeat(64)}.wav`, kind: 'audio' as const, name: 'score' }
  const score = { id: 'score', track: 'music' as const, source, start: 0, frames: 12, volume, fadeIn: 0, fadeOut: 0 }
  const master = { gain, denoise: false, enhance: false }
  const cut = playedCut({ ...emptyCut('cut'), sounds: [{ ...score, master, keyframes: [{ frame: 0, volume: key }] }] })
  expect(filmPlan({ music: heard }, cut, 12).gap).toBeUndefined()
  expect(filmPlan({ music: !heard }, cut, 12).gap?.reason).toContain('配乐')
})

it('distinguishes an audible music track from dialogue and a muted music track', async () => {
  const { session, goal, cut, save } = await setup()
  const file = join(session.project.dir, 'sound.wav')
  await writeFile(file, Buffer.from('RIFF0000WAVE'))
  const asset = await session.project.putFile(file)
  const source = { asset, kind: 'audio' as const, name: '声音' }
  const sound = { source, start: 0, inFrame: 0, frames: 12, volume: 1, fadeIn: 0, fadeOut: 0 }
  const sounds = [
    { ...sound, id: 'voice', track: 'dialogue' as const },
    { ...sound, id: 'score', track: 'music' as const },
  ]
  save({ ...cut, sounds })
  expect((await assessFilm(session, { ...goal, music: false })).reason).toContain('配乐')
  save({ ...cut, sounds, muted: ['music'] })
  expect((await assessFilm(session, { ...goal, music: false })).reason).toBeUndefined()
  expect((await assessFilm(session, { ...goal, music: true })).reason).toContain('配乐')
})

it.each([
  [{ orientation: 'portrait' as const }, '竖屏'],
  [{ shots: 3 }, '3'],
  [{ seconds: 4 }, '4'],
  [{ captions: true }, '字幕'],
])('names what is missing from the requested cut for %j before export', async (condition, why) => {
  const { session, goal, cut, save } = await setup()
  save({ ...cut, captions: cut.captions.slice(1) })
  const result = await assessFilm(session, { ...goal, ...condition })
  expect(result).toMatchObject({ delivered: false, reason: expect.stringContaining(why) })
  expect(result.next).toBeTruthy()
})
