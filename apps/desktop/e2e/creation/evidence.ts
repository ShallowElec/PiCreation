import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { TestInfo } from '@playwright/test'
import type { TestResult } from '@playwright/test/reporter'

/** A worker interrupted mid-write must leave its last complete observation readable. */
export function writeEvidence(path: string, data: object, secret?: string) {
  const redact = secret
    ? (_: string, value: unknown) => (typeof value === 'string' ? value.replaceAll(secret, '[redacted]') : value)
    : undefined
  const next = `${path}.tmp`
  writeFileSync(next, JSON.stringify(data, redact, 2))
  renameSync(next, path)
}

interface Attempt {
  id: string
  mode: string
  scenario: string
  attempt: number
  status: TestResult['status'] | 'setup-error' | 'not-started' | 'unfinished'
  ready?: boolean
  submission: 'none' | 'uncertain' | 'submitted'
  submitted: number
  ms?: number
  evidence?: string
}

export function readAttempts(dir: string): Attempt[] {
  return JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).attempts
}

export function writeSummary(dir: string, attempts: Attempt[]) {
  const groups = Map.groupBy(attempts, (a) => `${a.mode}: ${a.scenario}`)
  const scores = Array.from(groups, ([scenario, group]) => {
    const passed = group.filter((a) => a.status === 'passed').length
    const setupErrors = group.filter((a) => a.status === 'setup-error').length
    const notStarted = group.filter((a) => a.status === 'not-started').length
    return {
      scenario,
      passed,
      attempts: group.length - setupErrors - notStarted,
      setupErrors,
      notStarted,
      allPassed: passed === group.length,
    }
  })

  // One explicit --grep per remaining repetition, never --repeat-each over a partially completed batch.
  const pending = Map.groupBy(
    attempts.filter((a) => a.status === 'not-started'),
    (a) => `${a.mode}:${a.attempt}`,
  )
  const resume = Array.from(pending.values(), (group) => {
    const { mode, attempt } = group[0]!
    const titles = group.map((a) => a.scenario.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    return { mode, attempt, grep: `(?:^| )${mode} creation[.]e2e[.]ts (?:${titles.join('|')})$` }
  })
  writeEvidence(join(dir, 'summary.json'), { scores, attempts, resume })
}

export type Progress = Partial<Pick<Attempt, 'ready' | 'status' | 'submission' | 'submitted'>>

/** Only the single active worker writes between the reporter's onBegin and onEnd, even across worker restarts. */
export function startAttempt(info: TestInfo, path: string) {
  const { name, outputDir } = info.project
  if (name !== 'live' && name !== 'replay') return
  if (info.config.workers !== 1) throw new Error('Creation trials require one worker')
  const attempts = readAttempts(outputDir)
  const attempt = attempts.find((a) => a.id === info.testId)
  if (!attempt || attempt.status !== 'not-started') throw new Error('Refusing to repeat a creation trial outside the remaining plan')
  if (name === 'live' && attempts.some((a) => a.mode === 'live' && a.ready === false))
    info.skip(true, 'Live setup did not finish. Not asking for login again.')
  attempt.evidence = relative(outputDir, path)
  const start = Date.now()
  return (progress: Progress) => {
    Object.assign(attempt, progress, { ms: Date.now() - start })
    writeSummary(outputDir, attempts)
  }
}
