import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findToolFolders, webuiFlags, yamlFolders } from './toolFolders'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-tools-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function put(path: string, text = ''): Promise<void> {
  await mkdir(join(dir, path, '..'), { recursive: true })
  await writeFile(join(dir, path), text)
}

describe('findToolFolders', () => {
  it('finds a ComfyUI install by its files, with its models folder and the folders its yaml adds', async () => {
    await put('apps/ComfyUI/main.py')
    await put('apps/ComfyUI/folder_paths.py')
    await mkdir(join(dir, 'apps/ComfyUI/models'))
    await mkdir(join(dir, 'shared/loras'), { recursive: true })
    await put('apps/ComfyUI/extra_model_paths.yaml', `shared:\n  base_path: ${join(dir, 'shared')}\n  loras: |\n    loras\n    gone\n`)
    expect(await findToolFolders([join(dir, 'apps')], [])).toEqual([
      { path: join(dir, 'apps/ComfyUI/models'), tool: 'ComfyUI' },
      { path: join(dir, 'shared/loras'), tool: 'ComfyUI' },
    ])
  })

  it('finds Forge, and the folder its webui-user.sh points the checkpoints to', async () => {
    await put('forge/launch.py')
    await put('forge/webui.py')
    await mkdir(join(dir, 'forge/modules_forge'))
    await mkdir(join(dir, 'forge/models'))
    await mkdir(join(dir, 'ckpt'))
    await put('forge/webui-user.sh', `export COMMANDLINE_ARGS="--xformers --ckpt-dir '${join(dir, 'ckpt')}'"\n`)
    expect(await findToolFolders([dir], [])).toEqual([
      { path: join(dir, 'forge/models'), tool: 'Forge' },
      { path: join(dir, 'ckpt'), tool: 'Forge' },
    ])
  })

  it('finds the models of ComfyUI Desktop from its config', async () => {
    await mkdir(join(dir, 'base/models'), { recursive: true })
    await put('profile/config.json', JSON.stringify({ basePath: join(dir, 'base') }))
    expect(await findToolFolders([], [join(dir, 'profile')])).toEqual([{ path: join(dir, 'base/models'), tool: 'ComfyUI Desktop' }])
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
