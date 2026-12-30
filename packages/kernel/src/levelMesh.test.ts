import { expect, it } from 'vitest'
import { glb } from './fakeMesh'
import { levelMesh } from './shared/levelMesh'
import type { Vec3 } from './shared/scene3d'

const angle = (20 * Math.PI) / 180
const sin = Math.sin(angle)
const cos = Math.cos(angle)

// A four-unit-wide basin with a two-unit-wide foot. The rim projects farther than the foot on both sides.
function basin(kind: 'pitched' | 'rolled' | 'upright' | 'rounded' | 'narrow' | 'assembly') {
  const points: Vec3[] = []
  function add(x: number, z: number) {
    const y = kind === 'rounded' ? (x * x + z * z) / 4 : 2 * Math.max(0, Math.abs(x) - 1, Math.abs(z) - 1)
    const h = kind === 'upright' ? y : cos * y - sin * z
    const d = kind === 'upright' ? z : sin * y + cos * z
    if (kind === 'narrow') x /= 6
    points.push(kind === 'rolled' ? [d, h, x] : [x, h, d])
  }
  for (let x = -2; x < 2; x += 0.25) {
    for (let z = -2; z < 2; z += 0.25) {
      add(x, z)
      add(x + 0.25, z)
      add(x, z + 0.25)
      add(x, z + 0.25)
      add(x + 0.25, z)
      add(x + 0.25, z + 0.25)
    }
  }
  const min = [0, 1, 2].map((i) => Math.min(...points.map((p) => p[i]!)))
  const max = [0, 1, 2].map((i) => Math.max(...points.map((p) => p[i]!)))
  const bin = Buffer.from(new Float32Array(points.flatMap(([x, y, z]) => [0, x, y, z])).buffer)
  const nodes = kind === 'assembly' ? [{ mesh: 0 }, { mesh: 0, translation: [5, 0, 0] }] : [{ mesh: 0 }]
  return glb(
    {
      asset: { version: '2.0' },
      scenes: [{ nodes: nodes.map((_, i) => i) }],
      nodes,
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, byteOffset: 4, componentType: 5126, type: 'VEC3', count: points.length, min, max }],
      bufferViews: [{ buffer: 0, byteLength: bin.length, byteStride: 16 }],
      buffers: [{ byteLength: bin.length }],
    },
    bin,
  )
}

it.each(['pitched', 'rolled'] as const)('centers a %s basin and puts both ends of its foot on the floor', (kind) => {
  const { position, rotation } = levelMesh(basin(kind))!
  const rolled = kind === 'rolled'
  expect(rotation).toEqual(rolled ? [0, 0, 20] : [-20, 0, 0])
  expect(position[rolled ? 2 : 0]).toBeCloseTo(0)
  for (const end of [-0.5, 0.5]) {
    // Endpoints after the renderer's initial centering, grounding and uniform scale to width two.
    const h = (0.5 - end) * sin
    const d = end * cos - sin
    expect(position[1] + cos * h + sin * d).toBeCloseTo(0)
    expect(position[rolled ? 0 : 2] + cos * d - sin * h).toBeCloseTo(end)
  }
})

it.each(['upright', 'rounded', 'narrow', 'assembly'] as const)(
  'keeps the source pose without a clear need and stable base (%s)',
  (kind) => {
    expect(levelMesh(basin(kind))).toBeUndefined()
  },
)
