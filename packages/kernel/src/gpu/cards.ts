/**
 * AMD's and Intel's graphics cards, as their drivers publish them: in sysfs and the device memory cgroup on Linux, in
 * the registry on Windows. A GPU inside the processor is left out, as the memory it has is the computer's.
 */
import type { Machine } from '../runtimes'

export interface Card {
  name: string
  totalBytes: number
  mostBytes?: number
  usedBytes?: number
  /** The file that says what is in use of it, where its driver keeps one. */
  used?: string
}

const DRIVERS = '/sys/bus/pci/drivers'
/** libdrm's names of AMD's cards, which share a device id and differ by revision. */
const AMD_NAMES = '/usr/share/libdrm/amdgpu.ids'
/** Where the GPU inside an Intel processor always is. */
const INSIDE_INTEL = '0000:00:02.0'
/**
 * Prints what the drivers say of their cards, a file a line. amdgpu has `mem_busy_percent` only for a card with memory
 * of its own; it is looked for and not read, as that wakes a card asleep. A container sees the host's cards, and can use
 * none without /dev/dri.
 */
const LOOK = `[ -d /dev/dri ] && cd ${DRIVERS} || exit 0
grep -sH '' amdgpu/*:*/device amdgpu/*:*/revision amdgpu/*:*/mem_info_vram_* i915/*:*/resource2_resize xe/*:*/resource2_resize /sys/fs/cgroup/dmem.capacity
ls -d amdgpu/*:*/mem_busy_percent
exit 0`

/** The name of the GPU at `slot` in the hardware database, such as `Battlemage G21 [Arc B580]`, else its maker's alone. */
async function named(m: Machine, maker: string, slot: string): Promise<string> {
  const known = await m.run('udevadm', ['info', '--query=property', `--path=/sys/bus/pci/devices/${slot}`])
  const model = /^ID_MODEL_FROM_DATABASE=(.+)$/m.exec(known ?? '')?.[1]
  return model ? `${maker} ${/\[(.+)\]/.exec(model)?.[1] ?? model}` : maker
}

async function onLinux(m: Machine): Promise<Card[]> {
  const said = (await m.run('sh', ['-c', LOOK])) ?? ''
  const found = new Map<string, Record<string, string>>()
  for (const [, driver, slot, file, value] of said.matchAll(/^(\w+)\/([\da-f:.]+)\/(\w+)(?::(.*))?$/gm))
    found.set(slot!, { ...found.get(slot!), driver: driver!, [file!]: value ?? '' })
  const cards = [...found].map(async ([slot, files]): Promise<Card | null> => {
    if (files.driver === 'amdgpu') {
      // Vega 10 has memory of its own and no `mem_busy_percent`, and names who made the memory.
      if (files.mem_busy_percent === undefined && (files.mem_info_vram_vendor ?? 'unknown') === 'unknown') return null
      const ids = `${files.device?.slice(2)},\\s*${files.revision?.slice(2)}`
      const name = new RegExp(`^${ids},\\s*(.+?)\\s*$`, 'im').exec((await m.run('cat', [AMD_NAMES])) ?? '')?.[1]
      return {
        name: name ?? (await named(m, 'AMD', slot)),
        totalBytes: Number(files.mem_info_vram_total),
        usedBytes: Number(files.mem_info_vram_used),
        used: `${DRIVERS}/amdgpu/${slot}/mem_info_vram_used`,
      }
    }
    if (slot === INSIDE_INTEL) return null
    // i915 does not say how much memory a card has. The largest window the card can open on it, a bit for each size from
    // 1 MiB up, is as large, or the next power of two: one of 8 GiB is a card's of 6 or 8, and one of 16 a card's of 12
    // or 16. The smaller counts, as a model too large for a card fails only after gigabytes of download, and the larger
    // goes with it, as it takes no model away from a card that may run it.
    const capacity = new RegExp(`:drm/${slot}/vram0 (\\d+)$`, 'm').exec(said)?.[1]
    const window = 2 ** (20 + Math.floor(Math.log2(parseInt(files.resource2_resize!, 16))))
    const name = await named(m, 'Intel', slot)
    if (capacity) return { name, totalBytes: Number(capacity) }
    return window < 8 * 2 ** 30 ? { name, totalBytes: window } : { name, totalBytes: 0.75 * window, mostBytes: window }
  })
  return (await Promise.all(cards)).filter((card) => card !== null)
}

/** The adapters Windows found when it last started; the drivers' own keys keep a card that was taken out. */
const ADAPTERS = 'HKLM\\HARDWARE\\DEVICEMAP\\VIDEO'
/** AMD's names for the GPUs inside its processors, which may be given gigabytes of the computer's memory. */
const INSIDE_AMD = /Custom GPU|Radeon Graphics|\bR\dE? Graphics|\b(\d{3}M|80\d\dS)\b|Vega [\d /]+Graphics/i
/** Less than any card a model runs on has, and more than Intel's driver gives the GPU inside a processor. */
const SMALLEST = 3 * 2 ** 30

async function onWindows(m: Machine): Promise<Card[]> {
  const adapters = (await m.run('reg', ['query', ADAPTERS])) ?? ''
  const keys = new Set(
    [...adapters.matchAll(/\\Registry\\Machine\\(\S+\\Control\\Video\\\{[\da-f-]+\}\\0000)\s*$/gim)].map(([, key]) => key!),
  )
  const cards = [...keys].map(async (key): Promise<Card | null> => {
    const said = (await m.run('reg', ['query', `HKLM\\${key}`])) ?? ''
    const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+?)\\s*$`, 'im').exec(said)?.[1]
    const name = value('DriverDesc')
      ?.replace(/\((TM|R)\)/gi, '')
      .replace(/\s+/g, ' ')
    const totalBytes = Number(value('HardwareInformation\\.qwMemorySize'))
    if (!name || !/VEN_(1002|8086)/i.test(value('MatchingDeviceId') ?? '') || !(totalBytes >= SMALLEST)) return null
    return INSIDE_AMD.test(name) ? null : { name, totalBytes }
  })
  return (await Promise.all(cards)).filter((card) => card !== null)
}

/** The cards of the machine's other makers than NVIDIA; [] without one, or where their drivers do not say. */
export async function probeCards(m: Machine): Promise<Card[]> {
  if (m.platform === 'linux') return onLinux(m)
  return m.platform === 'win32' ? onWindows(m) : []
}

/** What is in use of `card` now; undefined where its driver does not say. */
export async function inUseOf(m: Machine, { used }: Card): Promise<number | undefined> {
  const said = used && (await m.run('cat', [used]))
  return said ? Number(said) : undefined
}
