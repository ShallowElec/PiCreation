/**
 * Where electron-updater looks for the next version and what it may install from there. Apart from `updates.ts`, which
 * loads electron-updater and with it Electron, so that this decision runs and is tested without either.
 */

/** The repository the app's releases are published to, as electron-builder.yml's `publish` names it. */
export const REPOSITORY = { owner: 'ShallowElec', repo: 'PiCreation' } as const

export interface Feed {
  /** GitHub's release list, or the assets of one release. */
  feed: 'github' | { generic: string }
  channel: string
  allowPrerelease: boolean
  allowDowngrade: boolean
}

/** The pre-release tag of a version, such as `nightly` in 0.2.1-nightly.20261125.42; null for a release. */
const prereleaseOf = (version: string) => /-([^.]+)/.exec(version.split('+')[0] ?? '')?.[1] ?? null

/**
 * The feed for the user's channel, or for the version the app is pinned to. A pin reads the update files of that one
 * release, which hold the channel it was built for: latest*.yml for a release, nightly*.yml for a nightly build.
 */
export function feedFor({ channel, current, pin }: { channel: 'stable' | 'nightly'; current: string; pin: string | null }): Feed {
  if (pin !== null) {
    const tag = prereleaseOf(pin)
    return {
      feed: { generic: `https://github.com/${REPOSITORY.owner}/${REPOSITORY.repo}/releases/download/v${pin}/` },
      channel: tag ?? 'latest',
      allowPrerelease: tag !== null,
      allowDowngrade: true,
    }
  }
  if (channel === 'nightly') return { feed: 'github', channel: 'nightly', allowPrerelease: true, allowDowngrade: false }
  // A nightly build is numbered after the release it leads to, so leaving it for the stable channel goes down a version.
  return { feed: 'github', channel: 'latest', allowPrerelease: false, allowDowngrade: prereleaseOf(current) !== null }
}
