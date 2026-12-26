import { controlMap, type Conversion } from './controlMap'

self.onmessage = ({ data: { pixels, options } }: MessageEvent<{ pixels: ImageData; options: Conversion }>) => {
  if (controlMap(pixels, options)) self.postMessage(pixels, { transfer: [pixels.data.buffer] })
  else self.postMessage(null)
}
