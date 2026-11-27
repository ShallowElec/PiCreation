/** Model files' headers for the tests, written as their converters write them. */

const u32 = (n: number) => Buffer.from(new Uint32Array([n]).buffer)
const u64 = (n: number) => Buffer.from(new BigUint64Array([BigInt(n)]).buffer)
const text = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])

/**
 * A GGUF file's header, version 3, with `values` as strings or arrays of int32, and `tensors` of these shapes,
 * outermost first, as PyTorch has them; ggml lists them the other way round.
 */
export function gguf(values: Record<string, string | number[]>, tensors: Record<string, number[]> = {}): Buffer {
  const parts = [Buffer.from('GGUF'), u32(3), u64(Object.keys(tensors).length), u64(Object.keys(values).length)]
  for (const [key, value] of Object.entries(values)) {
    parts.push(text(key))
    if (typeof value === 'string') parts.push(u32(8), text(value))
    else parts.push(u32(9), u32(5), u64(value.length), Buffer.from(new Int32Array(value).buffer))
  }
  for (const [name, shape] of Object.entries(tensors)) {
    parts.push(text(name), u32(shape.length), ...[...shape].reverse().map(u64), u32(8), u64(0))
  }
  return Buffer.concat(parts)
}

/** A safetensors file's header, of tensors of these shapes. */
export function safetensors(tensors: Record<string, number[]>): Buffer {
  const entries = Object.entries(tensors).map(([name, shape]) => [name, { dtype: 'F16', shape, data_offsets: [0, 0] }])
  const json = Buffer.from(JSON.stringify(Object.fromEntries(entries)))
  return Buffer.concat([u64(json.length), json])
}
