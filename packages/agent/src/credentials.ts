import { randomUUID } from 'node:crypto'
import type { Credential, CredentialStore } from '@earendil-works/pi-ai'

/** The kernel's vault, by shape: every owner's secrets under its namespace, read and written as a whole. */
export interface SecretStore {
  load(): Promise<Record<string, Record<string, string>>>
  save(secrets: Record<string, Record<string, string>>): Promise<void>
}

// The plugin manager hands a plugin every secret under its id, and plugin ids are publisher.name, so the agent keeps
// its own under names with a third part that no plugin can take.
/** pi's credentials, as JSON by pi provider id. */
const CREDENTIALS = 'picreation.agent.credentials'
const DEVICE = 'picreation.agent.device'

/** Runs tasks one after another; a failed task fails its caller and the next still runs. */
function queue() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

export interface AgentVault {
  /** pi's credential store, never pi's own ~/.pi/agent/auth.json. */
  credentials: CredentialStore
  /** A UUID for this installation, made on first use and kept; Sign in with ChatGPT names the device by it. */
  deviceId(): Promise<string>
}

export function agentVault(store: SecretStore): AgentVault {
  // pi refreshes an OAuth token inside `modify`, so one queue per provider keeps two requests from both refreshing it.
  const providers = new Map<string, ReturnType<typeof queue>>()
  const byProvider = (id: string) => {
    let tasks = providers.get(id)
    if (!tasks) providers.set(id, (tasks = queue()))
    return tasks
  }
  // The vault is one file loaded and saved whole: two providers writing at once would each save what the other lost.
  const writes = queue()
  const update = (change: (entries: Record<string, string>) => Record<string, string>) =>
    writes(async () => {
      const secrets = await store.load()
      await store.save({ ...secrets, [CREDENTIALS]: change({ ...secrets[CREDENTIALS] }) })
    })
  const entries = async () => (await store.load())[CREDENTIALS] ?? {}
  const read = async (id: string) => {
    const text = (await entries())[id]
    return text === undefined ? undefined : (JSON.parse(text) as Credential)
  }

  const credentials: CredentialStore = {
    read: (id) => read(id),
    list: async () =>
      Object.entries(await entries()).map(([providerId, text]) => ({ providerId, type: (JSON.parse(text) as Credential).type })),
    modify: (id, fn, options) =>
      byProvider(id)(async () => {
        options?.signal?.throwIfAborted()
        const current = await read(id)
        const next = await fn(current)
        if (next === undefined) return current
        await update((all) => ({ ...all, [id]: JSON.stringify(next) }))
        return next
      }),
    delete: (id) =>
      byProvider(id)(() =>
        update((all) => {
          const { [id]: _removed, ...rest } = all
          return rest
        }),
      ),
  }

  let device: Promise<string> | undefined
  const deviceId = () =>
    (device ??= writes(async () => {
      const secrets = await store.load()
      const known = secrets[DEVICE]?.id
      if (known) return known
      const id = randomUUID()
      await store.save({ ...secrets, [DEVICE]: { id } })
      return id
    }).catch((error: unknown) => {
      // Only a stored id is kept; a vault that failed to open is tried again next time.
      device = undefined
      throw error
    }))

  return { credentials, deviceId }
}
