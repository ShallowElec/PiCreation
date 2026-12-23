import { useState, type KeyboardEvent } from 'react'
import * as act from '../../actions'
import { Close, IconButton, Lock, Pencil } from '../../icons'
import { chordOf, chordText, holderOf, numbered, sameChord, type KeyBinding } from '../../keymap'
import { MOD } from '../../labels'
import { EVERY_CONTEXT, useKeymap } from '../../registry'
import { holds, useStore, type Store } from '../../store'
import { SearchField } from '../../ui/inputs'
import { Group, Row } from './primitives'

interface Shortcut {
  label: string
  group: string
  /** Each alternative as it is shown, one key cap each. */
  keys: readonly string[]
  /** What the pointer or the trackpad does for it, as words, not key caps. */
  gestures?: readonly string[]
  /** The binding the row shows, which the user may give a chord of their own; none for a gesture. */
  binding?: KeyBinding
}

const MAC = MOD === '⌘'

/**
 * What the page lists besides the key table: pointer gestures, Space-pan and the clipboard, whose keys are the system's
 * copy, cut and paste events rather than bindings of the canvas, and buttons that do what a key does. Each goes under
 * the table's group of the same name, after its keys; one with a key's label joins that key's row.
 */
const GESTURES: Shortcut[] = [
  { label: '新建图片', group: '画布', keys: [], gestures: ['双击空白处'] },
  { label: '平移画布', group: '画布', keys: [], gestures: ['右键或中键拖动', '空格 + 拖动', '双指滑动'] },
  { label: '缩放画布', group: '画布', keys: [], gestures: ['鼠标滚轮', '双指捏合'] },
  { label: '后退', group: '画布', keys: [], gestures: ['鼠标后退键'] },
  { label: '前进', group: '画布', keys: [], gestures: ['鼠标前进键'] },
  { label: '连接或派生图片', group: '图片', keys: [], gestures: ['从图片右侧的连接点拖出'] },
  { label: '编辑图片', group: '图片', keys: [], gestures: ['双击卡片上画面以外的区域'] },
  { label: '复制所选图片', group: '图片', keys: [`${MOD}C`] },
  { label: '剪切所选图片', group: '图片', keys: [`${MOD}X`] },
  { label: '粘贴图片、图片链接或文字', group: '图片', keys: [`${MOD}V`] },
  { label: '将图片拖出到其他应用', group: '图片', keys: [], gestures: [`${MAC ? '⌥' : 'Alt'} + 拖动图片`] },
  { label: '聚焦所选图片', group: '聚焦', keys: [], gestures: ['双击卡片上的画面'] },
  { label: '翻看较早的结果', group: '聚焦', keys: [], gestures: ['滚轮'] },
  { label: '打开输入的图片', group: '聚焦', keys: [], gestures: ['双击左侧的输入'] },
  { label: '调整步骤顺序', group: '编辑', keys: [], gestures: ['拖动编辑步骤'] },
  { label: '对比编辑前后', group: '编辑', keys: [], gestures: ['点按或按住「对比」按钮'] },
  { label: '从蒙版中去掉', group: '编辑', keys: [], gestures: [`按住 ${MAC ? '⌥' : 'Alt'} 涂抹、圈出或点选`] },
  { label: '从当前项目缩小到所有项目', group: '项目', keys: [], gestures: ['缩到最小后继续缩小'] },
  { label: '新建项目', group: '项目', keys: [], gestures: ['在所有项目中双击空白处'] },
  { label: '打开项目', group: '项目', keys: [], gestures: ['双击项目'] },
]

/** The system's copy, cut and paste: a binding on them would take the clipboard's events from the canvas. */
const CLIPBOARD = ['Mod+C', 'Mod+X', 'Mod+V']

/** Why a chord pressed cannot be a command's as it is, and the binding that holds it, which 替换 takes it from. */
interface Refusal {
  text: string
  chord: string
  /** None for the clipboard's, and for a row of keys by number, which keeps all of its own. */
  holder?: KeyBinding
}

/**
 * Why `chord` cannot be `command`'s: the clipboard's, or held by another command where this one would take it, which
 * it names; nothing when it can.
 */
function refusal(keymap: readonly KeyBinding[], command: string, chord: string): Refusal | undefined {
  if (CLIPBOARD.includes(chord)) return { text: `${chordText(chord)} 已用于剪贴板，换一个按键`, chord }
  const holder = holderOf(keymap, command, chord, EVERY_CONTEXT)
  if (!holder) return undefined
  if (numbered(holder)) return { text: `${chordText(chord)} 已用于「${holder.label}」，换一个按键`, chord }
  return { text: `${chordText(chord)} 已用于「${holder.label}」`, chord, holder }
}

