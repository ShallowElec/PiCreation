/**
 * What a run is about to cost, before it runs: the number a budget weighs and the runs show beside a priced job, and
 * what a person's run is held to, which is what they were shown.
 */
import type { Cost } from '@picreation/plugin-api'
import type { Job } from './backend'
import { pastShown } from './editSteps'
import type { Stopped } from './runs'
import { money, sumCosts, type Recipe } from './shared/image'
import { dearerWords, offerOfAll, priceOf, type JobCheck, type Offer, type ShownPrice } from './shared/places'

/** What an estimate asks of the backends. */
export interface Pricing {
  /** Whether `job` has a price, on the backend it goes to for its account, so that a check of it says what a run costs. */
  priced(job: Job): boolean
  check(job: Job): Promise<JobCheck>
}

/**
 * About what `job` would cost: the backend's check of one request, times the pictures it is still to make, since each is
 * a request of its own. Null for a model with no price, without asking its backend, because a check can take seconds (a
 * local engine still loading) and a free run has nothing to show.
 */
export async function estimate(job: Job, backends: Pricing): Promise<Cost | null> {
  if (!backends.priced(job)) return null
  // A check that cannot be made leaves the run without an estimate; the run itself reports what goes wrong.
  const cost = await backends.check(job).then(
    (c) => c.cost,
    () => undefined,
  )
  return cost ? { ...cost, amount: cost.amount * (job.recipe.count - (job.skip ?? 0)) } : null
}

/**
 * Why a picture of `job`, which costs money, is not sent: `check` says that one costs more now than the page that started
 * the run `shown`, that its price is known now or no more, or that it cannot be made; null where that page showed none.
 * With what one costs now, for the person to agree to. Null when it goes on. On a server that charges by the time, the
 * price of an hour is held to the one shown, and the cost only as far as the picture itself changed: what the same
 * picture takes moves with each run there.
 */
export async function dearer(
  { recipe, skip = 0 }: Pick<Job, 'recipe' | 'skip'>,
  shown: ShownPrice | null,
  check: (recipe: Recipe) => Promise<JobCheck>,
): Promise<{ why: string; one: Pick<JobCheck, 'cost' | 'rate'> } | null> {
  const { cost: said, hourly } = shown ?? {}
  const [one, before] = await Promise.all([check(recipe), hourly && check({ ...recipe, ...hourly.card })])
  if (!one.ok) throw new Error(one.reason ?? '不支持当前参数：检查模型设置')
  const { cost, hourly: now } = priceOf(recipe, recipe.count - skip, one)
  const sameRate = hourly && now && !pastShown([now.rate], [hourly.rate], [now.rate])
  if (!cost) {
    if (said) return { why: `现在的价格未知，运行前显示的是 ${money(said)}`, one }
    if (hourly && now && !sameRate) return { why: `显卡费率从 ${money(hourly.rate)} 涨到 ${money(now.rate)}/显卡小时`, one }
    return shown ? null : { why: '运行前未显示价格', one }
  }
  if (sameRate && !said) return null
  const then = sameRate && hourly && before?.cost && priceOf(recipe, hourly.card.count, before).cost
  const asSaid = said && then && then.amount > 0 ? { ...cost, amount: (cost.amount * said.amount) / then.amount } : cost
  const past = pastShown([asSaid], said ? [said] : [], [cost])
  return past ? { why: past.why, one } : null
}

/** What the first of the pictures that stopped together (`Stopped`), which had `made` some before, says of them all, and what its 重试 runs. */
export function stoppedWords({ why, of }: Stopped, made: number): { message: string; retry: Offer } {
  const costs = sumCosts(of.flatMap((o) => o.price.cost ?? []))
  const before = sumCosts(of.flatMap((o) => o.told ?? []))
  const because = (before.length && pastShown(costs, before, costs)?.why) || why
  const unit = of[0]?.unit ?? ''
  const left = `${of.reduce((sum, o) => sum + o.left, 0)} ${of.every((o) => o.unit === unit) ? unit : '项'}未生成`
  const message =
    of.length > 1
      ? `${made ? `已生成 ${made} ${unit}：其余 ` : ''}${left}，${costs.length ? `共约 ${costs.map(money).join(' + ')}` : '按其价格计费'}。${because}`
      : `${made ? `已生成 ${made} ${unit}，第 ${made + 1} ${unit}未生成：` : ''}${dearerWords({ why: because }, costs)}`
  return { message, retry: offerOfAll(Object.fromEntries(of.map((o) => [o.node, o.price]))) }
}
