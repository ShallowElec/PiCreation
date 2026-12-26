import { mkdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { FullConfig, Reporter, TestCase, TestResult } from '@playwright/test/reporter'
import { writeEvidence } from './evidence'

/** A crash before the first observation is still an attempt. Never mix replay and model scores. */
export default class CreationReport implements Reporter {
  private dir = ''
  private readonly attempts: { mode: string; scenario: string; status: string; ms: number; evidence?: string }[] = []

  onBegin(config: FullConfig) {
    this.dir = config.projects[0]!.outputDir
    mkdirSync(this.dir, { recursive: true })
    writeEvidence(join(this.dir, 'summary.json'), { scores: [], attempts: [] })
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const path = result.attachments.find((a) => a.name === 'trial')?.path
    const setupFailed = path && !(JSON.parse(readFileSync(path, 'utf8')) as { ready: boolean }).ready
    this.attempts.push({
      mode: test.parent.project()!.name,
      scenario: test.title,
      status: setupFailed && result.status === 'failed' ? 'setup-error' : result.status,
      ms: result.duration,
      evidence: path && relative(this.dir, path),
    })
    // A later trial may outlive the runner. Keep every completed attempt discoverable.
    const groups = Map.groupBy(this.attempts, (a) => `${a.mode}: ${a.scenario}`)
    const scores = Array.from(groups, ([scenario, attempts]) => {
      const passed = attempts.filter((a) => a.status === 'passed').length
      const setupErrors = attempts.filter((a) => a.status === 'setup-error').length
      return { scenario, passed, attempts: attempts.length - setupErrors, setupErrors, allPassed: passed === attempts.length }
    })
    writeEvidence(join(this.dir, 'summary.json'), { scores, attempts: this.attempts })
  }

  onEnd() {
    console.log(`Creation evidence: ${join(this.dir, 'summary.json')}`)
  }
}
