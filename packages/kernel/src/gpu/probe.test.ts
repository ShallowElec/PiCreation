import { totalmem } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { GpuDevice } from '@picreation/plugin-api'
import type { Machine } from '../runtimes'
import { Gpu, probeProcesses } from './probe'

const QUERY = 'nvidia-smi --query-gpu=index,uuid,name,compute_cap,driver_version,memory.total,memory.used --format=csv,noheader,nounits'
const OLD_QUERY = 'nvidia-smi --query-gpu=index,uuid,name,driver_version,memory.total,memory.used --format=csv,noheader,nounits'
const MEMORY = 'nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits'
const APPS = 'nvidia-smi --query-compute-apps=pid,process_name,used_memory,gpu_uuid --format=csv,noheader,nounits'
const MIB = 2 ** 20

/**
 * A machine whose programs give these answers, in turn when there are several, to one line or, by the program's name
 * alone, to any; HANGS is one killed for its time.
 */
const HANGS = Symbol('hangs')
type Answer = string | typeof HANGS
function machine(answers: Record<string, Answer | Answer[]>, platform: NodeJS.Platform = 'linux'): Machine & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    platform,
    arch: 'x64',
    env: {},
    run: async (command, args, options) => {
      const line = [command, ...args].join(' ')
      asked.push(line)
      const given = answers[line] ?? answers[command]
      const answer = Array.isArray(given) ? given.shift() : given
      if (answer === HANGS) {
        if (options?.timedOut) throw new Error(options.timedOut)
        return null
      }
      return answer ?? null
    },
    exists: async () => false,
    contains: async () => false,
  }
}

const LAPTOP: GpuDevice = {
  index: 0,
  uuid: 'GPU-a1',
  name: 'NVIDIA GeForce RTX 4090 Laptop GPU',
  vendor: 'nvidia',
  driver: '580.95.05',
  computeCapability: '8.9',
  totalBytes: 16376 * MIB,
  usedBytes: 1024 * MIB,
}

const { usedBytes: _, ...UNKNOWN_USE } = LAPTOP

const GIB = 2 ** 30

/** What the drivers of these cards say on Linux, as the shell that reads them prints it. */
const AMD_FILES = `amdgpu/0000:03:00.0/device:0x744c
amdgpu/0000:65:00.0/device:0x687f
amdgpu/0000:7a:00.0/device:0x164e
amdgpu/0000:03:00.0/revision:0xc8
amdgpu/0000:65:00.0/revision:0xc3
amdgpu/0000:7a:00.0/revision:0xc1
amdgpu/0000:03:00.0/mem_info_vram_total:25753026560
amdgpu/0000:03:00.0/mem_info_vram_used:1287651328
amdgpu/0000:65:00.0/mem_info_vram_total:8573157376
amdgpu/0000:65:00.0/mem_info_vram_used:104857600
amdgpu/0000:65:00.0/mem_info_vram_vendor:samsung
amdgpu/0000:7a:00.0/mem_info_vram_total:8589934592
amdgpu/0000:7a:00.0/mem_info_vram_used:41943040
amdgpu/0000:7a:00.0/mem_info_vram_vendor:unknown
amdgpu/0000:03:00.0/mem_busy_percent
`
const INTEL_FILES = `i915/0000:00:02.0/resource2_resize:0000000000003f00
i915/0000:08:00.0/resource2_resize:0000000000007f00
i915/0000:0a:00.0/resource2_resize:0000000000003f00
i915/0000:0b:00.0/resource2_resize:0000000000001f00
xe/0000:0c:00.0/resource2_resize:0000000000007f00
/sys/fs/cgroup/dmem.capacity:drm/0000:0c:00.0/vram0 12809404416
`
const AMD_NAMES = '744C,\tC0,\tAMD Radeon Pro W7900\n744C,\tC8,\tAMD Radeon RX 7900 XTX\n'
const USED = 'cat /sys/bus/pci/drivers/amdgpu/0000:03:00.0/mem_info_vram_used'
const database = (slot: string) => `udevadm info --query=property --path=/sys/bus/pci/devices/${slot}`

const RADEON = { index: 0, name: 'AMD Radeon RX 7900 XTX', vendor: 'other', totalBytes: 25753026560, usedBytes: 1287651328 } as const

