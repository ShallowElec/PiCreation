/**
 * Encodes RGBA frames as an H.264 MP4 that browsers play, without an encoder library: every macroblock is I_PCM, the
 * picture's samples stored as they are, so there is no transform or entropy coding to get right. The files are large
 * (1.5 bytes a pixel a frame), which is fine for the few small frames the stand-in makes. Every frame is an IDR
 * picture, so every frame can be sought to.
 */

/** Writes the bits of an H.264 RBSP, most significant first. */
class Bits {
  readonly bytes: number[] = []
  #byte = 0
  #count = 0

  u(value: number, bits: number): void {
    for (let i = bits - 1; i >= 0; i--) this.#bit((value >>> i) & 1)
  }

  /** Unsigned Exp-Golomb. */
  ue(value: number): void {
    const x = value + 1
    const length = 32 - Math.clz32(x)
    this.u(0, length - 1)
    this.u(x, length)
  }

  align(): void {
    while (this.#count) this.#bit(0)
  }

  /** Whole bytes, once aligned. */
  raw(data: Uint8Array): void {
    for (const b of data) this.bytes.push(b)
  }

  /** rbsp_trailing_bits: a stop bit, then zeros to the byte. */
  end(): Uint8Array {
    this.#bit(1)
    this.align()
    return Uint8Array.from(this.bytes)
  }

  #bit(bit: number): void {
    this.#byte = (this.#byte << 1) | bit
    if (++this.#count === 8) {
      this.bytes.push(this.#byte)
      this.#byte = 0
      this.#count = 0
    }
  }
}

/** A NAL unit: its header, then the RBSP with emulation prevention, so no start code appears inside it. */
function nal(type: number, rbsp: Uint8Array): Uint8Array {
  const out: number[] = [(3 << 5) | type]
  let zeros = 0
  for (const b of rbsp) {
    if (zeros >= 2 && b <= 3) {
      out.push(3)
      zeros = 0
    }
    out.push(b)
    zeros = b === 0 ? zeros + 1 : 0
  }
  return Uint8Array.from(out)
}

const PROFILE = 66 // Baseline
const COMPATIBILITY = 0xc0 // constraint_set0 and set1: Constrained Baseline
const LEVEL = 30

function sps(mbWidth: number, mbHeight: number, width: number, height: number): Uint8Array {
  const b = new Bits()
  b.u(PROFILE, 8)
  b.u(COMPATIBILITY, 8)
  b.u(LEVEL, 8)
  b.ue(0) // seq_parameter_set_id
  b.ue(0) // log2_max_frame_num_minus4
  b.ue(2) // pic_order_cnt_type: in decoding order
  b.ue(1) // max_num_ref_frames
  b.u(0, 1) // gaps_in_frame_num_value_allowed_flag
  b.ue(mbWidth - 1)
  b.ue(mbHeight - 1)
  b.u(1, 1) // frame_mbs_only_flag
  b.u(1, 1) // direct_8x8_inference_flag
  // Cropped back to the real size, in units of two pixels for 4:2:0.
  const [right, bottom] = [(mbWidth * 16 - width) / 2, (mbHeight * 16 - height) / 2]
  b.u(right || bottom ? 1 : 0, 1)
  if (right || bottom) [0, right, 0, bottom].forEach((v) => b.ue(v))
  b.u(0, 1) // vui_parameters_present_flag
  return nal(7, b.end())
}

function pps(): Uint8Array {
  const b = new Bits()
  b.ue(0) // pic_parameter_set_id
  b.ue(0) // seq_parameter_set_id
  b.u(0, 1) // entropy_coding_mode_flag: CAVLC
  b.u(0, 1) // bottom_field_pic_order_in_frame_present_flag
  b.ue(0) // num_slice_groups_minus1
  b.ue(0) // num_ref_idx_l0_default_active_minus1
  b.ue(0) // num_ref_idx_l1_default_active_minus1
  b.u(0, 1) // weighted_pred_flag
  b.u(0, 2) // weighted_bipred_idc
  b.ue(0) // pic_init_qp_minus26, se(0) is the same bit
  b.ue(0) // pic_init_qs_minus26
  b.ue(0) // chroma_qp_index_offset
  b.u(1, 1) // deblocking_filter_control_present_flag, so the slice can turn it off
  b.u(0, 1) // constrained_intra_pred_flag
  b.u(0, 1) // redundant_pic_cnt_present_flag
  return nal(8, b.end())
}

/** One frame as an IDR slice of I_PCM macroblocks, in BT.601 limited range. */
function slice(rgba: Uint8Array, width: number, height: number, mbWidth: number, mbHeight: number, idr: number): Uint8Array {
  const b = new Bits()
  b.ue(0) // first_mb_in_slice
  b.ue(7) // slice_type: I, as every slice of the picture
  b.ue(0) // pic_parameter_set_id
  b.u(0, 4) // frame_num
  b.ue(idr) // idr_pic_id, which must differ between neighbouring IDR pictures
  b.u(0, 1) // no_output_of_prior_pics_flag
  b.u(0, 1) // long_term_reference_flag
  b.ue(0) // slice_qp_delta, se(0)
  b.ue(1) // disable_deblocking_filter_idc: off
  const pixel = (x: number, y: number) => {
    const i = (Math.min(height - 1, y) * width + Math.min(width - 1, x)) * 4
    return [rgba[i] ?? 0, rgba[i + 1] ?? 0, rgba[i + 2] ?? 0] as const
  }
  const block = new Uint8Array(384)
  for (let my = 0; my < mbHeight; my++) {
    for (let mx = 0; mx < mbWidth; mx++) {
      b.ue(25) // mb_type: I_PCM
      b.align()
      for (let y = 0; y < 16; y++)
        for (let x = 0; x < 16; x++) {
          const [r, g, bl] = pixel(mx * 16 + x, my * 16 + y)
          block[y * 16 + x] = Math.round(16 + (65.481 * r + 128.553 * g + 24.966 * bl) / 255)
        }
      for (let y = 0; y < 8; y++)
        for (let x = 0; x < 8; x++) {
          let [r, g, bl] = [0, 0, 0]
          for (const [dx, dy] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [1, 1],
          ] as const) {
            const p = pixel(mx * 16 + x * 2 + dx, my * 16 + y * 2 + dy)
            r += p[0] / 4
            g += p[1] / 4
            bl += p[2] / 4
          }
          block[256 + y * 8 + x] = Math.round(128 + (-37.797 * r - 74.203 * g + 112 * bl) / 255)
          block[320 + y * 8 + x] = Math.round(128 + (112 * r - 93.786 * g - 18.214 * bl) / 255)
        }
      b.raw(block)
    }
  }
  return nal(5, b.end())
}

