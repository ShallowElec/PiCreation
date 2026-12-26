import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { EngineBuild, EngineInstall, EngineLibrary, Library, OfferedFile, PluginContext } from '@picreation/plugin-api'
import { AUDIO_VERSION, TELA_VERSION, VERSION, type Asset, type Build, type Choices, type LocalEngine } from './release.ts'
import { names } from './server.ts'
import { executable, unpack } from './unpack.ts'

export interface Installation {
  dir: string
  build: Build
  version: string
}

type Host = Pick<PluginContext, 'dataDir' | 'engines'>
const releases = {
  multimodal: { repo: 'KittenML/multimodal.cpp', version: VERSION },
  tela: { repo: 'sfumato-ai/tela', version: TELA_VERSION },
  'audio-cpp': { repo: '0xShug0/audio.cpp', version: AUDIO_VERSION },
}

/** Native variant and server selection policy. Queue, archive, rollback and disk mutations belong to the host. */
export class Engines implements Library {
  readonly #library: EngineLibrary
  readonly #active: string
  readonly #unsupported?: string
  readonly #change: (next: Installation | undefined) => Promise<void>
  readonly #builds = new Map<string, Build>()
  #selected?: Installation

  constructor(ctx: Host, choices: Choices, change: (next: Installation | undefined) => Promise<void>, id: LocalEngine) {
    this.#change = change
    this.#unsupported = choices.unsupported
    const { repo, version } = releases[id]
    const root = join(ctx.dataDir, id, 'engines')
    this.#active = join(root, 'active')
    const request = ({ name, size, sha256 }: Asset): OfferedFile => ({
      name,
      size,
      sha256,
      into: 'data',
      file: `${id}/downloads/${name}`,
      urls: [`https://github.com/${repo}/releases/download/${version}/${name}`],
    })
    const entries = choices.builds.map((build): EngineBuild => {
      const key = `engine:${build.variant}`
      this.#builds.set(key, build)
      const name = `${names[id]} ${version}`
      return {
        item: { id: key, kind: 'engine', name, note: build.note, tip: build.tip, recommended: build.recommended },
        groupName: `${name}（${build.note}）`,
        dir: join(root, `${version}-${build.variant}`),
        installed: [],
        files: build.files.map(request),
        concatenate: build.files.length > 1,
        ...(build.runtime ? { companion: request(build.runtime) } : {}),
        prepare: (work) => unpack(build, work, id),
      }
    })
    this.#library = ctx.engines({
      staging: join(root, '.staging'),
      builds: () => entries,
      scan: async () => {
        const missing = (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        }
        const folders = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          missing(error)
          return []
        })
        const selected = await readFile(this.#active, 'utf8').catch(missing)
        let next: Installation | undefined
        for (const entry of entries) {
          const build = this.#builds.get(entry.item.id)!
          const suffix = `-${build.variant}`
          const installed = folders
            .filter((d) => d.isDirectory() && d.name.endsWith(suffix) && /^v\d+(?:\.\d+)*$/.test(d.name.slice(0, -suffix.length)))
            .map((d) => join(root, d.name))
            .filter((dir) => lstatSync(executable(dir, id), { throwIfNoEntry: false })?.isFile())
            .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
          const current = installed.indexOf(entry.dir)
          if (current > 0) installed.unshift(...installed.splice(current, 1))
          entry.installed = installed
          const dir = installed[0]
          if (selected === entry.item.id && dir) {
            // The original active file names only the variant. A refused upgrade leaves its predecessor selected.
            const previous = this.#selected?.dir
            const switching = this.#library.changing(entry.item.id) && previous && installed.includes(previous)
            const refused = lstatSync(join(dir, '.inactive'), { throwIfNoEntry: false })?.isFile()
            const active = switching ? previous : (refused && installed[1]) || dir
            next = { dir: active, build, version: basename(active).slice(0, -suffix.length) }
          }
          const tag = dir ? basename(dir).slice(0, -suffix.length) : version
          entry.item.name = `${names[id]} ${tag}`
          entry.item.tip = build.tip + (dir && current < 0 ? `；可更新至 ${version}` : '')
        }
        this.#selected = next
        this.#mark(entries)
      },
      select: async (entry, action, signal) => {
        const build = this.#builds.get(entry.item.id)!
        if (action === 'remove' && this.#selected?.build !== build) return
        const dir = action === 'install' ? entry.dir : entry.installed[0]!
        const next = action === 'remove' ? undefined : { dir, build, version: basename(dir).slice(0, -build.variant.length - 1) }
        await this.#select(next, signal)
        this.#mark(entries)
      },
    })
  }

  #mark(entries: EngineBuild[]) {
    for (const entry of entries) {
      if (this.#selected && this.#selected.dir === entry.installed[0]) entry.item.active = true
      else delete entry.item.active
    }
  }

  async #select(next: Installation | undefined, signal: EngineInstall['signal']) {
    const temp = `${this.#active}.${randomUUID()}`
    try {
      await writeFile(temp, next ? `engine:${next.build.variant}` : '', { flag: 'wx' })
      signal.throwIfAborted()
      await this.#change(next)
      try {
        signal.throwIfAborted()
        await rename(temp, this.#active)
      } catch (error) {
        await this.#change(this.#selected)
        throw error
      }
      this.#selected = next
    } finally {
      await rm(temp, { force: true })
    }
  }

  current() {
    return this.#selected
  }
  start() {
    return this.#library.start()
  }
  dispose() {
    this.#library.dispose()
  }
  onChange(listener: () => void) {
    return this.#library.onChange(listener)
  }
  state() {
    return { ...this.#library.state(), ...(this.#unsupported ? { unsupported: this.#unsupported } : {}) }
  }
  download(id: string) {
    this.#library.download(id)
  }
  cancel(id: string) {
    this.#library.cancel(id)
  }
  use(id: string) {
    return this.#library.use(id)
  }
  remove(id: string) {
    return this.#library.remove(id)
  }
  refresh() {
    return this.#library.refresh()
  }
}