/** What the registry of a Windows computer says of its display adapters: by key, a name, a PCI id and a memory size. */
function registry(adapters: [name: string, id: string, memory?: string][]): Record<string, string> {
  const key = (i: number) => `SYSTEM\\CurrentControlSet\\Control\\Video\\{0F4D21A7-1C6B-11F0-9D2A-00155D0A000${i}}`
  const values = adapters.map(([name, id, memory], i) => [
    `reg query HKLM\\${key(i)}\\0000`,
    [
      '',
      `HKEY_LOCAL_MACHINE\\${key(i)}\\0000`,
      `    DriverDesc    REG_SZ    ${name}`,
      `    MatchingDeviceId    REG_SZ    ${id}`,
      ...(memory ? [`    HardwareInformation.qwMemorySize    REG_QWORD    ${memory}`] : []),
      '',
    ].join('\r\n'),
  ])
  // An adapter has an entry for each screen it drives.
  const entries = adapters.flatMap((_, i) => [0, 1].map((screen) => `\\Registry\\Machine\\${key(i)}\\000${screen}`))
  const map = entries.map((entry, i) => `    \\Device\\Video${i}    REG_SZ    ${entry}`).join('\r\n')
  return { 'reg query HKLM\\HARDWARE\\DEVICEMAP\\VIDEO': `\r\n${map}\r\n`, ...Object.fromEntries(values) }
}

describe('Gpu.devices', () => {
  it.each<[string, Machine, GpuDevice[]]>([
    ['one NVIDIA GPU', machine({ [QUERY]: '0, GPU-a1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, 580.95.05, 16376, 1024\n' }), [LAPTOP]],
    [
      'two NVIDIA GPUs',
      machine({
        [QUERY]:
          '0, GPU-a1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, 580.95.05, 16376, 1024\r\n1, GPU-b2, NVIDIA RTX A2000, 8.6, 580.95.05, 6138, 5\r\n',
      }),
      [
        LAPTOP,
        {
          index: 1,
          uuid: 'GPU-b2',
          name: 'NVIDIA RTX A2000',
          vendor: 'nvidia',
          driver: '580.95.05',
          computeCapability: '8.6',
          totalBytes: 6138 * MIB,
          usedBytes: 5 * MIB,
        },
      ],
    ],
    [
      'memory in use it does not report',
      machine({ [QUERY]: '0, GPU-a1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, 580.95.05, 16376, [N/A]\n' }),
      [UNKNOWN_USE],
    ],
    [
      'a GPU with no memory of its own',
      machine({ [QUERY]: '0, GPU-c3, NVIDIA GB10, 12.1, 580.95.05, [N/A], [N/A]\n' }),
      [
        {
          index: 0,
          uuid: 'GPU-c3',
          name: 'NVIDIA GB10',
          vendor: 'nvidia',
          driver: '580.95.05',
          computeCapability: '12.1',
          totalBytes: totalmem(),
          unified: true,
        },
      ],
    ],
    [
      'a driver too old for the compute capability field',
      machine({ [OLD_QUERY]: '0, GPU-d4, NVIDIA GeForce GTX 780, 470.256.02, 3072, 300\n' }),
      [
        {
          index: 0,
          uuid: 'GPU-d4',
          name: 'NVIDIA GeForce GTX 780',
          vendor: 'nvidia',
          driver: '470.256.02',
          totalBytes: 3072 * MIB,
          usedBytes: 300 * MIB,
        },
      ],
    ],
    ['no nvidia-smi or no driver', machine({}), []],
    [
      'a Mac',
      machine({ 'sysctl -n machdep.cpu.brand_string': 'Apple M3 Max\n' }, 'darwin'),
      [{ index: 0, name: 'Apple M3 Max', vendor: 'apple', totalBytes: totalmem(), unified: true }],
    ],
    [
      'AMD cards on Linux, without the GPU inside the processor',
      machine({
        sh: AMD_FILES,
        'cat /usr/share/libdrm/amdgpu.ids': AMD_NAMES,
        [database('0000:65:00.0')]: 'DRIVER=amdgpu\nID_MODEL_FROM_DATABASE=Vega 10 XL/XT [Radeon RX Vega 56/64]\n',
      }),
      [RADEON, { index: 1, name: 'AMD Radeon RX Vega 56/64', vendor: 'other', totalBytes: 8573157376, usedBytes: 104857600 }],
    ],
    [
      'Intel cards on Linux, without the GPU inside the processor',
      machine({ sh: INTEL_FILES, [database('0000:0c:00.0')]: 'ID_MODEL_FROM_DATABASE=Battlemage G21 [Arc B580]\n' }),
      [
        // Their driver tells no size but by a power of two, 16, 8 and 4 GiB, and nothing here knows their names.
        { index: 0, name: 'Intel', vendor: 'other', totalBytes: 12 * GIB, mostBytes: 16 * GIB },
        { index: 1, name: 'Intel', vendor: 'other', totalBytes: 6 * GIB, mostBytes: 8 * GIB },
        { index: 2, name: 'Intel', vendor: 'other', totalBytes: 4 * GIB },
        { index: 3, name: 'Intel Arc B580', vendor: 'other', totalBytes: 12809404416 },
      ],
    ],
    [
      'an AMD card beside an NVIDIA one',
      machine({
        [QUERY]: '0, GPU-a1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, 580.95.05, 16376, 1024\n',
        sh: AMD_FILES.replaceAll(/^.*:(65|7a):.*\n/gm, ''),
        'cat /usr/share/libdrm/amdgpu.ids': AMD_NAMES,
      }),
      [LAPTOP, { ...RADEON, index: 1 }],
    ],
    [
      'AMD and Intel cards on Windows, without GPUs inside processors and other makers’ adapters',
      machine(
        registry([
          ['AMD Radeon RX 7800 XT', 'PCI\\VEN_1002&DEV_747E&REV_C8', '0x400000000'],
          ['AMD Radeon(TM) Graphics', 'PCI\\VEN_1002&DEV_164E', '0x200000000'],
          ['AMD Radeon(TM) 8060S Graphics', 'PCI\\VEN_1002&DEV_1586', '0x1000000000'],
          ['Intel(R) Arc(TM) A770 Graphics', 'PCI\\VEN_8086&DEV_56A0', '0x400000000'],
          ['Intel(R) Arc(TM) Graphics', 'PCI\\VEN_8086&DEV_7D55', '0x8000000'],
          ['Intel(R) UHD Graphics 770', 'PCI\\VEN_8086&DEV_4680'],
          ['NVIDIA GeForce RTX 4090', 'PCI\\VEN_10DE&DEV_2684', '0x600000000'],
        ]),
        'win32',
      ),
      [
        { index: 0, name: 'AMD Radeon RX 7800 XT', vendor: 'other', totalBytes: 16 * GIB },
        { index: 1, name: 'Intel Arc A770 Graphics', vendor: 'other', totalBytes: 16 * GIB },
      ],
    ],
  ])('reads %s', async (_, m, devices) => {
    expect(await new Gpu(m).devices()).toEqual(devices)
  })

  it('tells the user to try again when nvidia-smi does not answer in time, rather than saying there is no GPU', async () => {
    await expect(new Gpu(machine({ [QUERY]: HANGS })).devices()).rejects.toThrow('nvidia-smi 6 秒内没有回答，无法确认显卡，请稍后重试')
  })
})