const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0))

function bytes(...values: [number, 1 | 2 | 4][]): Uint8Array {
  const out = new Uint8Array(values.reduce((n, [, size]) => n + size, 0))
  const view = new DataView(out.buffer)
  let at = 0
  for (const [value, size] of values) {
    if (size === 1) view.setUint8(at, value)
    else if (size === 2) view.setUint16(at, value)
    else view.setUint32(at, value)
    at += size
  }
  return out
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

const box = (type: string, ...parts: Uint8Array[]) => {
  const body = concat(parts)
  return concat([bytes([8 + body.length, 4]), ascii(type), body])
}
/** A full box: version 0 and its flags first. */
const full = (type: string, flags: number, ...parts: Uint8Array[]) => box(type, bytes([flags, 4]), ...parts)

const MATRIX = bytes([0x10000, 4], [0, 4], [0, 4], [0, 4], [0x10000, 4], [0, 4], [0, 4], [0, 4], [0x40000000, 4])

function moov(width: number, height: number, fps: number, samples: Uint8Array[], parameterSets: [Uint8Array, Uint8Array], offset: number) {
  const ms = Math.round((samples.length * 1000) / fps)
  const [sps, pps] = parameterSets
  const avcC = box(
    'avcC',
    bytes([1, 1], [PROFILE, 1], [COMPATIBILITY, 1], [LEVEL, 1], [0xff, 1], [0xe1, 1], [sps.length, 2]),
    sps,
    bytes([1, 1], [pps.length, 2]),
    pps,
  )
  const avc1 = box(
    'avc1',
    new Uint8Array(6),
    bytes([1, 2], [0, 2], [0, 2], [0, 4], [0, 4], [0, 4], [width, 2], [height, 2], [0x480000, 4], [0x480000, 4], [0, 4], [1, 2]),
    new Uint8Array(32),
    bytes([0x18, 2], [0xffff, 2]),
    avcC,
  )
  const stbl = box(
    'stbl',
    full('stsd', 0, bytes([1, 4]), avc1),
    full('stts', 0, bytes([1, 4], [samples.length, 4], [1, 4])),
    full('stsc', 0, bytes([1, 4], [1, 4], [samples.length, 4], [1, 4])),
    full('stsz', 0, bytes([0, 4], [samples.length, 4]), ...samples.map((s) => bytes([s.length, 4]))),
    full('stco', 0, bytes([1, 4], [offset, 4])),
  )
  const minf = box(
    'minf',
    full('vmhd', 1, bytes([0, 2], [0, 2], [0, 2], [0, 2])),
    box('dinf', full('dref', 0, bytes([1, 4]), full('url ', 1))),
    stbl,
  )
  const mdia = box(
    'mdia',
    full('mdhd', 0, bytes([0, 4], [0, 4], [fps, 4], [samples.length, 4], [0x55c4, 2], [0, 2])),
    full('hdlr', 0, bytes([0, 4]), ascii('vide'), new Uint8Array(12), ascii('VideoHandler\0')),
    minf,
  )
  const tkhd = full(
    'tkhd',
    3,
    bytes([0, 4], [0, 4], [1, 4], [0, 4], [ms, 4], [0, 4], [0, 4], [0, 2], [0, 2], [0, 2], [0, 2]),
    MATRIX,
    bytes([width * 0x10000, 4], [height * 0x10000, 4]),
  )
  const mvhd = full(
    'mvhd',
    0,
    bytes([0, 4], [0, 4], [1000, 4], [ms, 4], [0x10000, 4], [0x100, 2], [0, 2], [0, 4], [0, 4]),
    MATRIX,
    new Uint8Array(24),
    bytes([2, 4]),
  )
  return box('moov', mvhd, box('trak', tkhd, mdia))
}

/** An MP4 of `frames` (RGBA, `width`×`height`, both even) at `fps` frames a second. */
export function encodeMp4(frames: Uint8Array[], width: number, height: number, fps: number): Uint8Array {
  if (width % 2 || height % 2) throw new Error('an H.264 picture in 4:2:0 needs an even width and height')
  const [mbWidth, mbHeight] = [Math.ceil(width / 16), Math.ceil(height / 16)]
  const samples = frames.map((rgba, i) => {
    const unit = slice(rgba, width, height, mbWidth, mbHeight, i % 2)
    return concat([bytes([unit.length, 4]), unit])
  })
  const sets: [Uint8Array, Uint8Array] = [sps(mbWidth, mbHeight, width, height), pps()]
  const ftyp = box('ftyp', ascii('isom'), bytes([0x200, 4]), ascii('isomiso2avc1mp41'))
  const size = moov(width, height, fps, samples, sets, 0).length
  return concat([ftyp, moov(width, height, fps, samples, sets, ftyp.length + size + 8), box('mdat', ...samples)])
}

/** What decodeMp4 read: the frames (RGBA) of a video encodeMp4 wrote, at their size and rate. */
export interface Decoded {
  width: number
  height: number
  fps: number
  frames: Uint8Array[]
}

const NOT_OURS = '演示后端只能读取它自己生成的视频'

/** The body of the first box of `type` in `data` between `start` and `end`, or null. */
function find(data: Uint8Array, start: number, end: number, type: string): [number, number] | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  for (let at = start; at + 8 <= end;) {
    const size = view.getUint32(at)
    if (size < 8) return null
    if (String.fromCharCode(...data.subarray(at + 4, at + 8)) === type) return [at + 8, Math.min(end, at + size)]
    at += size
  }
  return null
}

