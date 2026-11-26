/**
 * Which IP addresses are on the public internet. A URL someone else chose, such as a page an agent was told to read,
 * must not reach this machine, the user's network or the cloud's metadata service through the kernel.
 */
import { BlockList, isIP } from 'node:net'

/**
 * This machine, private and shared networks, link-local, documentation, multicast and reserved ranges. Benchmarking's
 * 198.18.0.0/15 stays open: it is neither this machine nor a network the user is on, and proxies in fake-ip mode (Clash,
 * mihomo) answer every name with an address from it, so closing it would refuse every page on their machines.
 */
const NOT_PUBLIC: [string, number, 'ipv4' | 'ipv6'][] = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.0.2.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 96, 'ipv6'],
  ['64:ff9b:1::', 48, 'ipv6'],
  ['100::', 64, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
]

// An IPv4 address written as IPv6 (`::ffff:127.0.0.1`) is checked against the IPv4 ranges too.
const blocked = new BlockList()
for (const [network, prefix, family] of NOT_PUBLIC) blocked.addSubnet(network, prefix, family)

/** Whether `address` is an IP address on the public internet; false for anything that is not an IP address. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  return family !== 0 && !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6')
}
