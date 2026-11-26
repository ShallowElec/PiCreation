import { parseChord } from '../../keymap'
import { MOD } from '../../labels'
import { useKeymap } from '../../registry'
import { useStore, type Store } from '../../store'
import { Group, Row } from './primitives'

interface Shortcut {
  label: string
  group: string
  /** Each alternative as it is shown, one key cap each. */
  keys: readonly string[]
}

const MAC = MOD === '⌘'

/**
 * What the page lists besides the key table: pointer gestures, Space-pan and the clipboard, whose keys are the system's
 * copy, cut and paste events rather than bindings of the canvas, and buttons that do what a key does. Each goes under
 * the table's group of the same name, after its keys; one with a key's label joins that key's row.
 */
const GESTURES: Shortcut[] = [
  { label: '新建图片', group: '画布', keys: ['双击空白处'] },
  { label: '平移画布', group: '画布', keys: ['右键或中键拖动', '空格 + 拖动', '双指滑动'] },
  { label: '缩放画布', group: '画布', keys: ['鼠标滚轮', '双指捏合'] },
  { label: '连接或派生图片', group: '图片', keys: ['从图片右侧的连接点拖出'] },
  { label: '编辑图片', group: '图片', keys: ['双击图片'] },
  { label: '复制所选图片（同时作为图片放入剪贴板）', group: '图片', keys: [`${MOD}C`] },
  { label: '剪切所选图片', group: '图片', keys: [`${MOD}X`] },
  { label: '粘贴图片、图片链接或文字', group: '图片', keys: [`${MOD}V`] },
  { label: '将图片拖出到其他应用', group: '图片', keys: [`${MAC ? '⌥' : 'Alt'} + 拖动图片`] },
  { label: '打开细节层', group: '细节层', keys: ['配方条上的细节按钮'] },
  { label: '切换细节层', group: '细节层', keys: ['滚轮'] },
  { label: '从当前项目缩小到所有项目', group: '项目', keys: ['缩到最小后继续缩小'] },
  { label: '新建项目', group: '项目', keys: ['在所有项目中双击空白处'] },
  { label: '打开项目', group: '项目', keys: ['双击项目'] },
]

const ALT = MAC ? '⌥' : 'Alt+'
const NAMES: Record<string, string> = { Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }

/** A chord as the canvas's other hints write it: `Ctrl+⇧Z` or `⌘⇧Z`. */
function chordText(chord: string): string {
  const { mod, shift, alt, key } = parseChord(chord)
  return `${mod ? MOD : ''}${alt ? ALT : ''}${shift ? '⇧' : ''}${NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key)}`
}

export function Keys({ store }: { store: Store }) {
  const keymap = useKeymap(store)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const rows = new Map<string, Shortcut>()
  for (const s of [
    ...keymap.map((b) => ({
      label: b.label,
      group: b.group ?? plugins.find((p) => p.id === b.plugin)?.name ?? b.plugin,
      keys: b.keys.map(chordText),
    })),
    ...GESTURES,
  ]) {
    const row = rows.get(`${s.group}\n${s.label}`)
    rows.set(`${s.group}\n${s.label}`, row ? { ...row, keys: [...row.keys, ...s.keys] } : s)
  }
  return (
    <>
      {[...Map.groupBy(rows.values(), (s) => s.group)].map(([title, shortcuts]) => (
        <Group key={title} title={title}>
          {shortcuts.map((s) => (
            <Row key={s.label} label={s.label}>
              <span className="keycaps">
                {s.keys.map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
              </span>
            </Row>
          ))}
        </Group>
      ))}
    </>
  )
}
