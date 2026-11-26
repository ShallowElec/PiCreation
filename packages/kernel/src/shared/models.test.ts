import { describe, expect, it } from 'vitest'
import type { ModelEntry } from '@picreation/plugin-api'
import { autoV2, entryFor } from './models'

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

describe('autoV2', () => {
  it('is the first ten hex digits of the SHA-256, lowercase', () => {
    expect(autoV2('31E35C80FC4829D14F90153F4C74CD59C90B779F6AFE05A74CD6FFD4BFFDDC3A')).toBe('31e35c80fc')
  })
})
