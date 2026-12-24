/** What a run is about to cost, before it runs: the number a budget weighs and the runs show beside a priced job. */
import type { CheckResult, Cost } from '@picreation/plugin-api'
import type { Job } from './backend'
import type { Hourly, Listed } from './shared/steps'

/** What an estimate asks of the backends. */
export interface Pricing {
  /** Whether `job` has a price, on the backend it goes to for its account, so that a check of it says what a run costs. */
  priced(job: Job): boolean
  check(job: Job): Promise<CheckResult>
}

/**
 * About what `job` would cost: the backend's check of one request, times the pictures it is still to make, since each is
 * a request of its own. Null for a model with no price, without asking its backend, because a check can take seconds (a
 * local engine still loading) and a free run has nothing to show; undefined when the check fails or names no cost.
 */
export async function estimate(job: Job, backends: Pricing): Promise<Cost | null | undefined> {
  if (!backends.priced(job)) return null
  // A check that cannot be made leaves the run without an estimate; the run itself reports what goes wrong.
  const cost = await backends.check(job).then(
    (c) => c.cost,
    () => undefined,
  )
  return cost && { ...cost, amount: cost.amount * (job.recipe.count - (job.skip ?? 0)) }
}

/** `requests` that cost `cost` together where `at` says, as an estimate names them when the price there is by the hour. */
export const byTheHour = (at: Listed | undefined, requests: number, cost: Cost | null | undefined): { hourly?: Hourly[] } =>
  at && cost && at.prices.some((p) => p.per === 'hour')
    ? { hourly: [{ ...at, requests, each: { ...cost, amount: cost.amount / requests } }] }
    : {}
