/**
 * Calls on who holds a token. A page may list and revoke them, since revoking only takes access away; making one is
 * no page's call but the admin channel's, which a page cannot reach.
 */
import { z } from 'zod'
import type { Principal } from '../auth'
import { call, type CallTable } from '../rpc'

export const accessCalls = {
  /** Every token made, people, devices and agents, newest first; expired ones too, until revoked. */
  devices: call('admin').returns<Principal[]>({
    title: '已连接的设备',
    at: 'settings',
    risks: [],
    undo: 'look',
    note: '远程访问的设备和外部 Agent 的令牌都在这里',
  }),
  /** Revokes a token: it stops working at once, and its open event streams close. */
  revokeDevice: call('admin', z.string()).returns({
    title: '撤销',
    at: 'settings',
    risks: ['rights', 'interrupt'],
    undo: 'none',
    note: '设备或外部 Agent 立即断开，要重新配对或新建令牌才能再连接',
  }),
} satisfies CallTable
