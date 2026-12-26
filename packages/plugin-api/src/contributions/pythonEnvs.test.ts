import { describe, expect, it } from 'vitest'
import { contributesSchema } from '.'

const env = { id: 'diffusers', name: 'Diffusers 运行环境', project: 'python/', python: '3.12', torch: true }

describe('pythonEnvs', () => {
  it('accepts an environment whose project is a folder of the plugin', () => {
    expect(contributesSchema.parse({ pythonEnvs: [{ ...env, note: '约 5.5 GB' }] }).pythonEnvs).toEqual([{ ...env, note: '约 5.5 GB' }])
  })

  it('allows a starter plan to use a shared environment or one of its own, never another backend’s', () => {
    const backends = [
      { id: 'local', name: '本机' },
      { id: 'other', name: '其他' },
    ]
    const plan = {
      id: 'start',
      name: '开始',
      env: env.id,
      backend: 'local',
      page: 'https://example.com/model',
      vramGb: 6,
      licence: { id: 'MIT', name: 'MIT', commercial: true },
    }
    const parse = (pythonEnv: typeof env & { backend?: string }) =>
      contributesSchema.safeParse({ backends, pythonEnvs: [pythonEnv], starterPlans: [plan] })
    expect(parse(env).success).toBe(true)
    expect(parse({ ...env, backend: 'local' }).data?.pythonEnvs?.[0]?.backend).toBe('local')
    expect(parse({ ...env, backend: 'other' }).error?.issues.map((i) => i.path.join('.'))).toEqual(['starterPlans.0.env'])
  })

  it.each<[string, unknown, string]>([
    ['a project above the plugin folder', [{ ...env, project: '../other/python' }], 'pythonEnvs.0.project'],
    ['a project climbing out midway', [{ ...env, project: 'python/../../x' }], 'pythonEnvs.0.project'],
    ['an absolute project', [{ ...env, project: '/opt/python' }], 'pythonEnvs.0.project'],
    ['a Windows drive project', [{ ...env, project: 'C:\\python' }], 'pythonEnvs.0.project'],
    ['a missing project', [{ ...env, project: undefined }], 'pythonEnvs.0.project'],
    ['a missing name', [{ ...env, name: undefined }], 'pythonEnvs.0.name'],
    ['a missing torch', [{ ...env, torch: undefined }], 'pythonEnvs.0.torch'],
    ['an undeclared backend', [{ ...env, backend: 'other' }], 'pythonEnvs.0.backend'],
    ['a Python with a patch version', [{ ...env, python: '3.12.7' }], 'pythonEnvs.0.python'],
    ['an id that is no folder name', [{ ...env, id: 'Diffusers/1' }], 'pythonEnvs.0.id'],
    ['two environments with one id', [env, env], 'pythonEnvs'],
  ])('refuses %s at that field', (_, pythonEnvs, path) => {
    const issues = contributesSchema.safeParse({ pythonEnvs }).error?.issues ?? []
    expect(issues.map((i) => i.path.join('.'))).toEqual([path])
  })
})
