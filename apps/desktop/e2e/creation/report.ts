import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { FullConfig, Reporter, Suite, TestCase } from '@playwright/test/reporter'
import { readAttempts, writeSummary } from './evidence'

/** A crash before the first observation is still an attempt. Never mix replay and model scores. */
export default class CreationReport implements Reporter {
  private dir = ''
  private readonly tests = new Map<string, TestCase>()

  onBegin(config: FullConfig, suite: Suite) {
    this.dir = config.projects[0]!.outputDir
    mkdirSync(this.dir, { recursive: true })
    const tests = suite.allTests()
    for (const test of tests) this.tests.set(test.id, test)
    writeSummary(
      this.dir,
      tests.map((test) => ({
        id: test.id,
        mode: test.parent.project()!.name,
        scenario: test.title,
        attempt: test.repeatEachIndex + 1,
        status: 'not-started',
        submission: 'none',
        submitted: 0,
      })),
    )
    console.log(`Creation evidence: ${join(this.dir, 'summary.json')}`)
  }

  onEnd() {
    if (!this.dir) return
    // The worker checkpoints the trial itself. Reconcile timeouts, crashes and fixture errors once workers have stopped.
    const attempts = readAttempts(this.dir)
    for (const attempt of attempts) {
      const result = this.tests.get(attempt.id)!.results[0]
      if (!result || result.status === 'skipped') continue
      attempt.status = result.status === 'failed' && attempt.ready === false ? 'setup-error' : result.status
      attempt.ms = result.duration
    }
    writeSummary(this.dir, attempts)
  }
}
