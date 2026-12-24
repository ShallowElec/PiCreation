import { pngChunk } from '@picreation/kernel/shared/aiLabelPng'
import { encoder, joined, viewOf } from '@picreation/kernel/shared/aiLabelXmp'

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)

/**
 * A mask's pixels, white on black, as a gray PNG. Packed here because a canvas's own `toBlob` encodes only while the
 * page has nothing else to do: on a busy one that can take longer than a page about to go waits for what is not saved.
 */
export async function maskPng({ data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>): Promise<Uint8Array> {
  // Each row starts with its filter type; 0 leaves the row as it is.
  const rows = new Uint8Array((width + 1) * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows[y * (width + 1) + x + 1] = data[(y * width + x) * 4]!
  const packed = await new Response(new Blob([rows]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer()
  const head = joined(encoder.encode('IHDR'), new Uint8Array(13))
  viewOf(head).setUint32(4, width)
  viewOf(head).setUint32(8, height)
  // 8 bits a pixel; the zeros after it say gray, deflate, adaptive filtering and no interlace.
  head[12] = 8
  const pixels = joined(encoder.encode('IDAT'), new Uint8Array(packed))
  return joined(SIGNATURE, pngChunk(head), pngChunk(pixels), pngChunk(encoder.encode('IEND')))
}
