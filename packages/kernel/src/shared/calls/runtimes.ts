/**
 * Calls on the Python environments plugins declare, each named by its plugin and its id; `envs` says where each stands.
 * And on the GPU the local runtimes share, which `gpu` shows.
 */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'

// Any ids: the kernel answers an environment it does not have as not found.
const env = [z.string(), z.string()] as const

export const runtimesCalls = {
  /** Builds it for the plugin's lock; resolves when done, and `envs` says why when it failed. */
  envInstall: call('manage', ...env).returns(),
  /** Stops its install; what it had built is deleted. */
  envCancel: call('manage', ...env).returns(),
  /** Deletes it, the previous one kept for rollback too. */
  envRemove: call('manage', ...env).returns(),
  /** Deletes the one in use and builds it again, past uv's cache when that fails. */
  envRepair: call('manage', ...env).returns(),
  /** Goes back to the previous one, which stays in use when the plugin's lock moves on. */
  envRollback: call('manage', ...env).returns(),
  /** Asks the plugin's runtime to free the GPU memory it holds now; one that does not within 30 s has its GPU programs stopped. */
  gpuFree: call('manage', z.string()).returns(),
} satisfies CallTable
