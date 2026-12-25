// A project kernel as the gateway's tests run it: started with a project kernel's arguments, it reports ready over
// IPC and answers every request with the launch token by echoing it as JSON, with its arguments, the worker's address, the token in
// its `--worker-token-file`, its `--plugin-catalog` and its `--sample-board`, except `<base>events` and `GET <base>mcp`, event streams
// that send one event at once, with the id the gateway gave the request, and never end (`<base>events?late` opens only once the
// gateway says that someone's rights changed, as one that message overtook, and is a line in `heard` meanwhile), `POST <base>busy`, whose JSON `{ runs, turns, films, exports, unsaved }` it reports as its
// runs, agent turns, film jobs and exports under way and whether its changes could not be saved, `POST <base>shares`, whose JSON array it reports as its share links' ids, and
// `POST <base>ask`, whose JSON it asks the gateway (`GatewayLink`), answering `{ value }` or `{ error }`; an array of
// asks it sends at once, as a kernel serving two pages may, and answers an array. With `?sent`, the headers go out
// once the asks have been sent over IPC and the body waits for the answers. An ask whose `request` is `'this'`
// cites the request it came in, by the id the gateway gave it. As a kernel keeps a site's offers,
// `POST <base>rpc/siteStep` answers a new offer `{ offer: { id } }`, kept here and with the gateway for the person
// the request names (`keepOffer`), and `POST <base>rpc/downloadModel` with `[{ offer }]` finds it here or with the
// gateway, answering `{ queued: ['download-<id>'], already: [] }`, or 404 as an offer gone stale. A share link's requests,
// `<base>s/…`, it echoes without the launch token too, as a kernel serves them to anyone with the share's key.
// Each message the gateway pushes it adds as a line to `heard` in its data folder, and it
// answers a rename at once; `POST <base>program` starts a program that runs until its connection to the port in the body
// closes, and `POST <base>crash` ends the kernel without a word. With FAKE_KERNEL_FAIL set, or while its data folder has a lock as a kernel's before it would
// leave, it prints why, or with FAKE_KERNEL_REMEDY set reports both, and exits instead of starting; told to shut down,
// it leaves `shut-down` there, with why it was closed if it was told, or with FAKE_KERNEL_STUCK set does nothing, as a kernel that hangs on its way out.
//
// Started with `--worker`, it is the server's worker instead (see `fakeWorker`).
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

if (process.argv.includes('--worker')) fakeWorker()
else fakeKernel()

/**
 * The server's worker as the gateway's tests run it: it writes its arguments to `args.json` in its data folder and its
 * `worker.json` there once it listens, reports ready, and with its launch token answers each call `POST /rpc/<name>`,
 * adding it to `calls` there as a line: `clientAdd` with a new client's id and token, `workerHello` with the machine
 * booted FAKE_WORKER_UP_MS ago, others with null; a call named on a line of `fail-calls` there is refused. `GET /events` is its event stream, which sends what
 * `POST /emit` with `{ type, data }` gives it, until `POST /drop` breaks it off.
 */
