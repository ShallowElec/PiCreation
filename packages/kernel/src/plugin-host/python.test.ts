import { expect, it } from 'vitest'
import { pythonClient } from './python.ts'

it('tells the listeners of the environment that changed, until they stop listening', () => {
  const python = pythonClient(async () => null)
  const heard: string[] = []
  const stop = python.service.onChange('torch', () => heard.push('torch'))
  python.service.onChange('comfyui', () => heard.push('comfyui'))
  python.topics['python.changed']({ id: 'torch' })
  stop()
  python.topics['python.changed']({ id: 'torch' })
  expect(heard).toEqual(['torch'])
})
