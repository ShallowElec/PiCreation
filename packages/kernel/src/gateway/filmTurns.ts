/**
 * The server's turn to export a film. An export takes every core it is given, so one runs at a time; the kernels that
 * ask for the turn meanwhile get it in the order they asked. None hands its turn back: it ends, as a place in line does,
 * once the kernel reports no film job under way or goes (`Kernels`), so that no turn outlives its kernel.
 */
import { KernelError } from '../shared/rpc'

export class FilmTurns {
  /** The kernel whose turn it is, then those that wait. */
  readonly #line: { kernel: object; turn: PromiseWithResolvers<null> }[] = []

  /** Resolves once it is the turn of `kernel`, which has one film job at a time; rejects when it ends before. */
  wait(kernel: object): Promise<null> {
    const turn = Promise.withResolvers<null>()
    this.#line.push({ kernel, turn })
    this.#next()
    return turn.promise
  }

  /** Ends the turn of `kernel`, or its place in line. */
  end(kernel: object): void {
    const at = this.#line.findIndex((place) => place.kernel === kernel)
    if (at === -1) return
    const [ended] = this.#line.splice(at, 1)
    ended?.turn.reject(new KernelError('refused', '已取消'))
    this.#next()
  }

  #next(): void {
    this.#line[0]?.turn.resolve(null)
  }
}
