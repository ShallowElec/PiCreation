import { MOD } from '../../labels'
import { Group, Row } from './primitives'

/** Shortcuts by where they act; alternatives for one action are separated by ' / '. */
const KEYS: { title: string; keys: [string, string][] }[] = [
  {
    title: '画布',
    keys: [
      ['新建图片', '双击空白处'],
      ['平移画布', '右键或中键拖动 / 空格 + 拖动 / 双指滑动'],
      ['缩放画布', '鼠标滚轮 / 双指捏合'],
      ['显示全部', '⇧1'],
      ['显示所选', '⇧2'],
      ['缩放至 100%', `${MOD}0`],
    ],
  },
  {
    title: '图片',
    keys: [
      ['连接或派生图片', '从图片右侧的连接点拖出'],
      ['编辑图片', '双击图片'],
      ['生成所选图片', `${MOD}Enter`],
      ['生成变体', `${MOD}D`],
      ['喜欢所选图片', 'L'],
      ['只看喜欢的图片', '⇧L'],
      ['并排对比所选图片', 'C'],
      ['导出所选图片', `${MOD}E`],
      ['复制所选图片（同时作为图片放入剪贴板）', `${MOD}C`],
      ['粘贴图片、图片链接或文字', `${MOD}V`],
      ['将图片拖出到其他应用', 'Alt / ⌥ + 拖动图片'],
      ['删除所选图片或连线', 'Delete'],
      ['撤销', `${MOD}Z`],
      ['重做', `${MOD}⇧Z`],
      ['退出或取消选择', 'Esc'],
    ],
  },
  {
    title: '细节层',
    keys: [
      ['打开细节层', 'Enter / 图片下方的细节按钮'],
      ['切换细节层', '滚轮 / ↑ ↓ / 1–5'],
    ],
  },
]

export function Keys() {
  return (
    <>
      {KEYS.map((g) => (
        <Group key={g.title} title={g.title}>
          {g.keys.map(([action, keys]) => (
            <Row key={action} label={action}>
              <span className="keycaps">
                {keys.split(' / ').map((k) => (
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
