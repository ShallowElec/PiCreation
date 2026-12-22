/**
 * The tag in the middle of a line: what the line does, in the role's colour, and how strongly when that can be set.
 * Opened, it changes the role, sets the strength, or takes the line away; a text's line, which has no role to change
 * to, sets where its words go in the picture's prompt instead. On a page that may not edit it only says what the line
 * does. Its role tag and role menu are also each input's in the inspector.
 */
import { memo, type CSSProperties } from 'react'
import {
  inputEdges,
  inputSlot,
  modelInputs,
  PROMPT,
  readImage,
  sockets,
  storedTextMode,
  type Role,
  type Socket,
} from '@picreation/kernel/shared/image'
import { readText, TEXT_MODES, type TextMode } from '@picreation/kernel/shared/text'
import * as act from '../actions'
import { roleHue } from '@picreation/kernel/shared/roles'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Chip, Field, MenuItem, Slider } from './controls'
import { joinName, portName, portNote, templateJoin } from './wires'

const fixed2 = (v: number) => v.toFixed(2)

/** An old line shows as 替换 but has no stored mode. Picking 替换 explicitly enables {prompt} on that line. */
export function JoinItems({ mode, pick, close }: { mode: TextMode | undefined; pick(mode: TextMode): void; close(): void }) {
  return TEXT_MODES.map((m) => (
    <MenuItem
      key={m}
      picked={m === (mode ?? 'replace')}
      onPick={() => {
        if (m !== mode) pick(m)
        close()
      }}
    >
      {joinName[m]}
    </MenuItem>
  ))
}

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

/** The model-specific names and safe targets for changing one input wire's role. */
export function inputRoleChoices(store: Store, edge: string, to: string, role: Role, roles: readonly Role[]) {
  const doc = store.state.doc
  const backend = store.state.backend
  const recipe = readImage(doc.nodes[to])?.recipe
  const spec = recipe ? modelInputs(backend, recipe.model, recipe.output) : null
  const slotOf = (candidate: Role) => (recipe && spec ? inputSlot(backend, recipe.model, spec, candidate) : undefined)
  const current = slotOf(role)
  // A legacy alias that still reaches the model's one input is shown under that input's one name. An alias that no
  // longer reaches anything stays as a choice, so the person can repair the preserved line.
  const choices = current ? [...roles] : [...new Set([...roles, role])]
  return choices.map((candidate) => {
    const slot = slotOf(candidate)
    const same = candidate === role || (!!slot && slot.role === current?.role)
    const occupied =
      slot?.max === 1 &&
      inputEdges(doc, to).some(({ edge: other, role: otherRole }) => other.id !== edge && slotOf(otherRole)?.role === slot.role)
    const name = slot?.name ?? portName[candidate]
    return {
      role: candidate,
      name,
      note: candidate === 'init' && name === '原图' ? '按指令编辑这张图' : portNote[candidate],
      picked: same,
      taken: occupied ? `${name}已连接` : undefined,
      hue: slot?.role ?? candidate,
    }
  })
}

/** The usable roles of a picture, plus its legacy role when a model change made that edge invalid. */
export function RoleItems({
  store,
  edge,
  to,
  role,
  roles,
  close,
}: {
  store: Store
  edge: string
  to: string
  role: Role
  roles: readonly Role[]
  close(): void
}) {
  return inputRoleChoices(store, edge, to, role, roles).map(({ role: candidate, name, note, picked, taken, hue }) => (
    <MenuItem
      key={candidate}
      picked={picked}
      taken={taken}
      onPick={() => {
        if (!picked) void act.rewire(store, edge, to, candidate)
        close()
      }}
    >
      <span>
        <span className="role-dot" style={hueOf(hue)} />
        {name}
      </span>
      <span className="quiet-inline">{note}</span>
    </MenuItem>
  ))
}

/** `x` and `y` are where the tag sits in the world; as plain numbers, a render of the lines leaves an unmoved tag alone. */
export const EdgeChip = memo(function EdgeChip({ store, id, x, y }: { store: Store; id: string; x: number; y: number }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const keyOf = useKeyOf(store)
  // Read from the document, which a change of the wire's role renders: the wire keeps its id.
  const edge = doc.edges[id]
  const role = sockets.find((r) => r === edge?.to.port)
  if (!edge || !role) return null
  const to = edge.to.node
  const recipe = readImage(doc.nodes[to])?.recipe
  const inputs = recipe ? modelInputs(backend, recipe.model, recipe.output) : null
  const slot = recipe && inputs && role !== PROMPT ? inputSlot(backend, recipe.model, inputs, role) : undefined
  const mode = storedTextMode(doc.nodes[to])
  const template = role === PROMPT && templateJoin(mode, readText(doc.nodes[edge.from.node])?.text)
  const strength =
    !recipe || (role === 'init' && !inputs?.strength)
      ? undefined
      : role === 'init'
        ? recipe.strength
        : role === 'control'
          ? recipe.control.strength
          : undefined
  const set = (value: number) =>
    recipe && void act.setRecipe(store, to, role === 'init' ? { strength: value } : { control: { ...recipe.control, strength: value } })
  const label = (
    <>
      {slot?.name ?? portName[role]}
      {strength !== undefined && <span className="edge-strength">{fixed2(strength)}</span>}
    </>
  )
  // A text's line says where its words go, which is what it does; a picture's says its role's meaning.
  const meaning =
    role === PROMPT
      ? template || joinName[mode ?? 'replace']
      : role === 'init' && slot?.name === '原图'
        ? '按指令编辑这张图'
        : portNote[role]
  const style = { left: x, top: y, ...hueOf(slot?.role ?? role) }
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
            {template ? (
              <div className="menu-field">{template}</div>
            ) : role === PROMPT ? (
              <JoinItems mode={mode} pick={(m) => void act.joinText(to, m)} close={close} />
            ) : (
              <RoleItems
                store={store}
                edge={id}
                to={to}
                role={role}
                roles={inputs?.images.map((input) => input.role) ?? []}
                close={close}
              />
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
