/**
 * Calls on who holds a token. A page may list and revoke them, since revoking only takes access away; making one is
 * no page's call but the admin channel's, which a page cannot reach.
 */
import { z } from 'zod'
import type { Principal } from '../auth'
import { call, type CallTable } from '../rpc'

export const accessCalls = {
  /** Every token made, people, devices and agents, newest first; expired ones too, until revoked. */
  devices: call('manage').returns<Principal[]>(),
  /** Revokes a token: it stops working at once, and its open event streams close. */
  revokeDevice: call('manage', z.string()).returns(),
} satisfies CallTable
