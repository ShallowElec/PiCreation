import { loadSharp } from '../loadSharp'

/**
 * Where the white in a picture is, for tests that look for 「AI 生成」 on one that had none: how high it is, as a part of
 * the shorter side, and how far in it is from the right, the top and the bottom, as parts of the width and the height.
 */
export async function whiteOf(picture: string | Buffer): Promise<{ high: number; right: number; top: number; bottom: number } | undefined> {
  const { data, info } = await (await loadSharp())(picture).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = info
  let [top, right, bottom] = [height, 0, 0]
  for (let i = 0; i < width * height; i++) {
    // Half-way to white counts: the letters have soft edges.
    if (data.subarray(i * channels, (i + 1) * channels).some((level) => level < 128)) continue
    top = Math.min(top, Math.floor(i / width))
    right = Math.max(right, (i % width) + 1)
    bottom = Math.floor(i / width) + 1
  }
  if (!bottom) return undefined
  return { high: (bottom - top) / Math.min(width, height), right: 1 - right / width, top: top / height, bottom: 1 - bottom / height }
}
