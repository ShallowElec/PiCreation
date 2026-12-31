import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { EngineBuild, EngineLibrary, PluginContext } from '@picreation/plugin-api'
import {
  archiveName,
  checked,
  compare,
  latest,
  prepare,
  programs,
  ReleaseError,
  releaseUrl,
  server,
  support,
  tagPattern,
  variants,
  type Release,
  type Support,
  type Variant,
} from './engines.ts'

interface Installation {
  tag: string
  variant: Variant
  dir: string
}

async function save(path: string, value: string) {
  const temp = `${path}.${randomUUID()}`
  try {
    await writeFile(temp, value, { flag: 'wx' })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error
}

/** EngineService owns the queue, staging and publication. Only a successful switch commits the selected version. */
export function createLibrary(host: PluginContext, hooks: { busy(): boolean; changed(): Promise<void> }) {
  const root = join(host.dataDir, 'engines')
  const marker = join(root, 'active')
  const cache = join(host.dataDir, 'release.json')
  const stop = new AbortController()
  const { signal } = stop
  let initial: string | undefined
  let machine: Support = { compatible: [] }
  let installed: Installation[] = []
  let selected: Installation | undefined
  let release: Release | undefined
  let problem: string | undefined
  let opening: Promise<void> | undefined
  let refreshing: Promise<void> | undefined

  const guard = () => {
    if (hooks.busy()) throw new Error('Pi3D 正在建模，请在任务完成后重试')
  }

  function builds(): EngineBuild[] {
    const choices = machine.compatible.filter((v) => release?.files.some((f) => f.variant === v))
    const result: EngineBuild[] = []
    for (const variant of variants) {
      const versions = installed.filter((i) => i.variant === variant)
      const newest = versions[0]
      const asset = choices.includes(variant) && release?.files.find((f) => f.variant === variant)
      if (!newest && !asset) continue
      const active = selected?.variant === variant ? selected : undefined
      const update = !!(asset && newest && compare(release!.tag, newest.tag) > 0)
      const tag = !newest || update ? release!.tag : newest.tag
      const note = `CUDA ${variant.slice(2)}`
      const build: EngineBuild = {
        item: {
          id: `engine:${variant}`,
          kind: 'engine',
          name: `Pi3D ${(active?.tag ?? newest?.tag ?? tag).slice(1)}`,
          note,
          tip: '内置 CUDA 运行库' + (update ? `；可更新至 ${tag.slice(1)}` : ''),
          ...(active && { active: true }),
          ...(active && active.dir !== newest?.dir && { problem: `新版尚未启用，仍在使用 ${active.tag}` }),
          ...(choices[0] === variant && { recommended: true }),
        },
        dir: join(root, `${tag}-${variant}`),
        installed: versions.map((i) => i.dir),
        files: [],
        update,
      }
      if (asset && release?.tag === tag) {
        const name = archiveName(tag, variant)
        build.groupName = `Pi3D ${tag.slice(1)}（${note}）`
        build.files.push({
          name: build.groupName,
          file: `engines/.downloads/${name}`,
          into: 'data',
          urls: [releaseUrl(tag, name)],
          size: asset.size,
          sha256: asset.sha256,
        })
        build.prepare = (work) => {
          guard()
          return prepare(host, work, tag, variant)
        }
      }
      result.push(build)
    }
    return result
  }

  const life = host.engines({
    staging: join(root, '.staging'),
    builds,
    guard,
    async scan() {
      const entries = await readdir(root, { withFileTypes: true }).catch(missing)
      const found: Installation[] = []
      for (const entry of entries ?? []) {
        const variant = variants.find((v) => entry.name.endsWith(`-${v}`))
        if (!entry.isDirectory() || !variant) continue
        const tag = entry.name.slice(0, -variant.length - 1)
        const dir = join(root, entry.name)
        if (tagPattern.test(tag) && programs(dir)) found.push({ tag, variant, dir })
      }
      installed = found.sort((a, b) => compare(b.tag, a.tag))
      selected = installed.find((i) => i.dir === selected?.dir || basename(i.dir) === initial)
      initial = undefined
    },
    async select(build, action, signal) {
      guard()
      const previous = selected
      const mine = previous && build.item.id === `engine:${previous.variant}`
      if (action === 'remove' && !mine) return
      if (action === 'install' && previous && !mine) return
      const target = action === 'install' ? build.dir : build.installed[0]
      const next =
        action === 'remove'
          ? installed.find(
              (i) =>
                i.variant !== previous?.variant &&
                machine.compatible.includes(i.variant) &&
                !lstatSync(join(i.dir, '.inactive'), { throwIfNoEntry: false }),
            )
          : installed.find((i) => i.dir === target)
      if (action !== 'remove' && (!next || !machine.compatible.includes(next.variant)))
        throw new Error(machine.unsupported ?? '请安装与当前 NVIDIA 驱动匹配的 Pi3D 引擎')
      signal.throwIfAborted()
      selected = next
      let saved = false
      try {
        await hooks.changed()
        signal.throwIfAborted()
        await save(marker, next ? basename(next.dir) : '')
        saved = true
        signal.throwIfAborted()
      } catch (error) {
        selected = previous
        try {
          if (saved) await save(marker, previous ? basename(previous.dir) : '')
        } finally {
          await hooks.changed()
        }
        throw error
      }
    },
  })

  const transferring = () => variants.some((variant) => life.busy(`engine:${variant}`))
  async function update(detect: boolean) {
    if (detect && !transferring()) machine = await support(host)
    if (signal.aborted) return
    problem = undefined
    if (machine.compatible.length && !transferring()) {
      try {
        const next = await latest(host, signal)
        // A queued install must still have the same archive name and checksum after a restart.
        if (signal.aborted || transferring()) return
        if (!next.files.some((file) => machine.compatible.includes(file.variant)))
          throw new ReleaseError('当前版本没有适合本机的 Pi3D 引擎包，请检查 NVIDIA 驱动')
        release = next
        await save(cache, JSON.stringify(next))
      } catch (error) {
        if (signal.aborted) return
        problem = error instanceof ReleaseError ? error.message : '获取 Pi3D 版本列表失败，请检查网络和目录权限后重试'
        if (release) problem += '；显示已保存的版本列表'
      }
    }
    await life.refresh()
  }

  const refresh = (detect = true) => (refreshing ??= update(detect).finally(() => (refreshing = undefined)))

  async function start() {
    const [current, saved, hardware] = await Promise.all([
      readFile(marker, 'utf8').catch(missing),
      readFile(cache, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') host.log('无法读取 Pi3D 引擎版本缓存，将重新获取版本列表', 'debug')
      }),
      support(host),
    ])
    initial = current || undefined
    machine = hardware
    if (saved) {
      try {
        release = checked(JSON.parse(saved) as Release)
      } catch {
        host.log('Pi3D 引擎版本缓存无效，将重新获取版本列表', 'debug')
      }
    }
    await life.start()
    if (!signal.aborted && machine.compatible.length)
      void refresh(false).catch(() => host.log('无法刷新 Pi3D 引擎列表，请检查目录权限', 'warn'))
  }

  const library: EngineLibrary = {
    start: () => (opening ??= start()),
    dispose() {
      stop.abort()
      life.dispose()
    },
    state: () => ({
      ...life.state(),
      ...(release && { refreshed: release.refreshed }),
      ...(machine.unsupported && { unsupported: machine.unsupported }),
      ...(problem && { problem }),
    }),
    refresh: () => refresh(),
    onChange: (listener) => life.onChange(listener),
    download: (id) => life.download(id),
    cancel: (id) => life.cancel(id),
    use: (id) => life.use(id),
    remove: (id) => life.remove(id),
    prune: (id) => life.prune(id),
    busy: (id) => life.busy(id),
    changing: (id) => life.changing(id),
  }
  return { library, command: () => (selected ? server(selected.dir) : undefined) }
}
