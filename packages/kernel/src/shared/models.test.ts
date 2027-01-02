import { describe, expect, it } from 'vitest'
import type { Choice, ModelEntry } from '@picreation/plugin-api'
import type { Recipe } from './image'
import { autoV2, entryFor, entryOf, pathFreeRecipe, renamedRecipe, type LibraryEntry } from './models'

const entry = (path: string, copies: string[] = []): ModelEntry => ({
  id: `path:${path}`,
  path,
  copies,
  kind: 'model',
  format: 'safetensors',
  size: 1,
  modified: 0,
  downloaded: false,
  source: {},
  card: { name: path },
})

describe('entryFor', () => {
  const models = [entry('/models/a.safetensors', ['/comfy/a.safetensors']), entry('/models/b.safetensors')]

  it.each([
    ['the path it is used from', '/models/b.safetensors', '/models/b.safetensors'],
    ['one of its copies', '/comfy/a.safetensors', '/models/a.safetensors'],
    ['no file it lists', '/elsewhere/a.safetensors', undefined],
  ])('finds an entry by %s', (_, file, path) => {
    expect(entryFor(models, file)?.path).toBe(path)
  })
})

describe('entryOf', () => {
  const [a, b, remote] = ['a', 'b', 'c'].map((c) => c.repeat(64))
  const models: LibraryEntry[] = [
    { ...entry('/models/a.safetensors'), id: `sha256:${a}`, sha256: a },
    { ...entry('/models/b.safetensors'), id: `sha256:${b}`, sha256: b },
    { ...entry(''), path: undefined, id: `sha256:${remote}`, sha256: remote, machines: { 'm-a': { present: true, checkedAt: 0 } } },
  ]

  it.each<[string, Omit<Choice, 'id' | 'name'>, string | undefined]>([
    ['its SHA-256 over the path it names', { sha256: b, file: '/models/a.safetensors' }, b],
    ['a SHA-256 only a remote machine holds', { sha256: remote }, remote],
    ['the path it names when no entry has its SHA-256', { sha256: 'd'.repeat(64), file: '/models/a.safetensors' }, a],
    ['the path it names over its file name', { file: '/models/a.safetensors', fileName: 'b.safetensors' }, a],
    ['its file name when it names no path', { fileName: 'b.safetensors' }, b],
    ['its SHA-256 over a different file of the same name', { sha256: a, fileName: 'b.safetensors' }, a],
    ['no file of the same name but a different SHA-256', { sha256: 'd'.repeat(64), fileName: 'b.safetensors' }, undefined],
    ['a unique file name when the digest is incomplete', { sha256: 'd'.repeat(10), fileName: 'b.safetensors' }, b],
  ])('takes %s', (_, choice, sha256) => {
    expect(entryOf({ id: 'x', name: 'x', ...choice }, models)?.sha256).toBe(sha256)
  })
})

describe('autoV2', () => {
  it('is the first ten hex digits of the SHA-256, lowercase', () => {
    expect(autoV2('31E35C80FC4829D14F90153F4C74CD59C90B779F6AFE05A74CD6FFD4BFFDDC3A')).toBe('31e35c80fc')
  })
})

describe('the models a recipe’s field values were set for', () => {
  const flow = 'workflow:/home/a/flows/山水.json'
  const recipe: Recipe = {
    output: 'image',
    prompt: '',
    negative: '',
    model: flow,
    tier: 'high',
    vae: '',
    loras: [],
    sampler: 'euler',
    scheduler: 'normal',
    steps: 20,
    cfg: 3,
    shift: 5,
    seed: null,
    width: 1024,
    height: 1024,
    count: 1,
    duration: 5,
    fps: 24,
    strength: 0.6,
    control: { adapter: '', kind: 'depth', strength: 0.8, start: 0, end: 1 },
    refs: [],
    plugins: { 'acme.flow': { '6.text': '山', '3.seed': 7 } },
    modelFields: { 'acme.flow': { '6.text': { model: flow, title: '提示' }, '3.seed': { model: 'other', title: '种子' } } },
  }
  const origins = (r: Recipe) => Object.values(r.modelFields?.['acme.flow'] ?? {}).map((o) => o.model)

  it.each<[string, (r: Recipe) => Recipe, string]>([
    [
      'are named by the current id, as the recipe’s model is',
      (r) => renamedRecipe(r, (kind, id) => (kind === 'model' && id === flow ? 'flow:山水' : undefined)),
      'flow:山水',
    ],
    ['lose the path an id holds, as the recipe’s model does', (r) => pathFreeRecipe(r, { recipe: null, results: [] }), '山水'],
  ])('%s', (_, rename, now) => {
    const renamed = rename(recipe)
    expect({ model: renamed.model, origins: origins(renamed) }).toEqual({ model: now, origins: [now, 'other'] })
  })
})
