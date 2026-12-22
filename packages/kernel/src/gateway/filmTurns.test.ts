import { setImmediate as settled } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { FilmTurns } from './filmTurns'

/** Three kernels that asked for the turn one after another, and the names of those that have got it so far. */
function asking() {
  const turns = new FilmTurns()
  const got: string[] = []
  const kernels = ['甲', '乙', '丙'].map((name) => {
    const kernel = { name }
    const turn = turns.wait(kernel)
    turn.then(
      () => got.push(name),
      () => undefined,
    )
    return { kernel, turn }
  })
  return { turns, got, kernels }
}

it('gives the turn to one kernel at a time, in the order they asked', async () => {
  const { turns, got, kernels } = asking()
  const after: string[][] = []
  for (const { kernel } of kernels) {
    await settled()
    after.push([...got])
    turns.end(kernel)
  }
  expect(after).toEqual([['甲'], ['甲', '乙'], ['甲', '乙', '丙']])
})

it('gives no more turns once closed, and leaves the kernel its turn whose it is', async () => {
  const { turns, got, kernels } = asking()
  const why = '服务器正在更新，请稍后重试'
  turns.close(why)
  for (const { turn } of kernels.slice(1)) await expect(turn).rejects.toThrow(why)
  turns.end(kernels[0]!.kernel)
  await expect(turns.wait({})).rejects.toThrow(why)
  expect(got).toEqual(['甲'])
})

it('passes over a kernel that waits no more', async () => {
  const { turns, got, kernels } = asking()
  const [first, second] = kernels
  turns.end(second!.kernel)
  await expect(second!.turn).rejects.toThrow('已取消')
  turns.end(first!.kernel)
  await settled()
  expect(got).toEqual(['甲', '丙'])
})
