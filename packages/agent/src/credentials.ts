import { randomUUID } from 'node:crypto'
import type { Credential, CredentialStore } from '@earendil-works/pi-ai'
import type { LoginProvider } from '@picreation/plugin-api'

type EvaluationLogin = { provider: string; piProvider: string; credential: string; deviceId: string }

/**
 * The agent's part of the kernel's vault, one namespace at a time. The kernel implements it over the one in-memory
 * copy that every writer of the vault goes through, saved one write after another: a view that loaded and saved the
 * vault file on its own would be undone by the next plugin credential saved from an older copy, and pi reads a
 * credential on every request, too often to decrypt the file each time.
 */
export interface AgentSecrets {
  /** The namespace's entries, empty when none are saved. */
  get(namespace: string): Promise<Record<string, string>>
  /** Replaces the namespace's entries and saves the vault. */
  set(namespace: string, entries: Record<string, string>): Promise<void>
  /** Only the selected OAuth login may outlive a creation scenario, in a vault of its own. */
  evaluation?: {
    /** Null until the user chooses a login in a temporary evaluation. */
    readonly provider: string | null
    read(): EvaluationLogin | undefined
    save(login: EvaluationLogin | undefined): Promise<void>
  }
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
  deviceId(oauthProvider?: string): Promise<string>
}

export function agentVault(store: AgentSecrets, logins?: ReadonlyMap<string, LoginProvider>): AgentVault {
  // pi refreshes an OAuth token inside `modify`, so one queue per provider keeps two requests from both refreshing it.
  const providers = new Map<string, ReturnType<typeof queue>>()
  const byProvider = (id: string) => {
    let tasks = providers.get(id)
    if (!tasks) providers.set(id, (tasks = queue()))
    return tasks
  }
  // Every provider's credential is one entry of one namespace: two providers writing at once would each save what the
  // other lost.
  const writes = queue()
  const { evaluation } = store
  // Login ids and pi credential keys can differ. Only providers accepted by createAgentModels may claim a login.
  const selected = (id: string) => {
    if (!evaluation || !logins) return
    if (evaluation.provider) {
      const entry = logins.get(evaluation.provider)
      if (entry?.piProvider === id && entry.auth.includes('oauth')) return entry
    } else {
      for (const entry of logins.values()) if (entry.piProvider === id && entry.auth.includes('oauth')) return entry
    }
  }
  const saved = () => {
    const login = evaluation?.read()
    if (login && selected(login.piProvider)?.id === login.provider) return login
  }
  const entries = async () => {
    const all = await store.get(CREDENTIALS)
    const login = saved()
    return login ? { ...all, [login.piProvider]: login.credential } : all
  }
  const remove = async (id: string) => {
    const { [id]: _removed, ...rest } = await store.get(CREDENTIALS)
    await store.set(CREDENTIALS, rest)
  }
  const update = (id: string, next?: Credential, current?: Credential) =>
    writes(async () => {
      const login = saved()
      const entry = next?.type === 'oauth' && selected(id)
      if (evaluation && entry) {
        // A switch from a key must not resurrect the key when the account later signs out.
        if (current?.type === 'api_key') await remove(id)
        await evaluation.save({ provider: entry.id, piProvider: id, credential: JSON.stringify(next), deviceId: await deviceId(id) })
        return
      }
      if (evaluation && login?.piProvider === id) {
        await evaluation.save(undefined)
        if (!next) return
      }
      if (next) await store.set(CREDENTIALS, { ...(await store.get(CREDENTIALS)), [id]: JSON.stringify(next) })
      else await remove(id)
    })
  const read = async (id: string) => {
    const login = saved()
    const text = login?.piProvider === id ? login.credential : (await store.get(CREDENTIALS))[id]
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
        await update(id, next, current)
        return next
      }),
    delete: (id) => byProvider(id)(() => update(id)),
  }

  let device: Promise<string> | undefined
  const installation = () =>
    (device ??= (async () => {
      const known = (await store.get(DEVICE)).id
      if (known) return known
      const id = randomUUID()
      await store.set(DEVICE, { id })
      return id
    })().catch((error: unknown) => {
      // Only a stored id is kept; a vault that failed to open is tried again next time.
      device = undefined
      throw error
    }))

  // Don't keep the evaluation device until OAuth succeeds or hand it to a different login.
  let pending: string | undefined
  const deviceId = (id?: string) => (id && selected(id) ? Promise.resolve(saved()?.deviceId ?? (pending ??= randomUUID())) : installation())

  return { credentials, deviceId }
}
