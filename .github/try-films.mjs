// Throwaway: the smoke test's films, with real captions and with ones no font has a glyph for.
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { VIDEO_ENCODERS } from '../packages/kernel/src/film/encoders.ts'
/** Half a second each and as long as each other: without glyphs for them, both would be nothing or the same row of boxes. */
let CAPTIONS = `1
00:00:00,000 --> 00:00:00,500
春眠不觉晓

2
00:00:00,500 --> 00:00:01,000
处处闻啼鸟
`

/**
 * Makes a second of film with its captions burnt in by each encoder an export may use that the FFmpeg in `folder` has,
 * reads it back, and returns the encoders' names.
 */
async function makeFilms(folder, home) {
  const run = (program, args, options) => promisify(execFile)(join(folder, program), ['-v', 'error', ...args], { cwd: home, ...options })
  const { stdout: about } = await run('ffmpeg', ['-version'])
  if (/--enable-(gpl|nonfree)/.test(about)) throw new Error(`its licence is not one the app may ship:\n${about}`)
  const { stdout: list } = await run('ffmpeg', ['-encoders'])
  const encoders = Object.entries(VIDEO_ENCODERS).flatMap(([format, all]) => all.map((encoder) => ({ ...encoder, format })))
  const has = encoders.filter(({ name }) => list.includes(` ${name} `))
  await writeFile(join(home, 'captions.srt'), CAPTIONS)
  const [width, height, fps] = [1280, 720, 24]
  const plain = ['-f', 'lavfi', '-i', `color=navy:s=${width}x${height}:r=${fps}:d=1`]
  const captioned = ['-vf', "subtitles=captions.srt:force_style='Fontsize=12.7,Bold=1,Outline=1'"]
  for (const [n, { name, codec, args, format }] of has.entries()) {
    const film = `${n}-${name}.${format}`
    await run('ffmpeg', [...plain, ...captioned, '-c:v', name, ...args, film])
    const shown = ['-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json']
    const { streams, format: file } = JSON.parse((await run('ffprobe', [...shown, film])).stdout)
    const read = `${streams[0].codec_name} ${streams[0].width}x${streams[0].height} ${Number(file.duration).toFixed(1)} s`
    const asked = `${codec.toLowerCase().replace('.', '')} ${width}x${height} 1.0 s`
    if (read !== asked) throw new Error(`${film} is ${read}, not ${asked}`)
    const raw = ['-pix_fmt', 'gray', '-f', 'rawvideo', '-']
    const { stdout: grey } = await run('ffmpeg', ['-i', film, ...raw], { encoding: 'buffer', maxBuffer: Infinity })
    const frame = (n) => grey.subarray(n * width * height, (n + 1) * width * height)
    const later = frame(fps * 0.75)
    const differ = frame(fps * 0.25).filter((value, i) => Math.abs(value - later[i]) > 64).length
    console.log(`${film}: ${read}, ${differ} pixels differ`)
    if (differ < 500) throw new Error(`${film} does not show its captions: only ${differ} pixels differ between the two`)
  }
  return has.map(({ name }) => name)
}


const home = await mkdtemp(join(tmpdir(), 'films-'))
const attempt = (what) =>
  makeFilms(process.argv[2], home).then(
    (made) => console.log(`${what}: made`, made),
    (error) => console.log(`${what}: ${error.message.slice(0, 1500)}`),
  )
await attempt('captions')
CAPTIONS = CAPTIONS.replace('春眠不觉晓', '\u{50001}\u{50002}\u{50003}\u{50004}\u{50005}').replace('处处闻啼鸟', '\u{50011}\u{50012}\u{50013}\u{50014}\u{50015}')
await rm(home, { recursive: true })
await (await import('node:fs/promises')).mkdir(home)
await attempt('no glyphs')
await rm(home, { recursive: true, force: true })
