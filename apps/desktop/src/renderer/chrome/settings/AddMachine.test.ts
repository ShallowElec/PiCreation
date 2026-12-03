import { expect, it, vi } from 'vitest'
import { installOptions } from './AddMachine'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const FORM = { dataDir: '/workspace/picreation', rate: '', cap: '', currency: 'CNY', idleMinutes: 15 }
const PLAIN = { dataDir: '/workspace/picreation', idleMinutes: 15 }

it.each([
  ['no rate: not billed', {}, PLAIN],
  ['a rate: billed at it', { rate: '2.6' }, { ...PLAIN, rate: { amount: 2.6, currency: 'CNY' } }],
  [
    'a rate and a cap: both in the currency chosen',
    { rate: '２.6', cap: '30', currency: 'USD' },
    { ...PLAIN, rate: { amount: 2.6, currency: 'USD' }, cap: { amount: 30, currency: 'USD' } },
  ],
  ['a cap without a rate: none, as only a billed machine has one', { cap: '30' }, PLAIN],
  ['a folder that is not absolute: nothing to install', { dataDir: 'picreation' }, null],
  ['a rate that is no number: nothing to install', { rate: '两块' }, null],
])('install options with %s', (_, patch, options) => {
  expect(installOptions({ ...FORM, ...patch })).toEqual(options)
})
