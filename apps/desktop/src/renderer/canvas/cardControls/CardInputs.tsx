import type { MediaKind } from '@picreation/plugin-api'
import { thumbUrl, type BackendInfo } from '@picreation/kernel/shared/api'
import {
  inputIssue,
  inputSlot,
  modelBlocker,
  modelInputs,
  PROMPT,
  type CastMember,
  type Recipe,
  type Role,
  type Socket,
} from '@picreation/kernel/shared/image'
import { roleHue } from '@picreation/kernel/shared/roles'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { kindName } from '../../film/shotSettings'
import { Alert, ChevronDown, Close, Picture, Plus, Text as TextGlyph } from '../../icons'
import { useStore, type Store } from '../../store'
import { portName } from '../wires'

/** How many references the model of `recipe` takes, where it says; what `castLack` is told. */
export const mostReferences = (backend: BackendInfo, { model, output }: Pick<Recipe, 'model' | 'output'>): number | undefined =>
  modelInputs(backend, model, output).images.find(({ role }) => role === 'reference')?.max

/**
 * Why not all of setting `one` goes along with its card, whose model takes `most` references: a badge, and its tip; null
 * where it does. In part is no warning.
 */
export function castLack(one: CastMember, most: number | undefined): { badge: string; tip: string; tone?: 'warn' } | null {
  if (one.lacks === 'unsupported') return { badge: '不支持', tip: '不支持：这个模型不支持参考图', tone: 'warn' }
  if (one.lacks === 'full')
    return one.sent.length
      ? { badge: `${one.sent.length}/${one.pictures.length}`, tip: `参考图已满，「${one.name}」带上主图起 ${one.sent.length} 张` }
      : { badge: '超上限', tip: `超上限：不带${one.name}的图${most === undefined ? '' : `，参考图最多 ${most} 张`}`, tone: 'warn' }
  return one.pictures.length || one.kind === 'world' ? null : { badge: '缺图', tip: `「${one.name}」还没有参考图` }
}

/** That a card goes by an older version of setting `name`, and the way on to the one it is at. */
export const OlderVersion = ({ name, update }: { name: string; update: (() => void) | undefined }) => (
  <button
    type="button"
    className="cast-older"
    disabled={!update}
    aria-label={`更新「${name}」`}
    data-tip={update ? `旧版：更新「${name}」` : undefined}
    onClick={update}
  >
    旧版
  </button>
)

/** Who setting `one` of a card is, and that what it is to be without goes nowhere where the model takes no such words. */
export const castTip = (one: CastMember, takesNegative: boolean): string =>
  one.avoid.trim() && !takesNegative ? `不支持反向提示词：不带「${one.name}」的避免项` : `${kindName[one.kind]}：${one.name}`

/** One picture connected into a card (formal or draft), in document order. */
export interface LinkedInput {
  key: string
  role: Role
  from: string
  name: string
  still: string | undefined
  empty: boolean
  remove?: () => void
}

/**
 * Whether `CardInputs` has only its way to add one to show: nothing goes in yet, and nothing has to. That needs no row
 * of its own, and stands among the card's chips.
 */
export const addsOnly = (
  backend: BackendInfo,
  { model, output }: Pick<Recipe, 'model' | 'output'>,
  goingIn: { linked: readonly LinkedInput[]; cast: readonly CastMember[]; hasPromptLink: boolean },
): boolean =>
  !goingIn.linked.length &&
  !goingIn.cast.length &&
  !goingIn.hasPromptLink &&
  modelInputs(backend, model, output).images.every(({ min }) => min === 0)

/**
 * The card's media inputs row, shared by PictureCard and DraftCard: thumbnails and role names of connected pictures
 * (preserving order, flagging incompatible/over-limit/empty sources), always-visible placeholders for missing required
 * inputs (e.g. ＋ 首帧 / ＋ 原图), and in `expanded` (selected or draft) clickable optional input entries—one direct
 * button when a single use is available, or an in-card expandable menu (kept inside `[data-node]` so `[data-port-in]`
 * clicks bubble to the canvas port popover) when several uses apply. The settings of its shot (`cast`) follow the connected
 * pictures, by name and kind; `takeOff` takes one off this card.
 */
