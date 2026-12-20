/**
 * The tag in the middle of a line: what the line does, in the role's colour, and how strongly when that can be set.
 * Opened, it changes the role, sets the strength, or takes the line away; a text's line, which has no role to change
 * to, sets where its words go in the picture's prompt instead. On a page that may not edit it only says what the line
 * does. Its role tag and role menu are also each input's in the inspector.
 */
import { memo, type CSSProperties } from 'react'
import { PROMPT, readImage, rolesFor, sockets, storedTextMode, textModeOf, type Role, type Socket } from '@picreation/kernel/shared/image'
import { TEXT_MODES } from '@picreation/kernel/shared/text'
import type { MediaKind } from '@picreation/plugin-api'
import * as act from '../actions'
import { roleHue } from '@picreation/kernel/shared/roles'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Chip, Field, MenuItem, Slider } from './controls'
import { joinName, portName, portNote } from './wires'

const fixed2 = (v: number) => v.toFixed(2)

/** What the two ends of 重绘幅度 do, under its track: the words people look for, not 0 and 1. */
export const DenoiseEnds = () => (
  <span className="slider-ends" aria-hidden="true">
    <span>更像原图</span>
    <span>更自由</span>
  </span>
)

/** The colour a role is drawn in, for an element whose styles read `--hue`. */
export const hueOf = (role: Socket) => ({ '--hue': roleHue[role] }) as CSSProperties

/** A role as a tag in its colour: its dot and its name. */
export const RoleTag = ({ role }: { role: Socket }) => (
  <span className="role-tag" style={hueOf(role)}>
    <span className="role-dot" />
    {portName[role]}
  </span>
)

/** The roles a picture making `output` takes an input in, to move line `edge` into `to`'s role picked, each with what it does there. */
export function RoleItems({
  store,
  edge,
  to,
  role,
  output,
  close,
}: {
  store: Store
  edge: string
  to: string
  role: Role
  output: MediaKind
  close(): void
}) {
  return rolesFor(output).map((r) => (
    <MenuItem
      key={r}
      picked={r === role}
      onPick={() => {
        if (r !== role) void act.rewire(store, edge, to, r)
        close()
      }}
    >
      <span>
        <span className="role-dot" style={hueOf(r)} />
        {portName[r]}
      </span>
      <span className="quiet-inline">{portNote[r]}</span>
    </MenuItem>
  ))
}

/** `x` and `y` are where the tag sits in the world; as plain numbers, a render of the lines leaves an unmoved tag alone. */
export const EdgeChip = memo(function EdgeChip({ store, id, x, y }: { store: Store; id: string; x: number; y: number }) {
  const doc = useStore(store, (s) => s.doc)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const keyOf = useKeyOf(store)
  // Read from the document, which a change of the wire's role renders: the wire keeps its id.
  const edge = doc.edges[id]
  const role = sockets.find((r) => r === edge?.to.port)
  if (!edge || !role) return null
  const to = edge.to.node
  const recipe = readImage(doc.nodes[to])?.recipe
  const mode = textModeOf(doc.nodes[to])
  const strength = !recipe ? undefined : role === 'init' ? recipe.strength : role === 'control' ? recipe.control.strength : undefined
  const set = (value: number) =>
    recipe && void act.setRecipe(store, to, role === 'init' ? { strength: value } : { control: { ...recipe.control, strength: value } })
  const label = (
    <>
      {portName[role]}
      {strength !== undefined && <span className="edge-strength">{fixed2(strength)}</span>}
    </>
  )
  // A text's line says where its words go, which is what it does; a picture's says its role's meaning.
  const meaning = role === PROMPT ? joinName[mode] : portNote[role]
  const style = { left: x, top: y, ...hueOf(role) }
  if (!mayEdit)
    return (
      <span className="edge-chip" data-chip={id} style={style}>
        <span className="chip" data-tip={meaning}>
          {label}
        </span>
      </span>
    )
  return (
    <span className="edge-chip" data-chip={id} style={style}>
      <Chip label={label} title={meaning} menuClass="edge-menu">
        {(close) => (
          <>
            {role === PROMPT ? (
              TEXT_MODES.map((m) => (
                <MenuItem
                  key={m}
                  picked={m === mode}
                  onPick={() => {
                    // A line drawn before lines chose shows as 替换 but stores none, which keeps `{prompt}` in the words
                    // as they stand; picking 替换 stores it, as the wire's right-click menu does.
                    if (m !== storedTextMode(doc.nodes[to])) void act.joinText(to, m)
                    close()
                  }}
                >
                  {joinName[m]}
                </MenuItem>
              ))
            ) : (
              <RoleItems store={store} edge={id} to={to} role={role} output={recipe?.output ?? 'image'} close={close} />
            )}
            {strength !== undefined && (
              <div className="menu-field">
                <Field label={role === 'init' ? '重绘幅度' : '构图权重'}>
                  <Slider value={strength} min={0} max={role === 'init' ? 1 : 2} step={0.05} format={fixed2} onCommit={set} />
                </Field>
                {role === 'init' && <DenoiseEnds />}
              </div>
            )}
            <hr />
            <MenuItem
              picked={false}
              onPick={() => {
                void act.disconnect(store, id)
                close()
              }}
            >
              断开
              {/* The key as bound now, as the wire's right-click menu says it. */}
              <span className="quiet-inline">{keyOf('remove')}</span>
            </MenuItem>
          </>
        )}
      </Chip>
    </span>
  )
})
