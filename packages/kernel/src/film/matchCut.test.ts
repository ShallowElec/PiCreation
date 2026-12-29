import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { emptyEpisode } from '../shared/film'
import { emptyCut, type FilmClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { matchCut } from './matchCut'

const available = ['ffmpeg', 'ffprobe'].every((tool) => spawnSync(tool, ['-version']).status === 0)
it.skipIf(!available)('slips the incoming take to the matching frame without rippling the edit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-match-'))
  const process = localProcesses(() => {})
  onTestFinished(async () => {
    await process.close()
    await rm(dir, { recursive: true, force: true })
  })
  const source = { kind: 'video', name: 'signal', asset: 'a'.repeat(64) + '.mp4', duration: 2 } as const
  const path = join(dir, source.asset)
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "color=blue:s=64x36:r=10:d=2,drawbox=c=yellow:t=fill:enable='eq(n,3)+eq(n,10)'",
    '-c:v',
    'mpeg4',
    path,
  ])
  const first: FilmClip = {
    id: 'one',
    name: 'out',
    source,
    inFrame: 0,
    frames: 4,
    volume: 1,
    speed: 1,
    transition: 'cut',
    transitionFrames: 0,
    fit: 'contain',
  }
  const second = { ...first, id: 'two', inFrame: 8, name: 'in' }
  const cut = { ...emptyCut('cut'), width: 64, height: 36, fps: 10, clips: [first, second] }
  const result = await matchCut(
    {
      cut,
      episode: emptyEpisode('episode', 'Film'),
      dir,
      signal: new AbortController().signal,
      room: async () => {},
      resolve: async () => path,
      runtime: async () => ({ process, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }),
    },
    'two',
  )
  expect(result.cut?.clips, result.notices.join(' ')).toEqual([first, { ...second, transition: 'match', inFrame: 10 }])
  expect(cut.clips[1]?.inFrame).toBe(8)
})