/** The body of the box at `path`, each one inside the one before. */
function path(data: Uint8Array, types: string[]): [number, number] {
  let range: [number, number] | null = [0, data.length]
  for (const type of types) {
    range = find(data, range[0], range[1], type)
    if (!range) throw new Error(NOT_OURS)
  }
  return range
}

/** Reads the bits of an RBSP, most significant first. */
class Reader {
  #at = 0
  readonly data: Uint8Array

  constructor(data: Uint8Array) {
    this.data = data
  }

  u(bits: number): number {
    let value = 0
    for (let i = 0; i < bits; i++, this.#at++) value = (value << 1) | (((this.data[this.#at >> 3] ?? 0) >> (7 - (this.#at & 7))) & 1)
    return value
  }

  ue(): number {
    let zeros = 0
    while (this.u(1) === 0) if (++zeros > 31) throw new Error(NOT_OURS)
    return 2 ** zeros - 1 + this.u(zeros)
  }

  align(): void {
    this.#at = Math.ceil(this.#at / 8) * 8
  }

  bytes(n: number): Uint8Array {
    const start = this.#at >> 3
    this.#at += n * 8
    return this.data.subarray(start, start + n)
  }
}

/** A NAL unit's RBSP: past its header, without the emulation prevention bytes `nal` put in. */
function rbspOf(unit: Uint8Array): Uint8Array {
  const out: number[] = []
  let zeros = 0
  for (const b of unit.subarray(1)) {
    if (zeros >= 2 && b === 3) {
      zeros = 0
      continue
    }
    out.push(b)
    zeros = b === 0 ? zeros + 1 : 0
  }
  return Uint8Array.from(out)
}

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))

