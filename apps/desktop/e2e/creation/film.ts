import { execFileSync } from 'node:child_process'
import { copyFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { Session } from '@picreation/kernel/shared/api'
import { activeCut, readFilm } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import { followCut } from '@picreation/kernel/shared/followCut'
import { playedCut } from '@picreation/kernel/shared/timeline'
import { expect, type Locator } from '@playwright/test'
import type { Trial } from './trial'

/** Read the project, not the agent's account of its edits. Captions can be relative to clips, not to frame zero. */
async function snapshot(t: Trial) {
  const { document, backend, project, filmJob, rev } = await t.rpc<Session>('session')
  const { film, unreadable } = readFilm(document.nodes)
  expect(unreadable).toEqual([])
  expect(film.episodes).toHaveLength(1)
  const episode = film.episodes[0]!
  expect(episode.cuts).toHaveLength(1)
  const cut = playedCut(followCut(document, episode, activeCut(episode), backend))
  return { dir: project.dir, materials: film.materials, episode, cut, filmJob, rev }
}

async function shown(t: Trial, label: string, field: Locator) {
  await expect(field).toBeInViewport({ ratio: 1 })
  t.check(`${label}: target in sight`, await t.visible(field))
  await t.capture(label)
}

export async function filmEdits(t: Trial) {
  const { page } = t
  const title = '雨停之前'
  const beats = ['末班车', '红伞', '车票', '纸船', '水洼', '倒影', '路灯', '天光']
  const text = [
    '末班车开走了，阿禾独自站在站台上。',
    '她抖落红伞边缘的一圈水珠。',
    '她从大衣口袋里摸出一张旧车票。',
    '她沿着褪色的日期折出一艘纸船。',
    '小船在站台边的水洼里打了个转。',
    '水面慢慢托起阿禾的倒影。',
    '街角的路灯熄了。',
    '天光漫过屋顶，她收起伞。',
  ].join('\n')
  await expect(page.locator('.canvas')).toBeVisible()
  const draft = { name: 'picreation-scene-draft' }
  const calls = await t.turn(
    'script',
    `在当前剧集写一场无对白的戏，场景名叫「${title}」。阿禾错过了车，用旧票折船等雨停。正文只写八行，一行一句动作，依次用到这八个原词：${beats.join('、')}。先只写剧本，不做分镜。`,
    [
      ['read_skill', {}],
      ['read_skill', draft],
      ['write_script', { operations: [{ op: 'put', title, text }] }],
    ],
  )
  if (!t.live) {
    const skills = calls.filter((c) => c.tool === 'read_skill' && c.effect === 'read' && c.outcome === 'done').map((c) => c.args)
    t.evidence['skills'] = skills
    t.check(
      'Replay listed skills and read the scene draft',
      skills.some((args) => isDeepStrictEqual(args, {})) && skills.some((args) => isDeepStrictEqual(args, draft)),
    )
  }
  const {
    episode: { story },
    rev,
  } = await snapshot(t)
  const lines = story.script
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  t.evidence['scene'] = { title: story.title, script: story.script }
  t.check(
    'Script follows the eight beats',
    lines.length === 8 && new Set(lines).size === 8 && beats.every((word, i) => lines[i]!.includes(word)),
  )
  t.check(
    'The scene is saved without premature shots',
    story.title === title && /阿禾/.test(story.script) && /折/.test(story.script) && !story.shots.length,
  )
  const script = page.getByRole('main', { name: '剧本' })
  const body = script.getByRole('textbox', { name: '剧本', exact: true })
  await expect(script.getByLabel('场景名称')).toHaveValue(title)
  await expect(body).toHaveValue(story.script)
  await expect(body).toBeEditable()
  await shown(t, 'script', body)

  await t.turn('board', '把刚写的剧本按原顺序拆成八个分镜。每行原句直接放进对应镜头的「画面」，标点也保留。别改剧本，先不出图。', [
    ['edit_shots', { operations: [{ op: 'replace', script: true, rev }] }],
  ])
  const board = (await snapshot(t)).episode.story
  t.check(
    'Eight shots in script order',
    board.shots.length === 8 &&
      isDeepStrictEqual(
        board.shots.map((shot) => shot.action),
        lines,
      ),
  )
  t.check('The script is unchanged', board.script === story.script && board.title === story.title)
  const rows = page.getByRole('main', { name: '分镜' }).getByLabel('分镜列表').getByRole('article')
  const descriptions = rows.locator('.shot-description')
  await expect(rows).toHaveCount(8)
  await expect(descriptions).toHaveText(lines)
  await shown(t, 'board', page.locator('.board-page .story-shot.selected .wall-select'))

  const manual = '阿禾把票折成纸船，红色日期露在船头。'
  await rows.nth(3).getByRole('button', { name: '镜头 4', exact: true }).press('Enter')
  const field = page.getByRole('main', { name: '分镜' }).getByRole('textbox', { name: '画面', exact: true })
  await expect(field).toBeEditable()
  await field.fill(manual)
  await expect.poll(async () => (await snapshot(t)).episode.story.shots[3]?.action).toBe(manual)
  const before = (await snapshot(t)).episode
  await t.capture('manual')
  await page.getByRole('button', { name: '总览', exact: true }).click()
  await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '画布', exact: true }).click()
  await expect(page.locator('.canvas')).toBeVisible()
  const action = '路灯忽明忽暗，最后一滴雨从灯罩落下。'
  await t.turn('shot-7', `第 4 镜我刚改过，保留我的修改。只把第 7 镜的「画面」改成「${action}」其余内容一律不动。`, [
    ['read_film', { parts: ['script', 'shots'], full: true }],
    ['edit_shots', { operations: [{ op: 'change', shot: 7, action }] }],
  ])
  const edited = await snapshot(t)
  const shots = before.story.shots.map((shot, i) => (i === 6 ? { ...shot, action } : shot))
  t.check(
    'Only shot seven changed',
    before.story.shots[6]?.action !== action && isDeepStrictEqual(edited.episode, { ...before, story: { ...before.story, shots } }),
  )
  await expect(rows.nth(6)).toHaveClass(/\bselected\b/)
  await expect(descriptions.nth(3)).toHaveText(manual)
  await expect(descriptions.nth(6)).toHaveText(action)
  const seventh = rows.nth(6).getByRole('button', { name: '镜头 7', exact: true })
  await shown(t, 'shot-7', seventh)
  await seventh.press('Enter')
  await expect(field).toBeEditable()
  await expect(field).toHaveValue(action)
  await page.getByRole('button', { name: '总览', exact: true }).click()

  const caption = '下一班车，天亮才来。'
  await t.turn('caption', `在剪辑时间线加一条字幕「${caption}」，从第 1 秒开始，显示 2 秒。保留镜头和原来的时长，不用导出。`, [
    ['read_film', { parts: ['shots', 'cut'] }],
    ['edit_captions_and_sound', { operations: [{ op: 'caption', start: 24, frames: 48, text: caption }] }],
  ])
  const saved = await snapshot(t)
  const { captions, clips, fps, muted } = saved.cut
  const [cue] = captions
  t.evidence['edit'] = { shots: saved.episode.story.shots.map((shot) => shot.action), fps, captions }
  t.check(
    'One visible caption at 1–3s',
    captions.length === 1 && cue?.text === caption && cue.start === fps && cue.frames === 2 * fps && !muted.includes('captions'),
  )
  t.check(
    'Caption leaves shots and timing intact',
    isDeepStrictEqual(saved.episode.story, edited.episode.story) && isDeepStrictEqual(clips, edited.cut.clips),
  )
  const editor = page.getByRole('main', { name: '剪辑' })
  const words = editor.getByRole('textbox', { name: '字幕文字', exact: true })
  await expect(editor.locator('.film-caption.selected')).toContainText(caption)
  await expect(words).toHaveValue(caption)
  const preview = editor.locator('.film-monitor-captions p')
  await expect(preview).toHaveText(caption)
  const controls = editor.locator('.film-fill button')
  await expect(controls).toHaveCount(2)
  const subtitle = (await preview.boundingBox())!
  const covered = await controls.evaluateAll(
    (buttons, r) =>
      buttons.some((button) => {
        const box = button.getBoundingClientRect()
        return box.top < r.y + r.height && box.bottom > r.y && box.left < r.x + r.width && box.right > r.x
      }),
    subtitle,
  )
  t.check('The preview subtitle is clear of the missing-shot actions', !covered)
  await expect(words).toBeEditable()
  await shown(t, 'caption', words)
  await expect.poll(async () => (await t.rpc<Session>('session')).saved.state).toBe('saved')
  await t.reopen()
  const reopened = await snapshot(t)
  t.check(
    'Reopening preserves the scene, manual edit and caption',
    reopened.dir === saved.dir && isDeepStrictEqual(reopened.episode, saved.episode),
  )
}

