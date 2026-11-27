import { describe, expect, it } from 'vitest'
import { isPublicAddress } from './address'

describe('isPublicAddress', () => {
  it.each([
    ['127.0.0.1', false],
    ['::1', false],
    ['::ffff:127.0.0.1', false],
    ['0.0.0.0', false],
    ['10.1.2.3', false],
    ['172.20.0.1', false],
    ['192.168.1.1', false],
    ['169.254.169.254', false],
    ['100.64.0.1', false],
    ['fd00::1', false],
    ['fe80::1', false],
    ['localhost', false],
    ['93.184.215.14', true],
    ['172.32.0.1', true],
    ['198.18.0.5', true],
    ['::ffff:93.184.215.14', true],
    ['2606:4700::1111', true],
  ])('%s is public: %s', (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected)
  })
})
