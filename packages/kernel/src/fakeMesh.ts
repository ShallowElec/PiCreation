/** Small binary glTF files for project, validator and backend tests. */
export function glb(json: unknown, binary: Buffer): Buffer {
  const text = Buffer.from(JSON.stringify(json))
  const padded = (n: number) => Math.ceil(n / 4) * 4
  const bin = 20 + padded(text.length)
  const file = Buffer.alloc(bin + 8 + padded(binary.length))
  file.write('glTF')
  file.writeUInt32LE(2, 4)
  file.writeUInt32LE(file.length, 8)
  file.writeUInt32LE(bin - 20, 12)
  file.write('JSON', 16)
  text.copy(file, 20)
  file.fill(0x20, 20 + text.length, bin)
  file.writeUInt32LE(file.length - bin - 8, bin)
  file.write('BIN\0', bin + 4)
  binary.copy(file, bin + 8)
  return file
}

export function triangle(width = 1): Buffer {
  const points = Buffer.alloc(36)
  points.writeFloatLE(width, 12)
  points.writeFloatLE(1, 28)
  return glb(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, componentType: 5126, type: 'VEC3', count: 3, min: [0, 0, 0], max: [width, 1, 0] }],
      bufferViews: [{ buffer: 0, byteLength: points.length }],
      buffers: [{ byteLength: points.length }],
    },
    points,
  )
}
