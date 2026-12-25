/**
 * How large FFmpeg is to be told to draw a film's captions. It takes a size for the height of a line, from the font's
 * ascender to its descender, where a page takes it for the em, so by the same number captions would come out by a sixth to
 * a third smaller than in the preview, by the font.
 */
import { open, readdir, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

interface Face {
  postscript: string
  /** By what a style names it: only a font with PostScript outlines is found by its PostScript name. */
  name: string
  /** The height of its line in ems. */
  line: number
}

async function bytes(file: FileHandle, at: number, length: number): Promise<Buffer> {
  // A damaged font may name a table of gigabytes.
  if (at + length > (await file.stat()).size) throw new Error('the font file ends early')
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at)
  if (bytesRead < length) throw new Error('the font file ends early')
  return buffer
}

/** The face of `file` whose tables are listed from `at` on. */
async function faceAt(file: FileHandle, at: number): Promise<Face> {
  const list = await bytes(file, at + 12, 16 * (await bytes(file, at + 4, 2)).readUInt16BE())
  const tables = new Map<string, () => Promise<Buffer>>()
  for (let i = 0; i < list.length; i += 16) {
    const [from, length] = [list.readUInt32BE(i + 8), list.readUInt32BE(i + 12)]
    tables.set(list.toString('latin1', i, i + 4), () => bytes(file, from, length))
  }
  const table = async (tag: string) => {
    const read = tables.get(tag)
    if (!read) throw new Error(`the font has no table ${tag}`)
    return read()
  }
  const em = (await table('head')).readUInt16BE(18)
  // libass goes by Windows' figures, as the players it was made after do, and by the others only where those are missing.
  const windows = await tables.get('OS/2')?.()
  let line = windows ? windows.readInt16BE(74) + windows.readInt16BE(76) : 0
  if (!line) {
    const other = await table('hhea')
    line = other.readInt16BE(4) - other.readInt16BE(6)
  }
  if (!(em > 0 && line > 0)) throw new Error('the font says no size')
  const names = await table('name')
  const called = (id: number): string => {
    const found: string[] = []
    for (let i = 0; i < names.readUInt16BE(2); i++) {
      const record = names.subarray(6 + 12 * i, 18 + 12 * i)
      if (record.readUInt16BE(6) !== id) continue
      const from = names.readUInt16BE(4) + record.readUInt16BE(10)
      const text = names.subarray(from, from + record.readUInt16BE(8))
      const platform = record.readUInt16BE(0)
      const said = platform === 1 ? text.toString('latin1') : new TextDecoder('utf-16be').decode(text)
      if (platform === 3 && record.readUInt16BE(4) === 0x409) return said
      found.push(said)
    }
    return found[0] ?? ''
  }
  const postscript = called(6)
  return { postscript, name: tables.has('CFF ') || tables.has('CFF2') ? postscript : called(4), line: line / em }
}

/** Face `index` of the font file `path`, or where that is not known, the one with the PostScript name `postscript`. */
async function faceIn(path: string, postscript: string, index?: number): Promise<Face | undefined> {
  const file = await open(path)
  try {
    const head = await bytes(file, 0, 12)
    if (head.toString('latin1', 0, 4) !== 'ttcf') {
      const face = await faceAt(file, 0)
      return index !== undefined || face.postscript === postscript ? face : undefined
    }
    const starts = await bytes(file, 12, 4 * head.readUInt32BE(8))
    for (let i = index ?? 0; 4 * i < starts.length; i++) {
      const face = await faceAt(file, starts.readUInt32BE(4 * i))
      if (index !== undefined || face.postscript === postscript) return face
    }
  } finally {
    await file.close()
  }
}

/** The face with the PostScript name `postscript` among Windows' fonts, whose files libass does not name. */
async function windowsFace(postscript: string): Promise<Face | undefined> {
  const { WINDIR, LOCALAPPDATA } = process.env
  const folders = [WINDIR && join(WINDIR, 'Fonts'), LOCALAPPDATA && join(LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts')]
  for (const folder of folders) {
    // The person's own folder is there only once they have added a font.
    const files = folder ? await readdir(folder).catch(() => []) : []
    for (const file of files) {
      if (!/\.(?:ttf|otf|ttc|otc)$/i.test(file)) continue
      // One that cannot be read is not the one libass has just read.
      const face = await faceIn(join(folder!, file), postscript).catch(() => undefined)
      if (face) return face
    }
  }
}

/** What to tell FFmpeg of a caption's font: its `name` in a style, where that can be written, and by what to multiply its size. */
export interface CaptionFont {
  name?: string
  line: number
}

/** The letters of `text`, those it has most of first, and what FFmpeg reports as it draws them in the folder `dir` once. */
async function drawn(text: string, dir: string, ffmpeg: (args: string[]) => Promise<string[]>) {
  const counts = new Map<string, number>()
  for (const letter of text.match(/[\p{L}\p{N}]/gu) ?? []) counts.set(letter, (counts.get(letter) ?? 0) + 1)
  // The font is that of the first letter the first one lacks, so not one that stands there once.
  const letters = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!)
  await writeFile(join(dir, 'letters.srt'), `1\n00:00:00,000 --> 00:00:01,000\n${letters.join('')}\n`, 'utf8')
  const report = await ffmpeg([
    ...['-loglevel', 'verbose', '-f', 'lavfi', '-i', 'color=s=64x36:d=1'],
    ...['-vf', `subtitles=filename=letters.srt:force_style='Bold=1'`, '-frames:v', '1', '-f', 'null', '-'],
  ])
  return { letters, report }
}

/** The letters of `text` no font here has, which come out as boxes or not at all, and whether those are most of them. */
export async function lettersLacking(...of: Parameters<typeof drawn>): Promise<{ lacking: string[]; most: boolean }> {
  const { letters, report } = await drawn(...of)
  const codes = report.flatMap((line) => {
    const [, code] = /failed to find any fallback with glyph 0x([\da-f]+)/i.exec(line) ?? []
    return code === undefined ? [] : parseInt(code, 16)
  })
  // Where there is no font at all, it names no letter.
  const lacking = codes.includes(0) ? letters : letters.filter((letter) => codes.includes(letter.codePointAt(0)!))
  return { lacking, most: lacking.length * 2 > letters.length }
}

/**
 * The font libass draws `text` in, found by having FFmpeg draw its letters in the folder `dir` once (`ffmpeg`, which
 * answers what that reported). It takes one font for the letters its first one lacks, as Arial does Chinese, and each has
 * a size of its own, so the whole caption is to be drawn in that one. Undefined when its file cannot be read.
 */
export async function captionFont(
  text: string,
  dir: string,
  ffmpeg: (args: string[]) => Promise<string[]>,
): Promise<CaptionFont | undefined> {
  const { report } = await drawn(text, dir, ffmpeg)
  const chosen = report.flatMap((line) => {
    const [, path, index, postscript] = /fontselect: \(.*\) -> (.+), (-?\d+), (.+)$/.exec(line) ?? []
    return path && postscript ? [{ path, index: Number(index), postscript: postscript.trim() }] : []
  })
  const font = chosen[1] ?? chosen[0]
  if (!font) return
  const { path, index, postscript } = font
  const face = await (path === postscript ? windowsFace(postscript) : faceIn(path, postscript, index < 0 ? undefined : index)).catch(
    () => undefined,
  )
  return face && { line: face.line, ...(/^[\p{L}\p{N} ._-]+$/u.test(face.name) && { name: face.name }) }
}