/** The key table, searchable, and with `own`, each command's chord changed by pressing a new one, or taken away. */
export function Keys({ store }: { store: Store }) {
  const keymap = useKeymap(store)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const own = useStore(store, (s) => s.preferences.keys)
  const mayChange = useStore(store, (s) => holds(s, 'own'))
  const [query, setQuery] = useState('')
  const [recording, setRecording] = useState<{ command: string; problem?: Refusal } | null>(null)
  const rows = new Map<string, Shortcut>()
  for (const s of [
    ...keymap.map((b): Shortcut => ({
      label: b.label,
      group: b.group ?? plugins.find((p) => p.id === b.plugin)?.name ?? b.plugin,
      keys: b.keys.map((k) => chordText(k)),
      binding: b,
    })),
    ...GESTURES,
  ]) {
    const row = rows.get(`${s.group}\n${s.label}`)
    rows.set(
      `${s.group}\n${s.label}`,
      row ? { ...row, keys: [...row.keys, ...s.keys], gestures: [...(row.gestures ?? []), ...(s.gestures ?? [])] } : s,
    )
  }
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = [...rows.values()].filter((s) => {
    const text = [s.label, s.group, ...s.keys, ...(s.gestures ?? [])].join('\n').toLowerCase()
    return terms.every((t) => text.includes(t))
  })

  /** Saves the chords of each command in `chords`, null giving one back its own. */
  const setKeys = (chords: Record<string, string[] | null>) => {
    const next = Object.fromEntries(Object.entries(own).filter(([c]) => !(c in chords)))
    for (const [command, keys] of Object.entries(chords)) if (keys) next[command] = keys
    act.savePreferences(store, { keys: next })
  }
  // 替换: the chord moves to this command, and the command that held it keeps its other chords, or none.
  const replace = (command: string, { chord, holder }: Refusal) => {
    if (!holder) return
    setKeys({ [command]: [chord], [holder.command]: holder.keys.filter((k) => !sameChord(k, chord)) })
    setRecording(null)
  }
  // Escape and Tab leave as they do elsewhere; every other key is the new chord, kept from the canvas and the place.
  const press = (command: string) => (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Tab') return
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape') return setRecording(null)
    const chord = chordOf(e.nativeEvent)
    if (!chord) return
    const problem = refusal(keymap, command, chord)
    if (problem) return setRecording({ command, problem })
    setKeys({ [command]: [chord] })
    setRecording(null)
  }

  return (
    <>
      <div className="keys-filter">
        <SearchField label="搜索快捷键" placeholder="按名称或按键搜索" value={query} onChange={setQuery} />
      </div>
      {shown.length === 0 && <p className="settings-text">没有匹配「{query.trim()}」的快捷键。</p>}
      {[...Map.groupBy(shown, (s) => s.group)].map(([title, shortcuts]) => (
        <Group key={title} title={title}>
          {shortcuts.map((s) => {
            const b = s.binding
            const editing = b && recording?.command === b.command
            const problem = editing ? recording.problem : undefined
            // A row of keys by number, as 1 to 9 go to the views, keeps them: one per number, none to give another.
            const fixed = b && numbered(b)
            return (
              <Row
                key={s.label}
                label={s.label}
                note={editing ? problem ? <span className="bad">{problem.text}</span> : '按下新的快捷键，按 Esc 取消。' : undefined}
                {...(b && {
                  mark: {
                    id: `key:${b.command}`,
                    found: false,
                    reset: own[b.command] ? () => setKeys({ [b.command]: null }) : undefined,
                  },
                })}
              >
                {editing ? (
                  <>
                    <button
                      className={problem ? 'key-recorder bad' : 'key-recorder'}
                      autoFocus
                      aria-label={`为「${s.label}」按下新的快捷键`}
                      onKeyDown={press(b.command)}
                      // A refusal stays until it is answered, as the focus leaves for 替换 or 取消 to answer it.
                      onBlur={() => !problem && setRecording(null)}
                    >
                      按下按键…
                    </button>
                    {problem && (
                      <span className="links">
                        {problem.holder && (
                          <button className="link" onClick={() => replace(b.command, problem)}>
                            替换
                          </button>
                        )}
                        <button className="link quiet-link" onClick={() => setRecording(null)}>
                          取消
                        </button>
                      </span>
                    )}
                  </>
                ) : (
                  <span className="keycaps">
                    {fixed ? (
                      // Its first and last, as its label names the numbers between: nine caps would wrap under it.
                      <>
                        <kbd>{s.keys[0]}</kbd>–<kbd>{s.keys.at(-1)}</kbd>
                      </>
                    ) : (
                      s.keys.map((k) => <kbd key={k}>{k}</kbd>)
                    )}
                    {s.gestures?.map((g) => (
                      <span key={g} className="key-gesture">
                        {g}
                      </span>
                    ))}
                    {b && !s.keys.length && !s.gestures?.length && <span className="key-gesture">未设置</span>}
                  </span>
                )}
                {fixed ? (
                  <span className="key-fixed" role="img" aria-label="固定按键" data-tip="固定按键">
                    <Lock />
                  </span>
                ) : (
                  mayChange &&
                  b &&
                  !editing && (
                    <>
                      {b.keys.length > 0 && (
                        <IconButton label={`清除「${s.label}」的快捷键`} small onClick={() => setKeys({ [b.command]: [] })}>
                          <Close size={16} />
                        </IconButton>
                      )}
                      <IconButton label={`更改「${s.label}」的快捷键`} small onClick={() => setRecording({ command: b.command })}>
                        <Pencil />
                      </IconButton>
                    </>
                  )
                )}
              </Row>
            )
          })}
        </Group>
      ))}
    </>
  )
}
