/** Calls by which 活动 reads what was done; nothing changes or deletes it. */
import { activityQuery, type ActivityPage } from '../activity'
import { call, type CallTable } from '../rpc'

export const activityCalls = {
  /** What agents and people did in the open project; on a server, with what it cost only where that was the caller's. */
  activity: call('view', activityQuery).returns<ActivityPage>(),
  /** What was changed of the caller's own settings, on this computer or, on a server, their account's. */
  ownActivity: call('own', activityQuery).returns<ActivityPage>(),
} satisfies CallTable
