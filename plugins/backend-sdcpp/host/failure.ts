/**
 * Why a run on sd-server failed, as one sentence for the user with the code the app acts on. The wordings are those of
 * the release the plugin installs: src/core/execution_engine.cpp and src/model_manager.cpp of stable-diffusion.cpp for
 * memory, which its jobs all fail with the code `generation_failed` for. What is not known here gets a sentence that
 * says no more than that, never a guess: sd-server's own words go along with the error (`said`).
 */
import { basename } from 'node:path'
import type { RunError, StartFailure } from '@picreation/plugin-api'
import { GIB, gib, type Short } from './memory.ts'

const RAM_SHORT = '内存不足：关闭其他程序后重试'
const ENDED = 'stable-diffusion.cpp 意外退出'

export const failure = (code: string, message: string, said: string): RunError => Object.assign(new Error(message), { code, said })

/** What sd.cpp says when a part of a run fits neither the card nor its limit: what it needs of each, and what each has left. */
const CARD_FULL =
  /need ([\d.]+) MB device \/ ([\d.]+) MB budget, available (?:([\d.]+) MB|unknown) device \/ (?:([\d.]+) MB|unlimited) budget/
/** What it says when the computer's own memory does not hold what the card has no room for. */
const RAM_FULL = /RAM \w+ capacity exceeded|^out of memory$/

/** A run a part of which was `short` of memory on the card. */
export class CardFull extends Error implements RunError {
  readonly code = 'out_of_memory'
  readonly short: Short
  readonly said: string

  constructor(short: Short, said: string) {
    // Less than a tenth of a GB would read as none.
    super(`显存不足：还需 ${gib(Math.max(short.card, short.limit, GIB / 10))}`)
    this.short = short
    this.said = said
  }
}

/** A job sd-server ended, or a request it refused, by what it `said`. */
export function unmade(said: string): RunError {
  const full = CARD_FULL.exec(said)
  if (full) {
    const [needed, allowed, free, left] = full.slice(1).map((mb) => Number(mb ?? Infinity) * 2 ** 20)
    return new CardFull({ card: needed! - free!, limit: allowed! - left! }, said)
  }
  return failure('engine_error', RAM_FULL.test(said) ? RAM_SHORT : '「stable-diffusion.cpp」没有完成这次生成', said)
}

/** The app says so, in the first line of why a program ended, where Linux killed it. */
const killed = (why: string) => /^.*可能是内存不足/.test(why)

/** sd-server ended during a run; `why` is the app's line of how, then its own last ones. */
export const ended = (why: string): RunError => {
  if (killed(why)) return failure('exited', `${ENDED}，可能是${RAM_SHORT}`, why)
  const other = /^.*被系统或其他程序结束/.test(why)
  return failure('exited', other ? 'stable-diffusion.cpp 被系统或其他程序结束，内存不足时也会这样，请重试' : ENDED, why)
}

/**
 * sd-server did not start with model `name`, by `error`. It ran before without one, so where it ended by itself it is the
 * model it did not take; what else kept it from starting the app says itself, in the first line.
 */
export function unstarted(error: Error & { code?: StartFailure }, name: string): RunError {
  const why = error.message
  const [first, ...its] = why.split('\n')
  if (error.code !== 'exited') return failure('engine_error', first!, its.join('\n'))
  return killed(why) ? ended(why) : failure('model', `stable-diffusion.cpp 无法加载模型「${name}」`, why)
}

/**
 * The model file sd-server names as it gives up reading it: its header as it starts, or its weights, which it loads in
 * the first run.
 */
const UNREADABLE =
  /(?:read tensor data failed: |invalid (?:safetensor file|model source) )'(.+?)'(?::|\s*$)|failed to open '(.+?)' with GGUFReader/m
export const unreadableIn = (text: string): string | undefined => {
  const named = UNREADABLE.exec(text)
  return named?.[1] ?? named?.[2]
}

export const unreadable = (file: string, said: string): RunError =>
  failure('model', `模型文件「${basename(file)}」可能不完整或已损坏：重新下载`, said)
