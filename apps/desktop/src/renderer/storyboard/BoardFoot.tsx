/** The line under a storyboard while shots lack a picture: how many, what they take and cost together, and making them all. */
import { useRef, useState } from 'react'
import { RunMenu } from '../canvas/controls'
import { useStore, type Store } from '../store'
import { amounts, runsFree, useServerRate } from '../canvas/RecipeBar'
import { ChineseUnread } from '../canvas/EnglishPrompt'
import { Chip, Stat } from '../ui/labels'
import type { BoardRow } from './boardRows'
import { hourly, MakeButton, type MakeWays } from './ShotMake'
import { makeShots, makingOf, shotTarget, sumMakes, translatedShots, type ShotMake } from './shotMakes'

/** About `seconds` in words, or at least that when they take `longer`: those of many shots run to minutes. */
const about = (seconds: number, longer: boolean): string =>
  `${longer ? '至少' : '约'} ${seconds < 120 ? `${Math.max(1, Math.round(seconds))} 秒` : `${Math.round(seconds / 60)} 分钟`}`

/** The wall can be filtered. Include every affected shot the batch will actually order, even those off screen. */
function SkippedPictures({ rows, ways }: { rows: BoardRow[]; ways: MakeWays }) {
  const anchor = useRef<HTMLSpanElement>(null)
  const menu = useState(false)
  const [first] = rows
  if (!first) return null
  const allOmit = rows.every(({ refStatus }) => refStatus.omits)
  const summary = allOmit ? `${rows.length} 镜有设定图不上传` : `查看 ${rows.length} 镜的参考图用法`
  return (
    <span ref={anchor} className="board-omissions">
      <button
        type="button"
        className="shot-gap-action"
        aria-expanded={menu[0]}
        data-tip={rows.length === 1 ? first.refStatus.detail : '查看各镜的参考图用法和提示词'}
        onClick={() => menu[1](!menu[0])}
      >
        <span>{rows.length === 1 ? `镜头 ${first.num}：${first.refStatus.warning}` : summary}</span>
      </button>
      <RunMenu anchor={anchor} shown={menu} menuClass="board-skipped">
        {(close) =>
          rows.map(({ shot, num, refStatus }) => (
            <button
              key={shot.id}
              type="button"
              onClick={() => {
                close()
                ways.details(shot.id)
              }}
            >
              <strong>镜头 {num}</strong>
              <span>{refStatus.detail}</span>
            </button>
          ))
        }
      </RunMenu>
    </span>
  )
}

export function BoardFoot({
  store,
  episode,
  makes,
  rows,
  ways,
  primary,
}: {
  store: Store
  episode: string
  makes: readonly ShotMake[]
  rows: readonly BoardRow[]
  ways: MakeWays
  /** Whether its button is the page's main one, which another may be for a while. */
  primary: boolean
}) {
  const backend = useStore(store, (s) => s.backend)
  const { ready, paid, known, seconds, longer, costs, unpriced } = sumMakes(makes)
  const models = paid.map(({ recipe }) => recipe.model)
  // What one of them waits for on its own leaves the rest to be made.
  const starting = useStore(store, (s) => s.starting)
  const waiting = paid.filter(({ shot }) => !starting.has(makingOf(shot)))
  const rate = useServerRate(store, models)
  const [first] = makes
  if (!first) return null
  const priced = costs.filter(({ amount }) => amount !== 0)
  const price = amounts(priced, unpriced) || (!rate && runsFree(backend, models) ? '免费' : '')
  const held = makes.length - ready.length
  const pictures = paid.reduce((sum, make) => sum + make.count, 0)
  const included = new Set(paid.map(({ shot }) => shot))
  return (
    <footer className="board-foot" aria-label="缺少的画面">
      <span>还有 {makes.length} 镜没有画面</span>
      {pictures > paid.length && <Chip>生成 {pictures} 张</Chip>}
      {held > 0 && ready.length > 0 && <Chip tone="warn">{held} 镜暂不能生成</Chip>}
      <SkippedPictures rows={rows.filter(({ shot, refStatus }) => refStatus.detail && included.has(shot.id))} ways={ways} />
      <span className="board-foot-sum">
        {known && seconds !== undefined && <Stat label="时间">{about(seconds, longer)}</Stat>}
        {known && price && <Stat label="费用">{price}</Stat>}
        {known && rate && <Stat label="显卡费率">{hourly(rate)}</Stat>}
      </span>
      <ChineseUnread
        store={store}
        items={waiting.map((make) => ({ key: shotTarget(make), runs: make.runs }))}
        put={(words) => translatedShots(store, episode, waiting, words)}
      />
      <MakeButton
        store={store}
        episode={episode}
        make={ready[0] ?? first}
        ways={ways}
        look={primary && ready.length ? 'story-btn primary' : 'story-btn'}
        words=""
        {...(ready.length
          ? { press: () => void makeShots(store, episode, ready), starting: ready.every(({ shot }) => starting.has(makingOf(shot))) }
          : {})}
      >
        生成缺少的画面
      </MakeButton>
    </footer>
  )
}
