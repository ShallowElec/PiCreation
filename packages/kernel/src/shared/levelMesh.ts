import type { Vec3 } from './scene3d'

export type LevelPlacement = { position: Vec3; rotation: Vec3 }

type Visit = (x: number, y: number, z: number) => void
type Vertices = (visit: Visit) => void

// The file has passed readMesh. Only the static, untransformed, single primitive exported by the reconstructors
// has POSITION in stage axes. In particular, don't reinterpret an assembled scene's local coordinates as world space.
function positions(data: Uint8Array): Vertices | undefined {
  const file = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const end = 20 + file.getUint32(12, true)
  const model: {
    animations?: unknown[]
    skins?: unknown[]
    nodes: { mesh?: number }[]
    meshes: { primitives: { attributes: { POSITION: number } }[] }[]
    accessors: { bufferView: number; byteOffset?: number; count: number }[]
    bufferViews: { byteOffset?: number; byteStride?: number }[]
  } = JSON.parse(new TextDecoder().decode(data.subarray(20, end)))
  if (model.animations?.length || model.skins?.length || model.meshes.length !== 1) return
  if (model.nodes.some((node) => 'matrix' in node || 'rotation' in node || 'translation' in node || 'scale' in node || 'skin' in node))
    return
  const primitives = model.meshes[0]!.primitives
  if (primitives.length !== 1 || model.nodes.filter((node) => node.mesh !== undefined).length !== 1) return
  const accessor = model.accessors[primitives[0]!.attributes.POSITION]!
  const view = model.bufferViews[accessor.bufferView]!
  const start = end + 8 + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const step = view.byteStride ?? 12
  return (visit) => {
    for (let i = 0, p = start; i < accessor.count; i++, p += step)
      visit(file.getFloat32(p, true), file.getFloat32(p + 4, true), file.getFloat32(p + 8, true))
  }
}

function bounds(vertices: Vertices) {
  let left = Infinity,
    right = -Infinity,
    low = Infinity,
    high = -Infinity,
    back = Infinity,
    front = -Infinity
  vertices((x, y, z) => {
    left = Math.min(left, x)
    right = Math.max(right, x)
    low = Math.min(low, y)
    high = Math.max(high, y)
    back = Math.min(back, z)
    front = Math.max(front, z)
  })
  return { x: (left + right) / 2, y: low, z: (back + front) / 2, scale: 2 / Math.max(right - left, high - low, front - back) }
}

const degree = Math.PI / 180

// Count supported footprint cells, not vertices: UV seams and dense tessellation mustn't outvote the rest of the foot.
// Weight contact continuously over 2% of the longest side to tolerate the uneven underside of a reconstructed object.
function support(points: Vec3[], pitch: number, roll: number) {
  const sx = Math.sin(pitch * degree)
  const cx = Math.cos(pitch * degree)
  const sz = Math.sin(roll * degree)
  const cz = Math.cos(roll * degree)
  const height = (p: Vec3) => cx * (sz * p[0] + cz * p[1]) - sx * p[2]
  let floor = Infinity
  for (const p of points) floor = Math.min(floor, height(p))
  let score = 0
  for (const p of points) score += Math.max(0, 1 - (height(p) - floor) / 0.04)
  return { pitch, roll, score, sx, cx, sz, cz }
}

function basePlane(points: Vec3[]) {
  const upright = support(points, 0, 0)
  let best = upright
  const candidates = []
  for (let x = -30; x <= 30; x += 3) {
    for (let z = -30; z <= 30; z += 3) {
      if (Math.hypot(x, z) > 30) continue
      const plane = support(points, x, z)
      candidates.push(plane)
      if (plane.score > best.score) best = plane
    }
  }
  const { pitch, roll } = best
  for (let x = pitch - 3; x <= pitch + 3; x += 0.5) {
    for (let z = roll - 3; z <= roll + 3; z += 0.5) {
      const plane = support(points, x, z)
      if (plane.score > best.score) best = plane
    }
  }
  // Keep the source pose for small errors, steep slopes, or a competing support plane (e.g. a rounded body).
  const tilt = Math.hypot(best.pitch, best.roll)
  if (tilt < 3 || tilt > 30 || upright.score * 1.5 >= best.score) return
  if (candidates.some((p) => Math.hypot(p.pitch - best.pitch, p.roll - best.roll) >= 9 && p.score * 1.5 >= best.score)) return
  return best
}

/** Correction in the renderers' normalized space, inside the user's transform. Angles are intrinsic XYZ degrees. */
export function levelMesh(data: Uint8Array): LevelPlacement | undefined {
  const vertices = positions(data)
  if (!vertices) return
  const box = bounds(vertices)
  const normalized: Vertices = (visit) =>
    vertices((x, y, z) => visit((x - box.x) * box.scale, (y - box.y) * box.scale, (z - box.z) * box.scale))

  // The lower envelope caps the search at 49 × 49 samples even for a multi-million vertex GLB.
  const grid: Vec3[] = []
  normalized((x, y, z) => {
    const cell = Math.round((x + 1) * 24) + 49 * Math.round((z + 1) * 24)
    const point = grid[cell]
    if (!point) grid[cell] = [x, y, z]
    else if (y < point[1]) {
      point[0] = x
      point[1] = y
      point[2] = z
    }
  })
  const points = grid.filter(Boolean)
  const plane = basePlane(points)
  if (!plane) return
  const { pitch, roll, sx, cx, sz, cz } = plane
  const rotated =
    (visit: Visit): Visit =>
    (x, y, z) => {
      const h = sz * x + cz * y
      visit(cz * x - sz * y, cx * h - sx * z, sx * h + cx * z)
    }
  // Ground the actual lowest vertex, not the sampled plane or a corner of the old bounding box.
  const base = bounds((visit) => normalized(rotated(visit)))
  const supported = [false, false, false, false]
  const contact = rotated((x, y, z) => {
    // Require a broad base around the center in all four quadrants, not a toe, point, or diagonal edge.
    if (y - base.y < 0.025 && Math.abs(x - base.x) > 0.18 && Math.abs(z - base.z) > 0.18)
      supported[(x > base.x ? 1 : 0) + (z > base.z ? 2 : 0)] = true
  })
  for (const p of points) contact(...p)
  if (supported.every(Boolean)) return { position: [-base.x, -base.y, -base.z], rotation: [pitch, 0, roll] }
}