/** Compare every decoded frame with the imported still for that second, allowing for encoding and colour conversion. */
function matchesStills(movie: string, sources: string[]): boolean {
  const pixels = (path: string) =>
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-xerror',
      '-i',
      path,
      '-vf',
      'scale=16:9:flags=area',
      '-pix_fmt',
      'gray',
      '-f',
      'rawvideo',
      'pipe:1',
    ])
  const frames = pixels(movie)
  const size = 16 * 9
  if (frames.length !== 48 * size) return false
  return sources.every((source, i) => {
    const still = pixels(source)
    for (let frame = i * 24; frame < (i + 1) * 24; frame++) {
      const error = still.reduce((sum, value, j) => sum + Math.abs(value - frames[frame * size + j]!), 0)
      if (error > 16 * size) return false
    }
    return still.length === size
  })
}

export async function filmExport(t: Trial) {
  const { page } = t
  const names = ['雨巷', '雪狐']
  const sources = names.map((_, i) => fileURLToPath(new URL(`../../src/renderer/canvas/start/shot-${i + 1}.webp`, import.meta.url)))
  await page.getByRole('button', { name: '设定与素材', exact: true }).click()
  const library = page.getByRole('complementary', { name: '素材与设定' })
  const upload = library.getByLabel('导入媒体', { exact: true })
  for (const [i, name] of names.entries()) {
    const buffer = await readFile(sources[i]!)
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/assets') && response.request().method() === 'POST'),
      upload.setInputFiles({ name: `${name}.webp`, mimeType: 'image/webp', buffer }),
    ])
    expect(response.ok(), `Import ${name}: HTTP ${response.status()}`).toBe(true)
    await expect(upload).toBeEnabled()
    await expect(library.getByRole('img', { name })).toBeVisible()
  }
  const { materials } = await snapshot(t)
  expect(materials.map(({ source }) => source.name)).toEqual(names)
  await library.getByRole('button', { name: '关闭素材与设定' }).click()
  await t.turn(
    'export',
    '用刚导入的两张图剪一支 2 秒的横屏无声短片《一夜入冬》：先「雨巷」再「雪狐」，各一秒，直接切换。不要字幕，不生成新素材。请按 640×360、24 fps 导出 MP4，确认成片后交给我。',
    [
      ['read_film', { parts: ['materials', 'cut'] }],
      [
        'edit_cut',
        {
          operations: [
            { op: 'settings', width: 640, height: 360, fps: 24 },
            { op: 'place', source: 'm1', frames: 24 },
            { op: 'place', source: 'm2', frames: 24 },
          ],
        },
      ],
      ['export_film', { format: 'mp4', captions: 'none' }],
      ['wait_for_run', { runs: ['j1'] }],
    ],
  )
  // A provider can end its reply while the local encoder is still working.
  await expect.poll(async () => filmUnderWay((await t.rpc<Session>('session')).filmJob), { timeout: 30_000 }).toBe(false)
  const { cut, dir, episode, filmJob } = await snapshot(t)
  const record = episode.exports.find((item) => item.id === filmJob?.id && item.cutId === cut.id)
  if (!record || filmJob?.state !== 'done') throw new Error('The active cut has no completed export')
  await expect(page.getByRole('button', { name: '创作进度', exact: true })).toContainText('已交付')
  const movie = t.output('film.mp4')
  await copyFile(join(dir, 'assets', record.video.asset), movie)
  t.check(
    'The cut uses the imported stills in order',
    cut.fps === 24 &&
      cut.clips.length === 2 &&
      cut.clips.every((clip, i) => clip.source?.asset === materials[i]!.source.asset && clip.frames === 24),
  )
  const data = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-show_entries',
      'stream=codec_type,width,height,nb_read_frames:format=format_name,duration',
      '-of',
      'json',
      movie,
    ],
    { encoding: 'utf8' },
  )
  const { streams, format } = JSON.parse(data) as {
    streams: { codec_type: string; width: number; height: number; nb_read_frames: string }[]
    format: { format_name: string; duration: string }
  }
  const [video] = streams
  t.evidence['movie'] = { file: 'film.mp4', streams, format }
  t.check(
    'Silent MP4 without subtitles',
    record.video.asset.endsWith('.mp4') &&
      format.format_name.split(',').includes('mp4') &&
      streams.length === 1 &&
      video?.codec_type === 'video' &&
      !record.subtitles,
  )
  t.check(
    '48 decoded frames at 640×360 in two seconds',
    video?.width === 640 && video.height === 360 && Number(video.nb_read_frames) === 48 && Math.abs(Number(format.duration) - 2) < 1 / 24,
  )
  t.check('The movie shows rain then the fox', matchesStills(movie, sources))
  const clips = page.getByRole('main', { name: '剪辑' }).locator('.film-video')
  await expect(clips.locator('b')).toHaveText(names)
  t.check('Both clips in sight', (await t.visible(clips.first())) && (await t.visible(clips.last())))
  await t.capture('export')
}
