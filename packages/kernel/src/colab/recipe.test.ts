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

it.each([
  ['T4', 'Tesla T4', 'Tesla T40'],
  ['L4', 'NVIDIA L4', 'NVIDIA L40S'],
  ['A100', 'NVIDIA A100-SXM4-40GB', 'NVIDIA A1000'],
  ['H100', 'NVIDIA H100 80GB HBM3', 'NVIDIA A100-SXM4-80GB'],
  ['G4', 'NVIDIA RTX PRO 6000 Blackwell Server Edition', 'NVIDIA RTX 6000 Ada Generation'],
] as const)('accepts only a usable %s and selects its locked CUDA wheels', async (gpu, name, wrong) => {
  const task = colabSd15Task({ prompt: 'harbour', seed: 7 }, gpu)
  const build = gpu === 'G4' ? 'cu130' : 'cu126'
  expect(task.recipe.accelerator).toBe(gpu)
  expect(task.requirements).toContain(`--extra-index-url https://download.pytorch.org/whl/${build}`)
  expect(task.requirements).toContain(`torch==2.14.1+${build}`)
  expect(task.requirements).toContain(`torchvision==0.29.1+${build}`)
  expect(task.requirements).toContain('diffusers==0.43.0')
  expect((await checked(task)).status).toBe(0)
  const run = spawnSync(
    'python3',
    [
      '-c',
      `
import contextlib, io, pathlib, sys
from unittest.mock import Mock, patch
filename = "sd15_img2img.py"
script = pathlib.Path(filename).read_text(encoding="utf-8").replace("/content", ".")
torch, pil = Mock(), Mock()
pil.Image.open.side_effect = ValueError("ready to decode")
def device(name, gib):
    torch.cuda.is_available.return_value = bool(name)
    torch.cuda.get_device_name.return_value = name
    torch.cuda.get_device_properties.return_value.total_memory = gib * 1024**3
    with contextlib.redirect_stderr(io.StringIO()) as err:
        try:
            exec(script, {"__name__": "__main__", "__file__": filename})
        except SystemExit:
            return err.getvalue().strip()
with patch.dict(sys.modules, {"torch": torch, "diffusers": Mock(), "PIL": pil}):
    sys.argv = [filename, "--prepared"]
    assert device("${name}", 24) == "ready to decode"
    for name, memory in [("${wrong}", 24), ("${name}", 4), ("", 0)]:
        assert device(name, memory) == "Google Colab 的 GPU 或驱动不符合所选配置：${gpu}"
`,
    ],
    { cwd: dir, encoding: 'utf8' },
  )
  expect([run.status, run.stderr]).toEqual([0, ''])
})

const workspace = '864180c1-9ddb-41bb-821d-93212b381229'

it.each(['', '..', `${workspace}/../other`, `${workspace}"`])('rejects a non-UUID workspace %j', (path) => {
  expect(() => colabSd15Task({ prompt: 'harbour', seed: 7 }, 'T4', path)).toThrow()
})

it('isolates reusable jobs, rejects stale files and protects an occupied directory even on late cleanup', async () => {
  const first = colabSd15Task({ prompt: 'harbour', seed: 7 }, 'G4', workspace)
  const second = colabSd15Task({ prompt: 'other', seed: 8 }, 'G4', workspace)
  expect(first.recipe.remoteDir).toBe(`/content/picreation-${workspace}`)
  expect((await checked(first)).status).toBe(0)
  const run = spawnSync(
    'python3',
    [
      '-c',
      `
import json, pathlib, sys
from unittest.mock import patch
base = pathlib.Path.cwd()
root = base / "picreation-${workspace}"
prepare, cleanup, later, later_cleanup = json.load(sys.stdin)
notebook = {"__builtins__": __builtins__, "__file__": "mine.py", "main": 1, "Path": 2, "GPU": 3}
original = notebook.copy()
def cell(source):
    exec(source.replace("/content", base.as_posix()), notebook)
    assert notebook == original

(base / "result.png").write_bytes(b"user picture")
cell(prepare)
for name in ["task.json", "input.png", "sd15.requirements.txt", "sd15_img2img.py"]:
    (root / name).write_bytes((base / name).read_bytes())
script = (root / "sd15_img2img.py").read_text(encoding="utf-8")
try:
    cell(later)
    raise AssertionError("reused another job's files")
except FileExistsError:
    pass
cell(later_cleanup)
assert (root / "task.json").is_file()

with patch("subprocess.run") as launch:
    lock = root / "sd15.requirements.txt"
    pinned = lock.read_bytes()
    lock.write_bytes(pinned + b"# changed")
    try:
        cell(script)
        raise AssertionError("ran with a modified lock")
    except ValueError as error:
        assert "requirements file does not match" in str(error)
    lock.write_bytes(pinned)
    (root / "result.png").write_bytes(b"old")
    try:
        cell(script)
        raise AssertionError("accepted a stale result")
    except ValueError as error:
        assert "result.png already exists" in str(error)
    assert (root / "result.png").read_bytes() == b"old"
    launch.assert_not_called()
    (root / "result.png").unlink()
    def run(args, **kwargs):
        if "venv" in args:
            pathlib.Path(args[-1]).mkdir()
        elif "-c" in args:
            assert (root / "sd15_img2img.py").as_posix() in args[-1]
            (root / "result.png").write_bytes(b"fresh")
    launch.side_effect = run
    cell(script)
    assert (root / "result.png").read_bytes() == b"fresh"

cell(cleanup)
assert not root.exists()
cell(later)
try:
    cell(script)
    raise AssertionError("ran a stale script in another job's directory")
except ValueError as error:
    assert "workspace changed" in str(error)
cell(cleanup)
assert root.is_dir()
cell(later_cleanup)
assert not root.exists()
assert (base / "result.png").read_bytes() == b"user picture"
`,
    ],
    { cwd: dir, encoding: 'utf8', input: JSON.stringify([first.prepare, first.cleanup, second.prepare, second.cleanup]) },
  )
  expect([run.status, run.stderr]).toEqual([0, ''])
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
