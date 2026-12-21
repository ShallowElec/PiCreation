import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { keychainVault, type Keychain, type Secrets, type Vault } from '../secrets'

/** Kept outside projects and plugin credentials. Never fall back to a machine-derived secret. */
export async function collaborationVault(dir: string, keychain: Keychain): Promise<Vault> {
  const file = join(dir, 'collaboration.keychain')
  const store = keychainVault(file, keychain, join(dir, 'collaboration.bin'))
  let value = await store.load()
  let tail = Promise.resolve()
  return {
    read: () => value,
    change(update) {
      const write = tail.then(async () => {
        const next = update(value)
        if (next !== value) {
          await store.save(next)
          value = next
        }
        return value
      })
      tail = write.then(
        () => undefined,
        () => undefined,
      )
      return write
    },
  }
}

/** Member-safe ID. A project at a different location needs a fresh approval and never inherits queued edits. */
export async function projectKey(vault: Vault, dir: string) {
  const saved: Secrets = await vault.change((all) => {
    if (all.projects && Object.hasOwn(all.projects, dir)) return all
    return { ...all, projects: { ...all.projects, [dir]: randomUUID() } }
  })
  return saved.projects![dir]!
}
