import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'

const HOUR = 3600000
const DAY = HOUR * 24
const allowedHeaders = new Set([
  'host',
  'connection',
  'content-type',
  'content-length',
  'accept',
  'accept-language',
  'sec-fetch-mode',
  'user-agent',
  'accept-encoding',
])
const metrics = new Set(['launch', 'generate_ok', 'generate_failed', 'generate_cancelled', 'export_ok', 'export_failed'])

// This private process owns a single project's absolute totals. Neither the import endpoint nor its token is a client setting.
export function collector(file, versions, clock = Date.now) {
  if (!versions.length || versions.some((v) => !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(v))) throw new Error('Expected release versions')
  const db = new DatabaseSync(file)
  db.exec(
    'CREATE TABLE IF NOT EXISTS totals (period INTEGER, version TEXT, flow TEXT, a INTEGER, b INTEGER, c INTEGER, published INTEGER, PRIMARY KEY(period,version,flow))',
  )
  const select = db.prepare('SELECT * FROM totals WHERE period=? AND version=? AND flow=?')
  const add = db.prepare(
    'INSERT INTO totals VALUES(?,?,?,?,?,?,0) ON CONFLICT(period,version,flow) DO UPDATE SET a=a+excluded.a,b=b+excluded.b,c=c+excluded.c',
  )
  function record(data) {
    if (!data || typeof data !== 'object' || Object.keys(data).some((k) => !['step', 'usage', 'version'].includes(k))) return false
    const { step, usage, version } = data
    if (usage === undefined ? version !== undefined || step === undefined : !metrics.has(usage) || !versions.includes(version)) return false
    if (
      step !== undefined &&
      (![1, 2, 3].includes(step) || (usage !== undefined && usage !== [null, null, 'generate_ok', 'export_ok'][step]))
    )
      return false
    const now = clock()
    const day = Math.floor(now / DAY) * DAY
    if (step) {
      const current = select.get(day, '', 'funnel')
      if (step === 2 && !(current?.a > current?.b)) return false
      if (step === 3 && !(current?.b > current?.c)) return false
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (step) add.run(day, '', 'funnel', Number(step === 1), Number(step === 2), Number(step === 3))
      if (usage) {
        const [flow, outcome = 'ok'] = usage.split('_')
        add.run(
          Math.floor(now / HOUR) * HOUR,
          version,
          flow,
          Number(outcome === 'ok'),
          Number(outcome === 'failed'),
          Number(outcome === 'cancelled'),
        )
      }
      db.exec('COMMIT')
      return true
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000 }, async (req, res) => {
    const end = (status) => res.writeHead(status, { 'Cache-Control': 'no-store' }).end()
    if (req.url !== '/v1/count' || req.method !== 'POST') return end(404)
    if (Object.keys(req.headers).some((key) => !allowedHeaders.has(key))) return end(400)
    if (req.headers['content-type'] !== 'application/json') return end(415)
    const bytes = Number(req.headers['content-length'])
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > 128) return end(413)
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk.toString('latin1')
      const data = JSON.parse(raw)
      if (JSON.stringify(data) !== raw) return end(400)
      return end(record(data) ? 204 : 400)
    } catch (error) {
      return end(error instanceof SyntaxError ? 400 : 503)
    }
  })
  const changed = db.prepare('SELECT * FROM totals WHERE a+b+c>published ORDER BY period')
  const saved = db.prepare('UPDATE totals SET published=? WHERE period=? AND version=? AND flow=?')
  async function publish(token, request = fetch) {
    if (!token || /\s/.test(token)) throw new Error('Missing project credential')
    db.prepare('DELETE FROM totals WHERE period<?').run((Math.floor(clock() / DAY) - 29) * DAY)
    const failures = []
    for (const { period, version, flow, a, b, c } of changed.all()) {
      const funnel = flow === 'funnel'
      const data = funnel
        ? { kind: 'funnel', revision: 1, days: [{ day_ms: period, counts: [a, b, c] }] }
        : {
            buckets: [
              {
                hour_ms: period,
                build_type: 'release',
                app_version: version,
                flow,
                stage: 'complete',
                attempts: a + b + c,
                ok: a,
                recovered: 0,
                failed: b,
                cancelled: c,
              },
            ],
          }
      const snapshot_id = 'picreation_' + createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32)
      const route = funnel ? 'activity/counts' : 'business-summary'
      const response = await request('https://shitfind.com/api/projects/5/' + route, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ snapshot_id, ...data }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      await response.body?.cancel()
      if (response.ok) saved.run(a + b + c, period, version, flow)
      else failures.push(response.status)
    }
    if (failures.length) throw new Error('Activity import failed: HTTP ' + failures.join(', '))
  }
  return {
    server,
    publish,
    close() {
      server.close()
      server.closeAllConnections()
      db.close()
    },
  }
}

if (import.meta.main) {
  process.umask(0o077)
  const token = readFileSync(process.env.SHITFIND_API_TOKEN_FILE, 'utf8').trim()
  if (!token || /\s/.test(token)) throw new Error('Invalid project credential')
  const service = collector('counts.sqlite', (process.env.PICREATION_RELEASES ?? '').split(','))
  service.server.listen(8789, '127.0.0.1')
  async function sync() {
    try {
      await service.publish(token)
    } catch {
      console.error('Activity sync failed. Unconfirmed totals remain queued.')
    } finally {
      setTimeout(sync, 60000).unref()
    }
  }
  void sync()
}
