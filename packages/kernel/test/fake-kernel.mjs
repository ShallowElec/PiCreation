// A project kernel as the gateway's tests run it: started with a project kernel's arguments, it reports ready over
// IPC and answers every request with the launch token by echoing it as JSON, except `<base>events`, an event stream
// that sends one event at once and never ends, `POST <base>busy`, whose JSON `{ runs, turns }` it reports as its
// runs and agent turns under way, `POST <base>shares`, whose JSON array it reports as its share links' ids, and
// `POST <base>ask`, whose JSON it asks the gateway (`GatewayLink`), answering `{ value }` or `{ error }`; an array of
// asks it sends at once, as a kernel serving two pages may, and answers an array. A share link's requests,
// `<base>s/…`, it echoes without the launch token too, as a kernel serves them to anyone with the share's key.
// Each message the gateway pushes it adds as a line to `heard` in its data folder, and it
// answers a rename at once. With FAKE_KERNEL_FAIL set, or while its data folder has a lock as a kernel's before it would
// leave, it prints why and exits instead of starting; told to shut down, it leaves `shut-down` there, with why it was
// closed if it was told, or with FAKE_KERNEL_STUCK set does nothing, as a kernel that hangs on its way out.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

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
    host: { type: 'string' },
    port: { type: 'string' },
    'next-free-port': { type: 'boolean' },
    web: { type: 'string' },
  },
})
const failure = process.env['FAKE_KERNEL_FAIL'] || (existsSync(join(values.data, '.lock')) && 'the data folder is in use')
if (failure) {
  console.error(failure)
  process.exit(1)
}
const token = process.env['PICREATION_TOKEN']
const stuck = Boolean(process.env['FAKE_KERNEL_STUCK'])
const waiting = new Map()
let next = 0

const server = createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}` && !req.url.startsWith(`${values.base}s/`)) return res.writeHead(401).end()
  if (req.url === `${values.base}events`) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: hello\ndata: {}\n\n')
    return
  }
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    if (req.method === 'POST' && req.url === `${values.base}busy`) {
      process.send({ type: 'busy', ...JSON.parse(body) })
      return res.writeHead(204).end()
    }
    if (req.method === 'POST' && req.url === `${values.base}shares`) {
      process.send({ type: 'shares', ids: JSON.parse(body) })
      return res.writeHead(204).end()
    }
    if (req.method === 'POST' && req.url === `${values.base}ask`) {
      const asked = JSON.parse(body)
      const asks = Array.isArray(asked) ? asked : [asked]
      const answers = asks.map(
        (ask) =>
          new Promise((resolve) => {
            const id = next++
            waiting.set(id, resolve)
            process.send({ type: 'ask', id, ask })
          }),
      )
      void Promise.all(answers).then((all) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(asked) ? all : all[0])),
      )
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'kernel=1' })
    res.end(
      JSON.stringify({
        project: values.project,
        people: values.people,
        data: values.data,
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
  mkdirSync(values.data, { recursive: true })
  if (message.type === 'rename') process.send({ type: 'answer', id: message.id })
  if (message.type !== 'shutdown') return appendFileSync(join(values.data, 'heard'), `${JSON.stringify(message)}\n`)
  if (stuck) return
  writeFileSync(join(values.data, 'shut-down'), message.closed ?? '')
  process.exit(0)
})
process.on('disconnect', () => process.exit(0))
