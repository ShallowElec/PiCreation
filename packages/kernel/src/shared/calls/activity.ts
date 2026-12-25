/** Calls by which 活动 reads what was done; nothing changes or deletes it. */
import { activityQuery, type ActivityPage } from '../activity'
import { call, type CallTable } from '../rpc'

export const activityCalls = {
  /** What agents and people did in the open project; on a server, with what it cost only where that was the caller's. */
  activity: call('view', activityQuery).returns<ActivityPage>({ title: '项目活动', at: 'activity', risks: [], undo: 'look' }),
  /** What was changed of the caller's own settings, on this computer or, on a server, their account's. */
  ownActivity: call('own', activityQuery).returns<ActivityPage>({
    title: '设置与密钥的改动',
    at: 'activity',
    risks: [],
    undo: 'look',
    note: '只有本人看得到，也包括没有打开项目时 Agent 的调用',
  }),
} satisfies CallTable
