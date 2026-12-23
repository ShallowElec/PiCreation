import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { expect, it, onTestFinished } from 'vitest'

/** Runs an app that bounds its end at `most` ms and then does `last`: what was said, and for how long after its end, in ms. */
async function ending(most: number, last: string) {
  const program = `
    import { boundQuit } from ${JSON.stringify(new URL('./quitBound.ts', import.meta.url).href)}
    boundQuit(process.execPath, ${most})
    ${last}
  `
  const app = spawn(process.execPath, ['--input-type=module', '--eval', program], { stdio: ['ignore', 'ignore', 'pipe'] })
  onTestFinished(() => void app.kill('SIGKILL'))
  // The watcher shares the app's stderr, which closes only once both are gone.
  const said = text(app.stderr)
  await once(app, 'exit')
  const ended = performance.now()
  return { said: await said, after: performance.now() - ended }
}

it('an app that never ends is ended, and one line says so', async () => {
  const { said } = await ending(500, 'setInterval(() => {}, 1000)')
  expect(said).toBe('[quit] the app had not ended after 0.5 s and was killed\n')
})

it('an app that ends by itself is not watched for longer than a second', async () => {
  const { said, after } = await ending(60_000, '')
  expect(said).toBe('')
  expect(after).toBeLessThan(1000)
})
