import { totalmem } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { GpuDevice } from '@picreation/plugin-api'
import type { Machine } from '../runtimes'
import { Gpu, probeGpus, probeProcesses } from './probe'

const QUERY = 'nvidia-smi --query-gpu=index,uuid,name,compute_cap,driver_version,memory.total,memory.used --format=csv,noheader,nounits'
const OLD_QUERY = 'nvidia-smi --query-gpu=index,uuid,name,driver_version,memory.total,memory.used --format=csv,noheader,nounits'
const MEMORY = 'nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits'
const APPS = 'nvidia-smi --query-compute-apps=pid,process_name,used_memory,gpu_uuid --format=csv,noheader,nounits'
const MIB = 2 ** 20

/** A machine whose programs give these answers, in turn when there are several; HANGS is one killed for its time. */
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
      const given = answers[line]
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

describe('probeGpus', () => {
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
  ])('reads %s', async (_, m, devices) => {
    expect(await probeGpus(m)).toEqual(devices)
  })

  it('tells the user to try again when nvidia-smi does not answer in time, rather than saying there is no GPU', async () => {
    await expect(probeGpus(machine({ [QUERY]: HANGS }))).rejects.toThrow('nvidia-smi 6 秒内没有回答，无法确认显卡，请稍后重试')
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
    expect(m.asked).toEqual([QUERY, MEMORY, MEMORY])
  })

  it('asks again after a probe that timed out', async () => {
    const gpu = new Gpu(machine({ [QUERY]: [HANGS, '0, GPU-a1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, 580.95.05, 16376, 1024\n'] }))
    await expect(gpu.devices()).rejects.toThrow('nvidia-smi')
    expect(await gpu.devices()).toEqual([LAPTOP])
  })
})
