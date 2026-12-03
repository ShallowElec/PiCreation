/**
 * sharp, loaded on first use rather than with the kernel: a worker (`--worker`) makes no pictures of its own, and must
 * start on a machine whose sharp binary does not load. Node keeps the module once loaded, so later calls cost nothing.
 */
import type sharp from 'sharp'

export async function loadSharp(): Promise<typeof sharp> {
  return (await import('sharp')).default
}