describe('probeProcesses', () => {
  it('reads each program’s memory, undefined where the driver does not attribute it', async () => {
    const m = machine({ [APPS]: '4242, /usr/bin/python3, 9000, GPU-a1\n77, C:\\Program Files\\Blender\\blender.exe, [N/A], GPU-a1\n' })
    expect(await probeProcesses(m)).toEqual([
      { pid: 4242, name: 'python3', device: 'GPU-a1', bytes: 9000 * MIB },
      { pid: 77, name: 'blender.exe', device: 'GPU-a1' },
    ])
  })

  it.each([
    // On Linux the driver gives the whole command line, commas and all; a browser's arguments hold folders of their own.
    ['/opt/google/chrome/chrome --type=gpu-process --user-data-dir=/home/someone/.config/chrome --field-trial-handle=3,i,1', 'chrome'],
    ['python3 /home/someone/ComfyUI/main.py --listen 0.0.0.0', 'python3'],
    ['C:\\Program Files\\Krita\\krita.exe', 'krita.exe'],
  ])('names a program by the program alone, never its folder or arguments (%s)', async (started, name) => {
    expect(await probeProcesses(machine({ [APPS]: `1, ${started}, 512, GPU-a1\n` }))).toEqual([
      { pid: 1, name, device: 'GPU-a1', bytes: 512 * MIB },
    ])
  })
})

describe('Gpu', () => {
  it('asks the driver what does not change once and the memory in use at every call', async () => {
    const m = machine({
      [QUERY]: '0, GPU-a1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, 580.95.05, 16376, 1024\n',
      [MEMORY]: ['0, 15000\n', '0, [N/A]\n'],
    })
    const gpu = new Gpu(m)
    const calls = [await gpu.devices(), await gpu.devices(), await gpu.devices()]
    expect(calls.map((devices) => devices[0]?.usedBytes)).toEqual([1024 * MIB, 15000 * MIB, undefined])
    expect(m.asked.filter((line) => line.startsWith('nvidia-smi'))).toEqual([QUERY, MEMORY, MEMORY])
  })

  it('reads an AMD card’s memory in use at every call', async () => {
    const m = machine({ sh: AMD_FILES, [USED]: ['3221225472\n'] })
    const gpu = new Gpu(m)
    const calls = [await gpu.devices(), await gpu.devices(), await gpu.devices()]
    // The last look fails, as when the card was taken away.
    expect(calls.map((devices) => devices[0]?.usedBytes)).toEqual([1287651328, 3 * GIB, undefined])
    expect(m.asked.filter((line) => line.startsWith('sh'))).toHaveLength(1)
  })

  it('asks again after a probe that timed out', async () => {
    const gpu = new Gpu(machine({ [QUERY]: [HANGS, '0, GPU-a1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, 580.95.05, 16376, 1024\n'] }))
    await expect(gpu.devices()).rejects.toThrow('nvidia-smi')
    expect(await gpu.devices()).toEqual([LAPTOP])
  })
})
