import type { Risk } from '@picreation/core'
import { expect, it } from 'vitest'
import { actions, personOnly } from './actionIndex'
import { billing, formats, installs, judge, type Act } from './acts'

const GB = 1024 ** 3

it.each<[string, Act, Risk[]]>([
  ['a run with nothing to install, which is asked about at its price', { does: 'run', spends: true, known: [installs(null)] }, []],
  ['a run that installs FFmpeg first', { does: 'run', spends: true, known: [installs({ name: 'FFmpeg' })] }, ['code']],
  [
    'a download that can hold no code and replaces nothing',
    { does: 'downloadModel', known: [formats(['a.safetensors', 'b.gguf']), { not: ['overwrite'] }] },
    [],
  ],
  ...['b.PTH', 'b.pt2', 'b.skops', 'b.pkl.zip', 'b', 'a.safetensors.exe'].map((name): [string, Act, Risk[]] => [
    `a download with ${name} in it, which is not known to be data`,
    { does: 'downloadModel', known: [formats(['a.safetensors', name])] },
    ['code', 'overwrite'],
  ]),
  ['a model moved to a machine that is not billed by the time', { does: 'runOn', known: [billing(undefined)] }, []],
  ['a model moved to one that is', { does: 'runOn', known: [billing('机房')] }, ['money']],
  ['a setting that changes nothing outside', { does: 'savePreferences', args: [{ wheel: 'pan' }] }, []],
  ['the budget', { does: 'savePreferences', args: [{ budget: null }] }, ['rights']],
])('in 自动, %s risks %j', (_, act, risks) => {
  expect(judge(act, 'auto')).toMatchObject({ risks, verdict: risks.length ? 'ask' : 'do' })
})

it('asks about every potential catalogue risk in automatic mode and none in bypass', () => {
  for (const { id, risks } of actions().values()) {
    if (!risks.length || Object.hasOwn(personOnly, id)) continue
    for (const risk of risks) {
      const act: Act = { does: id, known: [{ not: risks.filter((other) => other !== risk) }] }
      expect(judge(act, 'auto'), `${id}: ${risk}`).toMatchObject({ verdict: 'ask', risks: [risk] })
      expect(judge(act, 'bypass').verdict, `${id}: ${risk}`).toBe('do')
    }
  }
})

it('says what is installed first, and how large it is', () => {
  const act: Act = { does: 'runSteps', known: [installs({ name: 'FFmpeg', bytes: 2 * GB })] }
  expect(judge(act, 'auto').facts).toEqual(['会先下载安装 FFmpeg（2.1 GB）'])
})
