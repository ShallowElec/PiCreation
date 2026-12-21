import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { colabSd15Recipe, colabSd15Task } from './recipe'

let dir = ''
afterEach(() => rm(dir, { recursive: true, force: true }))

function png(width = 512, height = 512): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return bytes
}

async function checked(task = colabSd15Task({ prompt: 'foggy lighthouse', seed: 7 })) {
  dir = await mkdtemp(join(tmpdir(), 'picreation-colab-recipe-'))
  await Promise.all([
    writeFile(join(dir, colabSd15Recipe.script), task.script),
    writeFile(join(dir, colabSd15Recipe.task), task.task),
    writeFile(join(dir, colabSd15Recipe.requirements), task.requirements),
    writeFile(join(dir, colabSd15Recipe.input), png()),
  ])
  return spawnSync('python3', [colabSd15Recipe.script, '--check', '--check-root', dir], { cwd: dir, encoding: 'utf8' })
}

it('makes a fixed SD 1.5 task that the entrypoint validates without GPU packages', async () => {
  const task = colabSd15Task({ prompt: ' foggy lighthouse ', seed: 7 })
  expect(JSON.parse(task.task)).toEqual({
    model: colabSd15Recipe.model,
    revision: colabSd15Recipe.revision,
    prompt: 'foggy lighthouse',
    seed: 7,
    width: 512,
    height: 512,
    steps: 20,
    strength: 0.6,
    guidanceScale: 7.5,
    scheduler: 'DPMSolverMultistepScheduler',
  })
  const run = await checked(task)
  expect([run.status, run.stdout.trim(), run.stderr]).toEqual([0, 'validated SD 1.5 task', ''])
})

it.each([
  { prompt: '', seed: 1 },
  { prompt: 'picture', seed: -1 },
  { prompt: 'picture', seed: 0x1_0000_0000 },
])('refuses an unsafe task before it can name a remote command', (request) => {
  expect(() => colabSd15Task(request)).toThrow()
})

it('rejects a changed image size before importing Diffusers', async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-colab-recipe-'))
  const task = colabSd15Task({ prompt: 'foggy lighthouse', seed: 7 })
  await Promise.all([
    writeFile(join(dir, colabSd15Recipe.script), task.script),
    writeFile(join(dir, colabSd15Recipe.task), task.task),
    writeFile(join(dir, colabSd15Recipe.requirements), task.requirements),
    writeFile(join(dir, colabSd15Recipe.input), png(513)),
  ])
  const run = spawnSync('python3', [colabSd15Recipe.script, '--check', '--check-root', dir], { cwd: dir, encoding: 'utf8' })
  expect([run.status, run.stderr.trim()]).toEqual([1, 'input.png must be 512 by 512'])
})

it('ships the locked cu126 environment and has no arguments that choose code, a model, or an output location', () => {
  const { recipe, requirements, script } = colabSd15Task({ prompt: 'foggy lighthouse', seed: 7 })
  expect(recipe.remoteDir).toBe('/content')
  expect(requirements).toContain('--extra-index-url https://download.pytorch.org/whl/cu126')
  expect(requirements).toContain('torch==2.14.1+cu126')
  expect(requirements).toContain('diffusers==0.43.0')
  expect(script).toContain('set(parsed) != expected')
  expect(script).toContain('use_safetensors=True')
  expect(script).toContain('--require-hashes')
  expect(script).toContain('subprocess.run([str(prepared_python()), "-I", "-c", STATIC_BODY], check=True)')
  expect(script).toContain('ROOT = Path("/content")')
  expect(script).not.toContain('os.execv')
  expect(script).not.toContain('os.execve')
  expect(script).not.toContain('trust_remote_code')
  expect(script).not.toContain('shell=True')
})

it('installs into an isolated environment even when the notebook lacks ensurepip', async () => {
  await checked()
  const run = spawnSync(
    'python3',
    [
      '-c',
      `
import pathlib, runpy, subprocess, sys
from unittest.mock import patch
root = pathlib.Path.cwd()
entry = runpy.run_path(str(root / 'sd15_img2img.py'))
prepare = entry['prepared_python']
prepare.__globals__.update(VENV=root/'env', REQUIREMENTS=root/'sd15.requirements.txt')
def notebook(args, **kwargs):
    if args[1:3] == ['-m','venv'] and '--without-pip' not in args:
        raise RuntimeError("ensurepip is not available")
    if args[1:3] == ['-m','pip']:
        assert args[0] == sys.executable
        assert args[args.index('--python')+1] == str(root/'env/bin/python')
        assert '--require-hashes' in args
        (root/'installed').touch()
        return
    assert args[1:3] == ['-m','venv']
    (root/'env').mkdir()
with patch('subprocess.run', side_effect=notebook):
    assert prepare() == root/'env/bin/python'
assert (root/'installed').exists()
`,
    ],
    { cwd: dir, encoding: 'utf8' },
  )
  expect([run.status, run.stderr]).toEqual([0, ''])
})

it('runs the ordinary notebook entrypoint and passes the fixed task to the isolated interpreter', async () => {
  const task = colabSd15Task({ prompt: 'harbour', seed: 7 })
  await checked(task)
  const python = `
import pathlib, runpy, subprocess, sys
from unittest.mock import patch
root = pathlib.Path.cwd()
original = pathlib.Path
def path(name, *args):
    return root if name == '/content' else original(name, *args)
script = root / 'sd15_img2img.py'
sys.argv = [str(script)]
with patch('pathlib.Path', side_effect=path), patch('subprocess.run') as launch:
    (root / '.picreation-sd15-venv').mkdir()
    # Exercise the installed, cached environment without installing a package.
    import hashlib
    venv = root / '.picreation-sd15-venv'
    (venv / 'bin').mkdir()
    (venv / 'bin' / 'python').touch()
    (venv / '.picreation-sd15-requirements-sha256').write_text(hashlib.sha256((root/'sd15.requirements.txt').read_bytes()).hexdigest())
    runpy.run_path(str(script),run_name='__main__')
    assert launch.call_count == 1
    assert launch.call_args.args[0][0] == str(venv / 'bin' / 'python')
    assert '-I' in launch.call_args.args[0]
`
  const run = spawnSync('python3', ['-c', python], { cwd: dir, encoding: 'utf8' })
  expect([run.status, run.stderr]).toEqual([0, ''])
})
