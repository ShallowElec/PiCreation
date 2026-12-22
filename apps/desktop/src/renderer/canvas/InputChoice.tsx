import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import {
  connectBlocker,
  inputEdges,
  modelBlocker,
  modelInputs,
  PROMPT,
  readImage,
  replacedLine,
  type Socket,
} from '@picreation/kernel/shared/image'
import { useRef, useState, type RefObject } from 'react'
import type { Draft } from '../actions'
import { place, Popover } from '../popover'
import type { Store } from '../store'
import { toast } from '../toast'
import { toScreen, type Point, type Rect } from './camera'
import { DRAFT, withDraft } from './hooks/useDraft'
import type { View } from './view'

interface Drop {
  node: string
  zone: Socket
  choose?: boolean | undefined
  from?: string
  rewire?: string | undefined
  count?: number
}

interface Option {
  role: Socket
  name: string
  blocked: string | null
  replace: string | undefined
}

/** A multi-file drop must fit as a whole. Checking each file on its own would let the last file replace the others. */
export function inputOptions(doc: ProjectDocument, backend: BackendInfo, drop: Drop): Option[] {
  const { node, zone, choose, from, rewire, count = 1 } = drop
  const recipe = readImage(doc.nodes[node])?.recipe
  if (!recipe) return []
  const spec = modelInputs(backend, recipe.model, recipe.output)
  const targets =
    zone === PROMPT ? [{ role: PROMPT, name: '提示词片段', max: 1 } as const] : spec.images.filter((i) => choose || i.role === zone)
  return targets.map(({ role, name, max }) => {
    const replace = replacedLine(doc, node, role, rewire)?.id
    let blocked = connectBlocker(doc, from ?? null, node, role, backend, rewire)
    if (!blocked && count > 1 && role !== PROMPT) {
      const kept = inputEdges(doc, node)
        .filter((i) => i.edge.id !== replace)
        .map((i) => i.role)
      blocked =
        max !== undefined && count > max
          ? `最多添加 ${max} 张${name}`
          : modelBlocker(backend, recipe.model, [...kept, ...Array.from({ length: count }, () => role)])
    }
    return { role, name: replace ? '替换' + name : name, replace, blocked }
  })
}

interface Choice {
  at: Point
  options: Option[]
  accept(option: Option): void
}

/** Lines, picked pictures and dropped files use the same choice and replacement confirmation. */
export function useInputChoice(store: Store, view: View, draft: RefObject<Draft | null>, rectOf: (id: string) => Rect | null) {
  const [pending, setPending] = useState<Choice | null>(null)
  const request = (drop: Drop, apply: (role: Socket) => void) => {
    const rect = rectOf(drop.node)
    if (!rect) return
    const snapshot = draft.current
    const choices = () => {
      const { doc, backend } = store.state
      const current = draft.current
      if (drop.node === DRAFT && (!current || current.at !== snapshot?.at)) return []
      return inputOptions(drop.node === DRAFT && current ? withDraft(doc, current) : doc, backend, drop)
    }
    const options = choices()
    if (!options.some((o) => !o.blocked)) return toast(options[0]?.blocked ?? '当前模型不支持图片输入')
    const only = options[0]
    if (only && options.length === 1 && !only.replace) return apply(only.role)
    const at = toScreen(view.camera, { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 })
    setPending({
      at,
      options,
      accept: (option) => {
        setPending(null)
        const now = choices().find((o) => o.role === option.role)
        if (!now || now.name !== option.name || now.replace !== option.replace) return toast('输入已更改，请重新选择')
        if (now.blocked) return toast(now.blocked)
        apply(option.role)
      },
    })
  }
  return { request, menu: pending && <InputMenu choice={pending} close={() => setPending(null)} /> }
}

function InputMenu({ choice, close }: { choice: Choice; close: () => void }) {
  const anchor = useRef<HTMLSpanElement>(null)
  return (
    <>
      <span ref={anchor} style={{ position: 'absolute', left: choice.at.x, top: choice.at.y }} />
      <Popover anchor={anchor} where={(a, s, v) => place(a, s, v, 'below', 'center', 0)} className="menu" role="menu" close={close}>
        {choice.options.map((o) => (
          <button
            className="menu-item"
            role="menuitem"
            key={o.role}
            disabled={!!o.blocked}
            data-tip={o.blocked ?? undefined}
            onClick={() => choice.accept(o)}
          >
            {o.name}
          </button>
        ))}
        <hr />
        <button className="menu-item" role="menuitem" onClick={close}>
          取消
        </button>
      </Popover>
    </>
  )
}
