/** The line under a storyboard while shots lack a picture: how many, what they take and cost together, and making them all. */
import { useStore, type Store } from '../store'
import { money } from '@picreation/kernel/shared/image'
import { amounts, runsFree, useServerRate } from '../canvas/RecipeBar'
import { Chip, Stat } from '../ui/labels'
import { MakeButton, type MakeWays } from './ShotMake'
import { makeShots, makingOf, sumMakes, type ShotMake } from './shotMakes'

/** About `seconds` in words: those of many shots run to minutes. */
const about = (seconds: number): string =>
  seconds < 120 ? `约 ${Math.max(1, Math.round(seconds))} 秒` : `约 ${Math.round(seconds / 60)} 分钟`

export function BoardFoot({
  store,
  episode,
  makes,
  ways,
  primary,
}: {
  store: Store
  episode: string
  makes: readonly ShotMake[]
  ways: MakeWays
  /** Whether its button is the page's main one, which another may be for a while. */
  primary: boolean
}) {
  const backend = useStore(store, (s) => s.backend)
  const { ready, paid, known, seconds, costs, unpriced } = sumMakes(makes)
  const models = paid.map(({ recipe }) => recipe.model)
  // What one of them waits for on its own leaves the rest to be made.
  const starting = useStore(store, (s) => ready.every(({ shot }) => s.starting.has(makingOf(shot))))
  const rate = useServerRate(store, models)
  const [first] = makes
  if (!first) return null
  const priced = costs.filter(({ amount }) => amount !== 0)
  const price = amounts(priced, unpriced) || (rate ? `${money(rate)}/显卡小时` : runsFree(backend, models) ? '免费' : '')
  const held = makes.length - ready.length
  return (
    <footer className="board-foot" aria-label="缺少的画面">
      <span>还有 {makes.length} 镜没有画面</span>
      {held > 0 && ready.length > 0 && <Chip tone="warn">{held} 镜暂不能生成</Chip>}
      <span className="board-foot-sum">
        {known && seconds !== undefined && <Stat label="时间">{about(seconds)}</Stat>}
        {known && price && <Stat label="费用">{price}</Stat>}
      </span>
      <MakeButton
        store={store}
        episode={episode}
        make={ready[0] ?? first}
        ways={ways}
        look={primary ? 'story-btn primary' : 'story-btn'}
        words=""
        {...(ready.length ? { press: () => void makeShots(store, episode, ready), starting } : {})}
      >
        生成缺少的画面
      </MakeButton>
    </footer>
  )
}
