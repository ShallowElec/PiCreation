import type { ProjectDocument } from '@picreation/core'
import { roles, type Role } from '@picreation/kernel/shared/image'
import type { Draft } from '../../actions'
import { roleHue } from '@picreation/kernel/shared/roles'
import type { Store } from '../../store'
import type { Point, Rect } from '../camera'
import { EdgeChip } from '../EdgeChip'
import { edgeBox, edgeEnd, edgeMiddle, edgePath, intersects } from '../geometry'
import { isFar, lodOf } from '../lod'

/** Below this zoom the tags on lines show only for selected pictures and lines, so a far view stays quiet. */
const CHIPS_FROM = 0.35

/** A line as drawn: a real one between two pictures, or one that will feed the picture being drafted. */
export interface Line {
  id: string
  from: string
  to: string
  a: Rect
  b: Rect
  /** What the line is drawn between: `from` and `to`, or the folded frames they are in. */
  ends: readonly [string, string]
  role: Role
  real: boolean
}

/** A line being drawn from picture `from`; with `rewire`, an existing line whose end was picked up. */
interface Drawing {
  from: string
  at: Point
  target: string | null
  zone: Role
  rewire?: string
}

/**
 * The lines to draw: the document's, and the ones into the draft. A line to a picture in a folded frame ends at the
 * frame; a line within one is not drawn.
 */
export function lines(
  doc: ProjectDocument,
  hidden: ReadonlyMap<string, string>,
  rectOf: (id: string) => Rect | null,
  draft: Draft | null,
  ghost: Rect | null,
): Line[] {
  return [
    ...Object.values(doc.edges).flatMap((edge) => {
      if (hidden.has(edge.from.node) && hidden.get(edge.from.node) === hidden.get(edge.to.node)) return []
      const ends = [hidden.get(edge.from.node) ?? edge.from.node, hidden.get(edge.to.node) ?? edge.to.node] as const
      const a = rectOf(ends[0])
      const b = rectOf(ends[1])
      const role = roles.find((r) => r === edge.to.port)
      return a && b && role ? [{ id: edge.id, from: edge.from.node, to: edge.to.node, a, b, ends, role, real: true }] : []
    }),
    ...(draft && ghost
      ? draft.inputs.flatMap((input) => {
          const a = rectOf(input.from)
          return a
            ? [
                {
                  id: `draft-${input.from}`,
                  from: input.from,
                  to: '',
                  a,
                  b: ghost,
                  ends: [input.from, ''] as const,
                  role: input.role,
                  real: false,
                },
              ]
            : []
        })
      : []),
  ]
}

/**
 * The lines under the pictures, the line being drawn, and the tags in their middles. Only lines that pass through
 * `near`, the part of the world in view and round it, are drawn: zoomed in, the lines' layer is then about the size of
 * what is in view rather than of the whole board, and the flow of lines nobody can see costs nothing.
 */
export function EdgesLayer({
  store,
  edges,
  link,
  rectOf,
  edgeSelected,
  selected,
  zoom,
  depth,
  near,
}: {
  store: Store
  edges: readonly Line[]
  link: Drawing | null
  rectOf(id: string): Rect | null
  edgeSelected: string | null
  selected: ReadonlySet<string>
  zoom: number
  /** A picture is open in depth. */
  depth: boolean
  near: Rect
}) {
  const linkFrom = link ? rectOf(link.from) : null
  const linkTo = link?.target ? rectOf(link.target) : null
  // Between two pictures too small to tell apart, a line only says that they are linked: its tag could not be read, and
  // its flow would keep animating across a view the user is only looking over.
  const far = (e: Line) => isFar(lodOf(e.a.w * zoom, selected.has(e.from))) && isFar(lodOf(e.b.w * zoom, selected.has(e.to)))
  const shown = edges.filter((e) => intersects(edgeBox(e.a, e.b, e.role), near))
  return (
    <>
      <svg className="edges" width="1" height="1" aria-hidden="true">
        {shown.map((e) => {
          const { id, a, b, role, real } = e
          const d = edgePath(a, b, role)
          return (
            <g
              key={id}
              data-edge={real ? id : undefined}
              style={{ '--hue': roleHue[role] } as React.CSSProperties}
              className={`${edgeSelected === id ? 'selected' : ''}${real ? '' : ' pending'}${link?.rewire === id ? ' moving' : ''}`}
            >
              {real && <path className="hit" d={d} />}
              <path className="line" d={d} />
              {!far(e) && <path className="flow" d={d} />}
            </g>
          )
        })}
        {link && linkFrom && (
          <path
            className="line preview"
            style={linkTo ? ({ '--hue': roleHue[link.zone] } as React.CSSProperties) : undefined}
            d={edgePath(linkFrom, linkTo ?? link.at, linkTo ? link.zone : undefined)}
          />
        )}
      </svg>
      {!depth &&
        shown
          .filter(
            (e) =>
              e.real &&
              link?.rewire !== e.id &&
              (edgeSelected === e.id || (!far(e) && (zoom >= CHIPS_FROM || selected.has(e.from) || selected.has(e.to)))),
          )
          .map(({ id, a, b, role, to }) => {
            const at = edgeMiddle(a, b, role)
            return <EdgeChip key={id} store={store} id={id} role={role} to={to} x={at.x} y={at.y} />
          })}
    </>
  )
}

/**
 * The ends of the lines, drawn above the pictures so the end of a line on a picture's edge can be picked up rather than
 * the picture.
 */
export function EdgeEnds({ edges, link, depth }: { edges: readonly Line[]; link: Drawing | null; depth: boolean }) {
  if (depth) return null
  return (
    <svg className="edges ends" width="1" height="1" aria-hidden="true">
      {edges.map(({ id, b, role, real }) =>
        real && link?.rewire !== id ? (
          <circle
            key={id}
            className="end"
            data-edge-end={id}
            style={{ '--hue': roleHue[role] } as React.CSSProperties}
            cx={edgeEnd(b, role).x}
            cy={edgeEnd(b, role).y}
          />
        ) : null,
      )}
    </svg>
  )
}
