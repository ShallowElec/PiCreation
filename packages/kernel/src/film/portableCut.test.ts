import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { unpackBundle } from '../bundle'
import { card, setup, shot } from '../fakeFilm'
import { LEDGER } from '../ledger'
import { activeCut, readFilm } from '../shared/film'
import { followCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { emptyCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { portableCut } from './portableCut'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-cut-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function file(bytes: string, extension: string) {
  const asset = `${createHash('sha256').update(bytes).digest('hex')}.${extension}`
  await writeFile(join(dir, asset), bytes)
  return asset
}

it('reopens only the current edit, with the exact shot take, editable effects and every original in its bin once', async () => {
  const video = await file('whole take including unused footage', 'mp4')
  const old = await file('previous version', 'mp4')
  const overlay = await file('foreground', 'png')
  const excluded = await file('alternate ending', 'png')
  const music = await file('muted track', 'wav')
  const live = setup([card('private-card', [old, video])], { shots: [shot('s1', { action: '日出' })] }).cut()
  const take = live.clips[0]!
  const source: FilmSource = { ...take.source!, name: 'D:\\private\\原片.mp4' }
  const still: FilmClip = {
    id: 'ending',
    name: '尾声',
    frames: 12,
    inFrame: 0,
    speed: 1,
    fit: 'cover',
    transition: 'wipe',
    transitionFrames: 4,
    volume: 1,
  }
  const musicSource: FilmSource = { kind: 'audio', name: '配乐', asset: music }
  const cut: Cut = {
    ...live,
    name: '日出预告',
    chapters: [{ id: 'opening', name: '晨光', kind: 'chapter', start: 0, frames: 24 }],
    clips: [
      {
        ...take,
        source,
        frames: 30,
        inFrame: 7,
        trims: { [old]: 9, [video]: 7 },
        from: 2,
        effects: [
          {
            type: 'blur',
            amount: 0.6,
            mask: { shape: 'ellipse', x: 0.2, y: 0.4, width: 0.3, height: 0.2, keys: [{ frame: 9, x: 0.6, y: 0.4 }] },
          },
        ],
        retime: {
          reverse: true,
          curve: [
            { frame: 0, speed: 0.5 },
            { frame: 10, speed: 1.5 },
          ],
        },
      },
      { ...still, source, protected: true },
      { ...still, id: 'unused', source: { kind: 'image', name: '备选', asset: excluded }, excluded: true },
    ],
    overlays: [{ ...still, id: 'title', lane: 1, start: 4, source: { kind: 'image', name: '前景', asset: overlay }, blend: 'screen' }],
    sounds: [
      {
        id: 'song',
        track: 'music',
        source: musicSource,
        inFrame: 0,
        start: [take.id, 2],
        frames: 24,
        volume: 1,
        fadeIn: 0,
        fadeOut: 2,
        retime: { preservePitch: false },
        spatial: { pan: 0.2, distance: 0.5, keys: [{ frame: 12, pan: 0.8, distance: 0.4 }] },
      },
    ],
    captions: [
      {
        id: 'words',
        text: '清晨',
        start: ['song', 2],
        frames: 12,
        animation: { type: 'rise', frames: 4 },
        timings: [{ from: 0, to: 2, start: 1, end: 8 }],
        positions: [{ frame: 2, x: 0.3, y: 0.6 }],
      },
    ],
    adjustments: [{ id: 'look', name: '晨光', start: 1, frames: 24, effects: [{ type: 'lut', look: 'amber', amount: 0.5 }] }],
    effectPresets: [{ name: '颗粒', effects: [{ type: 'grain', amount: 0.1 }] }],
    muted: ['music'],
    locked: ['captions'],
  }
  const template = { id: 'private-link', part: 'intro' as const, source: 'private-episode' }
  const tagged = <T extends object>(item: T) => ({ ...item, template })
  const local: Cut = {
    ...cut,
    direction: 'private-direction',
    cast: [{ speaker: '林晚', model: 'private-model', voice: 'private-voice' }],
    memory: [{ key: '人物', value: 'private-memory' }],
    templateLinks: [{ ...template, sourceCut: 'private-cut', items: [take.id, 'title', 'song', 'words'], stamp: 'x'.repeat(43) }],
    clips: cut.clips.map(tagged),
    overlays: cut.overlays!.map(tagged),
    sounds: cut.sounds.map(tagged),
    captions: cut.captions.map(tagged),
  }
  const pieces: Uint8Array[] = []
  await portableCut(
    local,
    '1.2.3',
    (asset) => join(dir, asset),
    async (chunk) => void pieces.push(chunk),
  )
  const archive = join(dir, 'cut.picreation')
  await writeFile(archive, Buffer.concat(pieces))
  const imported = await unpackBundle(archive, join(dir, '.import'), dir, async (name) => name)
  const { document, manifest } = imported
  expect(manifest).toMatchObject({ name: cut.name, app: '1.2.3', models: [], plugins: [] })
  const wanted = [video, overlay, music, excluded].sort()
  expect(manifest.assets.map(({ id }) => id).sort()).toEqual(wanted)
  expect(await readFile(join(imported.dir, 'assets', video), 'utf8')).toBe('whole take including unused footage')
  expect(await readdir(imported.dir)).not.toContain(LEDGER.split('/')[0])
  const { film, unreadable } = readFilm(document.nodes)
  expect(unreadable).toEqual([])
  expect(film.materials.map(({ source }) => source.asset).sort()).toEqual(wanted)
  expect(film.episodes).toHaveLength(1)
  const episode = film.episodes[0]!
  expect(episode.cuts).toHaveLength(1)
  const opened = followCut(document, episode, activeCut(episode), NOTHING_OFFERED)
  expect(opened).toMatchObject({
    id: cut.id,
    name: cut.name,
    locked: cut.locked,
    muted: cut.muted,
    overlays: cut.overlays,
    sounds: cut.sounds,
    captions: cut.captions,
    adjustments: cut.adjustments,
    effectPresets: cut.effectPresets,
    chapters: cut.chapters,
  })
  expect(opened.clips[0]).toMatchObject({
    name: '日出',
    inFrame: 7,
    source: { name: '原片.mp4', asset: video },
    effects: cut.clips[0]!.effects,
    retime: cut.clips[0]!.retime,
  })
  expect(opened.clips[1]).toMatchObject({ protected: true, transition: 'wipe', transitionFrames: 4 })
  expect(opened.clips[2]).toEqual(cut.clips[2])
  expect(opened.board).toBeUndefined()
  expect(opened.clips[0]?.shotId).toBeUndefined()
  expect(opened.clips[0]?.source?.poster).toBeUndefined()
  expect(JSON.stringify(document)).not.toContain('private')
  expect(JSON.stringify(document)).not.toContain(old)
  expect(local.clips[0]?.template).toEqual(template)
  expect(cut.clips[0]).toMatchObject({ follows: true, shotId: 's1', source: { nodeId: 'private-card' } })
})

it('refuses a changed original instead of handing over a project the importer will reject', async () => {
  const asset = await file('voice', 'wav')
  await writeFile(join(dir, asset), 'other')
  const cut: Cut = {
    ...emptyCut('dub'),
    sounds: [
      {
        id: 'line',
        track: 'dialogue',
        source: { kind: 'audio', name: '对白', asset },
        inFrame: 0,
        start: 0,
        frames: 12,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
      },
    ],
  }
  await expect(
    portableCut(
      cut,
      '1.2.3',
      (id) => join(dir, id),
      async () => {},
    ),
  ).rejects.toMatchObject({ code: 'refused' })
})
