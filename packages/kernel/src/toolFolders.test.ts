import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Manifest, ToolFolders } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findToolFolders, webuiFlags, yamlFolders } from './toolFolders'

/** The tool folders a built-in plugin contributes. */
const declaredBy = (folder: string): ToolFolders[] =>
  (JSON.parse(readFileSync(new URL(`../../../plugins/${folder}/manifest.json`, import.meta.url), 'utf8')) as Manifest).contributes
    ?.toolFolders ?? []
const BUILT_IN = declaredBy('models-basic')

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-tools-'))
  // The home folder and the variables the built-in rules start at are the test's, so nothing of this machine is found.
  vi.stubEnv('HOME', dir)
  vi.stubEnv('USERPROFILE', dir)
  for (const name of ['XDG_CONFIG_HOME', 'APPDATA', 'HF_HOME', 'HF_HUB_CACHE', 'INVOKEAI_ROOT']) vi.stubEnv(name, undefined)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

async function put(path: string, text = ''): Promise<void> {
  await mkdir(join(dir, path, '..'), { recursive: true })
  await writeFile(join(dir, path), text)
}

describe('findToolFolders', () => {
  it('finds a ComfyUI install by the common models plugin’s rule, with its models folder and the folders its yaml adds', async () => {
    await put('apps/ComfyUI/main.py')
    await put('apps/ComfyUI/folder_paths.py')
    await mkdir(join(dir, 'apps/ComfyUI/models'))
    await mkdir(join(dir, 'shared/loras'), { recursive: true })
    await put('apps/ComfyUI/extra_model_paths.yaml', `shared:\n  base_path: ${join(dir, 'shared')}\n  loras: |\n    loras\n    gone\n`)
    expect(await findToolFolders([join(dir, 'apps')], BUILT_IN)).toEqual([
      { path: join(dir, 'apps/ComfyUI/models'), tool: 'ComfyUI' },
      { path: join(dir, 'shared/loras'), tool: 'ComfyUI' },
    ])
  })

  it.each([
    ['Forge', true],
    ['Stable Diffusion WebUI', false],
  ])('finds %s by the common models plugin’s rules, and the folders its webui-user.sh points to', async (tool, forge) => {
    await put('sd/webui/launch.py')
    await put('sd/webui/webui.py')
    if (forge) await mkdir(join(dir, 'sd/webui/modules_forge'))
    await mkdir(join(dir, 'sd/webui/models'))
    await mkdir(join(dir, 'ckpt'))
    await mkdir(join(dir, 'data/models'), { recursive: true })
    await put('sd/webui/webui-user.sh', `export COMMANDLINE_ARGS="--xformers --ckpt-dir '${join(dir, 'ckpt')}' --data-dir ../../data"\n`)
    expect(await findToolFolders([dir], BUILT_IN)).toEqual([
      { path: join(dir, 'sd/webui/models'), tool },
      { path: join(dir, 'ckpt'), tool },
      { path: join(dir, 'data/models'), tool },
    ])
  })

  it('finds the models of ComfyUI Desktop from its config, in the profile folder the common models plugin names', async () => {
    await mkdir(join(dir, 'base/models'), { recursive: true })
    const profile = { linux: '.config/ComfyUI', darwin: 'Library/Application Support/ComfyUI' }[process.platform as string] ?? 'ComfyUI'
    vi.stubEnv('APPDATA', dir)
    await put(`${profile}/config.json`, JSON.stringify({ basePath: join(dir, 'base') }))
    expect(await findToolFolders([], BUILT_IN)).toEqual([{ path: join(dir, 'base/models'), tool: 'ComfyUI Desktop' }])
  })

  it('finds the ComfyUI inside a portable build’s folder', async () => {
    await put('apps/ComfyUI_windows_portable/ComfyUI/main.py')
    await put('apps/ComfyUI_windows_portable/ComfyUI/folder_paths.py')
    await mkdir(join(dir, 'apps/ComfyUI_windows_portable/ComfyUI/models'))
    expect(await findToolFolders([join(dir, 'apps')], BUILT_IN)).toEqual([
      { path: join(dir, 'apps/ComfyUI_windows_portable/ComfyUI/models'), tool: 'ComfyUI' },
    ])
  })

  it('finds the LoRA folder a webui-user.bat names with --lora-dir', async () => {
    await put('sd/webui/launch.py')
    await put('sd/webui/webui.py')
    await mkdir(join(dir, 'loras'))
    await put('sd/webui/webui-user.bat', `@echo off\nset COMMANDLINE_ARGS=--api --lora-dir "${join(dir, 'loras')}"\ncall webui.bat\n`)
    expect(await findToolFolders([dir], BUILT_IN)).toEqual([{ path: join(dir, 'loras'), tool: 'Stable Diffusion WebUI' }])
  })

  it('finds the folders ComfyUI Desktop’s extra_models_config.yaml adds', async () => {
    const profile = { linux: '.config/ComfyUI', darwin: 'Library/Application Support/ComfyUI' }[process.platform as string] ?? 'ComfyUI'
    vi.stubEnv('APPDATA', dir)
    await mkdir(join(dir, 'base/models'), { recursive: true })
    await mkdir(join(dir, 'A1111/models/Lora'), { recursive: true })
    await put(`${profile}/config.json`, JSON.stringify({ basePath: join(dir, 'base') }))
    await put(`${profile}/extra_models_config.yaml`, `a1111:\n  base_path: ${join(dir, 'A1111')}\n  loras: models/Lora\n`)
    expect(await findToolFolders([], BUILT_IN)).toEqual([
      { path: join(dir, 'base/models'), tool: 'ComfyUI Desktop' },
      { path: join(dir, 'A1111/models/Lora'), tool: 'ComfyUI Desktop' },
    ])
  })

  it.each([
    ['in the home folder', '.cache/huggingface/hub', undefined],
    ['where HF_HOME says', 'hf/hub', 'hf'],
  ])('finds the Hugging Face cache %s', async (_, hub, home) => {
    await mkdir(join(dir, hub), { recursive: true })
    if (home) vi.stubEnv('HF_HOME', join(dir, home))
    expect(await findToolFolders([], BUILT_IN)).toEqual([{ path: join(dir, hub), tool: 'Hugging Face 缓存' }])
  })

  it('keeps the folder below a flag inside the folder the flag names, whatever a declaration says', async () => {
    await put('tool/run.py')
    await put('tool/run.sh', `COMMANDLINE_ARGS="--ckpt-dir ${join(dir, 'tool/ckpt')}"\n`)
    await mkdir(join(dir, 'tool/ckpt'))
    // The manifest's schema refuses this declaration; the kernel does not lean on that alone.
    const climbing: ToolFolders = {
      id: 'tool',
      name: 'Tool',
      tool: 'Tool',
      installs: { marks: ['run.py'], configs: [{ file: 'run.sh', format: 'commandline-args', keys: { 'ckpt-dir': '../..' } }] },
    }
    expect(await findToolFolders([dir], [climbing])).toEqual([])
  })

  const root = process.platform === 'win32' ? 'C:\\' : '/'
  const system = process.platform === 'win32' ? (process.env['SystemRoot'] ?? 'C:\\Windows') : '/usr'
  it.each([
    ['a relative folder', '.', ''],
    ['the root', root, ''],
    ['a system folder', system, ''],
    ['a folder inside a system folder', system, '/share'],
  ])('leaves out a folder whose variable names %s', async (_, value, rest) => {
    vi.stubEnv('PICREATION_TEST_PLACE', value)
    const folder = { path: `$PICREATION_TEST_PLACE${rest}`, holds: ['model' as const] }
    expect(await findToolFolders([], [{ id: 'tool', name: 'Tool', tool: 'Tool', folders: [folder] }])).toEqual([])
  })

  it('finds the install of a tool a third plugin says how to find, at the places it names', async () => {
    await put('fooocus/entry_with_update.py')
    await mkdir(join(dir, 'fooocus/models/checkpoints'), { recursive: true })
    vi.stubEnv('PICREATION_TEST_ROOT', dir)
    const fooocus: ToolFolders = {
      id: 'fooocus',
      name: 'Fooocus',
      tool: 'Fooocus',
      installs: { marks: ['entry_with_update.py'], places: [{ path: '$PICREATION_TEST_ROOT/fooocus' }], models: ['models/checkpoints'] },
    }
    expect(await findToolFolders([], [...BUILT_IN, fooocus])).toEqual([{ path: join(dir, 'fooocus/models/checkpoints'), tool: 'Fooocus' }])
  })

  it('offers a declared folder that exists, under the tool its contribution names', async () => {
    await mkdir(join(dir, 'invoke/models'), { recursive: true })
    vi.stubEnv('PICREATION_TEST_ROOT', dir)
    const declared = [
      {
        id: 'invoke',
        name: 'Invoke',
        tool: 'Invoke',
        folders: [{ path: '$PICREATION_TEST_ROOT/invoke/models', holds: ['model' as const] }],
      },
    ]
    expect(await findToolFolders([], declared)).toEqual([{ path: join(dir, 'invoke/models'), tool: 'Invoke' }])
  })

  const elsewhere = process.platform === 'win32' ? 'linux' : 'win32'
  it.each([
    ['meant for another system', '$PICREATION_TEST_ROOT/models', [elsewhere] as const],
    ['under a variable that is not set', '$PICREATION_TEST_UNSET/models', undefined],
    ['missing', '$PICREATION_TEST_ROOT/gone', undefined],
  ])('leaves out a declared folder %s', async (_, path, os) => {
    await mkdir(join(dir, 'models'))
    vi.stubEnv('PICREATION_TEST_ROOT', dir)
    vi.stubEnv('PICREATION_TEST_UNSET', undefined)
    const folder = { path, holds: ['model' as const], ...(os ? { os: [...os] } : {}) }
    expect(await findToolFolders([], [{ id: 'tool', name: 'Tool', tool: 'Tool', folders: [folder] }])).toEqual([])
  })
})

describe('yamlFolders', () => {
  it('reads one folder per key and per block line, relative to the section base, and skips comments', () => {
    const yaml = 'a1111:\n  base_path: /sd\n  # vae: models/VAE\n  checkpoints: models/Stable-diffusion\n  is_default: true\n'
    expect(yamlFolders('/c/extra_model_paths.yaml', yaml)).toEqual(['/sd/models/Stable-diffusion'])
  })
})

describe('webuiFlags', () => {
  it.each([
    ['set COMMANDLINE_ARGS=--lora-dir D:\\loras --medvram', 'lora-dir', 'D:\\loras'],
    ['export COMMANDLINE_ARGS="--vae-dir=/v"', 'vae-dir', '/v'],
  ])('reads %s', (line, flag, value) => {
    expect(webuiFlags(line).get(flag)).toBe(value)
  })
})