/** One frame `slice` wrote, back to RGBA: BT.601 limited range the other way. */
function frameOf(unit: Uint8Array, width: number, height: number): Uint8Array {
  const b = new Reader(rbspOf(unit))
  // The slice header as `slice` writes it, which says nothing a frame of ours needs: first_mb_in_slice, slice_type,
  // pic_parameter_set_id, frame_num, idr_pic_id, the two reference flags, slice_qp_delta, disable_deblocking_filter_idc;
  // each a number of bits, or -1 for an Exp-Golomb number.
  for (const bits of [-1, -1, -1, 4, -1, 2, -1, -1]) {
    if (bits < 0) b.ue()
    else b.u(bits)
  }
  const rgba = new Uint8Array(width * height * 4)
  for (let my = 0; my < Math.ceil(height / 16); my++)
    for (let mx = 0; mx < Math.ceil(width / 16); mx++) {
      if (b.ue() !== 25) throw new Error(NOT_OURS)
      b.align()
      const block = b.bytes(384)
      for (let y = 0; y < 16 && my * 16 + y < height; y++)
        for (let x = 0; x < 16 && mx * 16 + x < width; x++) {
          const luma = 1.164383 * ((block[y * 16 + x] ?? 0) - 16)
          const c = (y >> 1) * 8 + (x >> 1)
          const [cb, cr] = [(block[256 + c] ?? 0) - 128, (block[320 + c] ?? 0) - 128]
          const i = ((my * 16 + y) * width + mx * 16 + x) * 4
          rgba.set([clamp(luma + 1.596027 * cr), clamp(luma - 0.391762 * cb - 0.812968 * cr), clamp(luma + 2.017232 * cb), 255], i)
        }
    }
  return rgba
}

/** The frames of an MP4 encodeMp4 wrote; any other file is refused, as the stand-in has no H.264 decoder. */
export function decodeMp4(data: Uint8Array): Decoded {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const stbl = ['moov', 'trak', 'mdia', 'minf', 'stbl']
  // The sample entry follows stsd's version, flags and entry count; its size follows 24 bytes of reserved fields.
  const [entry] = path(data, [...stbl, 'stsd'])
  if (String.fromCharCode(...data.subarray(entry + 12, entry + 16)) !== 'avc1') throw new Error(NOT_OURS)
  const [width, height] = [view.getUint16(entry + 8 + 8 + 24), view.getUint16(entry + 8 + 8 + 26)]
  // encodeMp4 makes each frame one tick of a timescale that is the frame rate.
  const fps = view.getUint32(path(data, ['moov', 'trak', 'mdia', 'mdhd'])[0] + 12)
  const [sizes] = path(data, [...stbl, 'stsz'])
  const count = view.getUint32(sizes + 8)
  let at = view.getUint32(path(data, [...stbl, 'stco'])[0] + 8)
  const frames = Array.from({ length: count }, (_, i) => {
    const size = view.getUint32(sizes + 12 + i * 4)
    const unit = data.subarray(at + 4, at + 4 + view.getUint32(at))
    at += size
    return frameOf(unit, width, height)
  })
  return { width, height, fps, frames }
}