export function CardInputs({
  store,
  model,
  output,
  linked,
  cast,
  takeOff,
  update,
  takesNegative,
  hasPromptLink,
  expanded,
  mayEdit,
  onFixModel,
}: {
  store: Store
  model: string
  output: MediaKind
  linked: readonly LinkedInput[]
  cast: readonly CastMember[]
  takeOff(entityId: string): void
  /** Has the card go by the version a setting is at. */
  update?: (entityId: string) => void
  takesNegative: boolean
  hasPromptLink: boolean
  expanded: boolean
  mayEdit: boolean
  onFixModel?: () => void
}) {
  const backend = useStore(store, (s) => s.backend)
  const [menuOpen, setMenuOpen] = useState(false)
  const pickerRef = useRef<HTMLSpanElement>(null)
  /** The card's open part scrolls, in a window too short for it, and the menu with it. */
  const [within, setWithin] = useState(false)
  useEffect(() => {
    if (!expanded) setMenuOpen(false)
  }, [expanded])
  useEffect(() => {
    if (!menuOpen) return
    if (within) pickerRef.current?.lastElementChild?.scrollIntoView({ block: 'nearest' })
    const down = (e: PointerEvent) => {
      if (!pickerRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [menuOpen, within])

  const knownModel = backend.models.some((m) => m.id === model)
  const spec = modelInputs(backend, model, output)
  const sent = cast.flatMap((one) => one.adds.map(() => 'reference' as const))
  const roles: Socket[] = [...linked.map((i) => i.role), ...sent, ...(hasPromptLink ? ([PROMPT] as const) : [])]
  const issue = knownModel ? inputIssue(backend, model, output, roles) : null

  // Count per declared slot (including legacy aliases) and annotate each linked item in original order.
  const slotTotals = new Map<Role, number>()
  const items = linked.map((item, index) => {
    const slot = knownModel ? inputSlot(backend, model, spec, item.role) : undefined
    const seen = slot ? (slotTotals.get(slot.role) ?? 0) : 0
    if (slot) slotTotals.set(slot.role, seen + 1)
    const label = slot?.name ?? portName[item.role]
    let bad: string | null = null
    let reason: string | null = null
    if (knownModel) {
      if (!slot) {
        bad = '不支持'
        reason = modelBlocker(backend, model, [item.role]) ?? `当前模型不支持${portName[item.role]}`
      } else if (slot.max !== undefined && seen >= slot.max) {
        bad = '超上限'
        reason = `最多添加 ${slot.max} 张${slot.name}`
      } else if (spec.maxImages !== undefined && index >= spec.maxImages) {
        bad = '超上限'
        reason = `最多添加 ${spec.maxImages} 张图片`
      }
    }
    if (!bad && item.empty) {
      bad = '无图'
      reason = `输入「${item.name}」还没有图片`
    }
    return { item, slot, label, bad, reason }
  })

  const hasLast = linked.some((i) => i.role === 'last')
  const required = knownModel
    ? spec.images
        .map((img) => {
          const along = inputSlot(backend, model, spec, 'reference') === img ? sent.length : 0
          const count = (slotTotals.get(img.role) ?? 0) + along
          const min = img.role === 'first' && hasLast ? Math.max(img.min, 1) : img.min
          return { img, count, missing: Math.max(0, min - count) }
        })
        .filter((x) => x.missing > 0)
    : []
  const requiredRoles = new Set(required.map((x) => x.img.role))
  const totalFull = spec.maxImages !== undefined && linked.length >= spec.maxImages
  const optional =
    knownModel && expanded && mayEdit && !totalFull
      ? spec.images.filter((img) => {
          if (requiredRoles.has(img.role)) return false
          const count = slotTotals.get(img.role) ?? 0
          return img.max === undefined || count < img.max
        })
      : []

  // Show the issue banner for real conflicts (unsupported, over-limit, or unsupported prompt); missing required slots
  // already show the button of their own for what is required.
  const hasConflict = items.some((x) => x.bad === '不支持' || x.bad === '超上限') || (knownModel && !spec.prompt && hasPromptLink)
  const unsupported = expanded && cast.some((one) => one.lacks === 'unsupported')
  const conflictText = (hasConflict && issue) || (unsupported ? '这个模型不支持参考图' : null)

  if (!items.length && !cast.length && !required.length && !optional.length && !conflictText) return null

  return (
    <div className="card2d-inputs">
      {(items.length > 0 || cast.length > 0 || required.length > 0 || optional.length > 0) && (
        <div className="card2d-inputs-row">
          {items.map(({ item, label, bad, reason }) => (
            <span
              key={item.key}
              className={`card2d-input-chip${bad ? ' warn' : ''}`}
              style={{ '--hue': roleHue[item.role] } as CSSProperties}
              data-tip={reason ?? `${label}：${item.name}`}
            >
              {item.still ? (
                <img className="card2d-input-thumb" src={thumbUrl(item.still)} alt={item.name} draggable={false} />
              ) : (
                <span className="card2d-input-thumb empty" aria-hidden="true">
                  <Picture />
                </span>
              )}
              <span className="role-dot" />
              <span className="card2d-input-role">{label}</span>
              {bad && <span className="card2d-input-bad">{bad}</span>}
              {mayEdit && item.remove && (
                <button
                  type="button"
                  className="card2d-input-remove"
                  aria-label={`断开「${item.name}」`}
                  data-tip={`断开「${item.name}」`}
                  onClick={item.remove}
                >
                  <Close />
                </button>
              )}
            </span>
          ))}
          {cast.map((one) => {
            const lack = castLack(one, mostReferences(backend, { model, output }))
            const [still] = one.pictures
            return (
              <span
                key={one.entityId}
                className={`card2d-input-chip cast${lack?.tone ? ' warn' : ''}`}
                data-tip={lack?.tip ?? castTip(one, takesNegative)}
              >
                {still ? (
                  <img className="card2d-input-thumb" src={thumbUrl(still)} alt={one.name} draggable={false} />
                ) : (
                  <span className="card2d-input-thumb empty" aria-hidden="true">
                    <TextGlyph />
                  </span>
                )}
                <span className="card2d-input-name">{one.name}</span>
                <small>{kindName[one.kind]}</small>
                {!lack && one.pictures.length > 1 && <small>{one.pictures.length} 张</small>}
                {lack && <span className="card2d-input-bad">{lack.badge}</span>}
                {one.older && <OlderVersion name={one.name} update={mayEdit && update ? () => update(one.entityId) : undefined} />}
                {mayEdit && (
                  <button
                    type="button"
                    className="card2d-input-remove"
                    aria-label={`去掉「${one.name}」`}
                    data-tip={`去掉「${one.name}」`}
                    onClick={() => takeOff(one.entityId)}
                  >
                    <Close />
                  </button>
                )}
              </span>
            )
          })}
          {required.map(({ img, missing }) => (
            <button
              key={`req-${img.role}`}
              type="button"
              className="card2d-input-add required"
              style={{ '--hue': roleHue[img.role] } as CSSProperties}
              data-port-in={img.role}
              disabled={!mayEdit}
              aria-label={`添加${img.name}`}
              data-tip={`必选：请添加${img.name}`}
            >
              <Plus />
              <span>{missing > 1 ? `${img.name}（缺 ${missing}）` : img.name}</span>
            </button>
          ))}
          {optional.length === 1 &&
            optional[0] &&
            (() => {
              const only = optional[0]
              const count = slotTotals.get(only.role) ?? 0
              const cap = only.max !== undefined ? `（${count}/${only.max}）` : ''
              return (
                <button
                  type="button"
                  className="card2d-input-add"
                  style={{ '--hue': roleHue[only.role] } as CSSProperties}
                  data-port-in={only.role}
                  aria-label={`添加${only.name}`}
                  data-tip={`添加${only.name}${cap}`}
                >
                  <Plus />
                  <span>{only.name}</span>
                  {only.max !== undefined && count > 0 && <small>{`${count}/${only.max}`}</small>}
                </button>
              )
            })()}
          {optional.length > 1 && (
            <span className="card2d-input-picker" ref={pickerRef}>
              <button
                type="button"
                className="card2d-input-add"
                aria-expanded={menuOpen}
                aria-label="添加输入"
                data-tip={`添加输入：${optional.map((o) => o.name).join('、')}`}
                onClick={(e) => {
                  const part = e.currentTarget.closest('.card2d-body[data-prompt]')
                  setWithin(!!part && part.scrollHeight > part.clientHeight)
                  setMenuOpen((o) => !o)
                }}
              >
                <Plus />
                <span>添加输入</span>
                <ChevronDown />
              </button>
              {menuOpen && (
                <div className={`card2d-input-menu${within ? ' within' : ''}`} role="menu" aria-label="选择输入用途">
                  {optional.map((img) => {
                    const count = slotTotals.get(img.role) ?? 0
                    return (
                      <button
                        key={img.role}
                        type="button"
                        role="menuitem"
                        className="card2d-input-option"
                        style={{ '--hue': roleHue[img.role] } as CSSProperties}
                        data-port-in={img.role}
                        onClick={() => setMenuOpen(false)}
                      >
                        <span className="role-dot" />
                        <span>{img.name}</span>
                        {img.max !== undefined && <small>{`${count}/${img.max}`}</small>}
                      </button>
                    )
                  })}
                </div>
              )}
            </span>
          )}
        </div>
      )}
      {conflictText && (
        <div className="card2d-input-issue" role="status">
          <Alert />
          <span>{conflictText}</span>
          {onFixModel && mayEdit && (
            <button type="button" className="link" onClick={onFixModel}>
              换模型
            </button>
          )}
        </div>
      )}
    </div>
  )
}
