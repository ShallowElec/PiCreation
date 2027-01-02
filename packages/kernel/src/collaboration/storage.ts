import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ASSETS } from '../project'
import { privateProjectFolder } from '../projectFiles'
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

/** Only the random ID leaves the vault. A different project at the same path must not inherit a member's drafts. */
export async function projectKey(vault: Vault, dir: string) {
  // As in openSession, assets/ survives every save but is new even when a project starts in a reused empty folder.
  const key = await privateProjectFolder('', join(dir, ASSETS))
  const saved: Secrets = await vault.change((all) => {
    if (all.projects && Object.hasOwn(all.projects, key)) return all
    return { ...all, projects: { ...all.projects, [key]: randomUUID() } }
  })
  return saved.projects![key]!
}