function fakeWorker() {
  const { values } = parseArgs({
    options: {
      worker: { type: 'boolean' },
      data: { type: 'string' },
      'no-halt': { type: 'boolean' },
      'disk-floor': { type: 'string' },
      port: { type: 'string' },
      'plugin-catalog': { type: 'string' },
    },
  })
  const token = process.env['PICREATION_TOKEN']
  const up = Number(process.env['FAKE_WORKER_UP_MS'] ?? 0)
  mkdirSync(values.data, { recursive: true })
  writeFileSync(join(values.data, 'args.json'), JSON.stringify(process.argv.slice(2)))
  const streams = new Set()
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end()
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n')
      streams.add(res)
      return res.on('close', () => streams.delete(res))
    }
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
      if (req.url === '/emit') {
        for (const stream of streams) stream.write(`event: ${body.type}\ndata: ${JSON.stringify(body.data)}\n\n`)
        return res.writeHead(204).end()
      }
      // Breaks off every stream of its events, as a connection that broke while the worker ran on.
      if (req.url === '/drop') {
        for (const stream of streams) stream.destroy()
        return res.writeHead(204).end()
      }
      const name = /^\/rpc\/(.+)$/.exec(req.url)?.[1]
      appendFileSync(join(values.data, 'calls'), `${JSON.stringify({ name, args: body })}\n`)
      // A call named in `fail-calls` is refused, as by a worker that is restarting.
      if (existsSync(join(values.data, 'fail-calls')) && readFileSync(join(values.data, 'fail-calls'), 'utf8').split('\n').includes(name))
        return res
          .writeHead(503, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { code: 'unavailable', message: 'restarting' } }))
      // A client listed in `fail-accounts` cannot be told its people, as when the worker is restarting.
      if (
        name === 'clientAccounts' &&
        existsSync(join(values.data, 'fail-accounts')) &&
        readFileSync(join(values.data, 'fail-accounts'), 'utf8').split('\n').includes(body[0])
      )
        return res
          .writeHead(503, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { code: 'unavailable', message: 'restarting' } }))
      const id = randomBytes(8).toString('hex')
      const answer =
        name === 'clientAdd'
          ? { id, token: `pcw_${id}_${randomBytes(32).toString('base64url')}` }
          : name === 'workerHello'
            ? { bootedAt: Date.now() - up, now: Date.now() }
            : null
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  server.listen(Number(values.port), '127.0.0.1', () => {
    const { port } = server.address()
    // Whole under another name first, as `publishWorker` does, so a test never reads half of it.
    const file = join(values.data, 'worker.json')
    writeFileSync(`${file}.tmp`, JSON.stringify({ port, token, protocol: 3, version: '0.0.0', pid: process.pid }))
    renameSync(`${file}.tmp`, file)
    process.send({ type: 'ready', port })
  })
  const stop = () => {
    for (const stream of streams) stream.destroy()
    server.close(() => process.exit(0))
  }
  process.on('message', (message) => message.type === 'shutdown' && stop())
  process.on('disconnect', stop)
}

/** The project kernel, as the top of this file says. */
function fakeKernel() {
  const { values } = parseArgs({
    options: {
      data: { type: 'string' },
      projects: { type: 'string' },
      project: { type: 'string' },
      base: { type: 'string' },
      'principal-header': { type: 'boolean' },
      people: { type: 'string' },
      'person-store': { type: 'string' },
      'vault-key': { type: 'string' },
      'server-name': { type: 'string' },
      'disk-floor': { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'next-free-port': { type: 'boolean' },
      web: { type: 'string' },
      'client-of': { type: 'string' },
      'worker-token-file': { type: 'string' },
      plugins: { type: 'string', multiple: true },
      'plugin-catalog': { type: 'string' },
      'sample-board': { type: 'string' },
    },
  })
  const failure = process.env['FAKE_KERNEL_FAIL'] || (existsSync(join(values.data, '.lock')) && 'the data folder is in use')
  if (failure) {
    const remedy = process.env['FAKE_KERNEL_REMEDY']
    if (remedy) return process.send({ type: 'failed', message: failure, remedy }, () => process.exit(1))
    console.error(failure)
    process.exit(1)
  }
  const token = process.env['PICREATION_TOKEN']
  const stuck = Boolean(process.env['FAKE_KERNEL_STUCK'])
  const waiting = new Map()
  let next = 0
  /** What opens each `events?late` that came. */
  const late = []
  const hear = (message) => {
    mkdirSync(values.data, { recursive: true })
    appendFileSync(join(values.data, 'heard'), `${JSON.stringify(message)}\n`)
  }
  /** The offers this kernel made, by id. */
  const offers = new Map()
  /** Asks the gateway `ask`, resolving with `{ value }` or `{ error }`. */
  const askGateway = (ask) =>
    new Promise((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      process.send({ type: 'ask', id, ask })
    })
  const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}` && !req.url.startsWith(`${values.base}s/`)) return res.writeHead(401).end()
    const isLate = req.url === `${values.base}events?late`
    if (isLate || req.url === `${values.base}events` || (req.method === 'GET' && req.url === `${values.base}mcp`)) {
      const open = () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: hello\ndata: ${JSON.stringify({ request: req.headers['x-picreation-request'] ?? null })}\n\n`)
      }
      if (!isLate) return open()
      late.push(open)
      return hear({ type: 'late' })
    }
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      if (req.method === 'POST' && req.url === `${values.base}busy`) {
        process.send({ type: 'busy', ...JSON.parse(body) })
        return res.writeHead(204).end()
      }
      if (req.method === 'POST' && req.url === `${values.base}program`) {
        spawn(process.execPath, ['-e', `require('node:net').connect(${Number(body)}, '127.0.0.1').resume()`], { stdio: 'ignore' })
        return res.writeHead(204).end()
      }
      if (req.method === 'POST' && req.url === `${values.base}crash`) process.exit(1)
      if (req.method === 'POST' && req.url === `${values.base}shares`) {
        process.send({ type: 'shares', ids: JSON.parse(body) })
        return res.writeHead(204).end()
      }
      const account = req.headers['x-picreation-principal'] && JSON.parse(req.headers['x-picreation-principal']).account?.id
      if (req.method === 'POST' && req.url === `${values.base}rpc/siteStep`) {
        const offer = { id: randomBytes(8).toString('hex') }
        offers.set(offer.id, offer)
        void askGateway({ op: 'keepOffer', account, id: offer.id, offer: JSON.stringify(offer) }).then(({ error }) =>
          error ? json(res, 500, error) : json(res, 200, { offer }),
        )
        return
      }
      const wanted = req.method === 'POST' && req.url === `${values.base}rpc/downloadModel` && JSON.parse(body || '[]')[0]?.offer
      if (typeof wanted === 'string') {
        const found = offers.has(wanted) ? Promise.resolve({ value: wanted }) : askGateway({ op: 'offer', account, id: wanted })
        void found.then(({ value }) =>
          value
            ? json(res, 200, { queued: [`download-${wanted}`], already: [] })
            : json(res, 404, { error: '这个模型信息已过期，请重新打开页面', code: 'not-found' }),
        )
        return
      }
      const sent = req.url === `${values.base}ask?sent`
      if (req.method === 'POST' && (req.url === `${values.base}ask` || sent)) {
        const asked = JSON.parse(body)
        const asks = (Array.isArray(asked) ? asked : [asked]).map((ask) =>
          ask.request === 'this' ? { ...ask, request: req.headers['x-picreation-request'] } : ask,
        )
        const answers = asks.map(askGateway)
        if (sent) res.writeHead(200, { 'content-type': 'application/json' }).flushHeaders()
        void Promise.all(answers).then((all) => {
          const answer = Array.isArray(asked) ? all : all[0]
          if (sent) res.end(JSON.stringify(answer))
          else json(res, 200, answer)
        })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'kernel=1' })
      res.end(
        JSON.stringify({
          args: process.argv.slice(2),
          project: values.project,
          people: values.people,
          data: values.data,
          worker: values['client-of'],
          catalog: values['plugin-catalog'],
          sampleBoard: values['sample-board'],
          workerToken: values['worker-token-file'] && readFileSync(values['worker-token-file'], 'utf8'),
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
        }),
      )
    })
  })
  server.listen(0, '127.0.0.1', () => process.send({ type: 'ready', port: server.address().port }))
  process.on('message', (message) => {
    if (message.type === 'answer') {
      waiting.get(message.id)?.({ value: message.value, error: message.error })
      return waiting.delete(message.id)
    }
    if (message.type === 'rename') process.send({ type: 'answer', id: message.id })
    if (message.type !== 'shutdown') {
      hear(message)
      if (message.type === 'revokeAccount') for (const open of late.splice(0)) open()
      return
    }
    if (stuck) return
    mkdirSync(values.data, { recursive: true })
    writeFileSync(join(values.data, 'shut-down'), message.closed ?? '')
    process.exit(0)
  })
  process.on('disconnect', () => process.exit(0))
}
