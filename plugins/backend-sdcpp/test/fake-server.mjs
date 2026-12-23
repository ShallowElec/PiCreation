#!/usr/bin/env node
// Stands in for sd-server in tests. It listens on --listen-ip and --listen-port, answers GET / to anyone and the rest
// only with a key from --api-key-file, as Authorization: Bearer or X-Api-Key. In its working folder it writes the
// address it listens on to listening.json, the arguments it was started with to args.json, and each request to the
// native API to requests.jsonl; fake.json there, when a test writes one, gives the video formats its capabilities
// list, `cancelMs` how long a job cancelled keeps generating, as a real one does until its next step, `error` the
// message every job fails with, `refuses` a status and the body it answers every job with, `dies` the line it ends on as
// it takes a job, `declines` the one it ends on as it starts with a model, by build, such as `vulkan`, whether it
// `crashes` as it starts or `stalls`, and `unreadable` whether it cannot read its model file's `header`, over which a
// real one ends as it starts, or its `weights`, which it loads in the first job. A job is done at the first look, a picture as a PNG of the size asked, a
// video as the format asked; a job whose prompt is `wait` samples until it is cancelled.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'

const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
const keys = readFileSync(value('--api-key-file'), 'utf8')
  .split(/\r?\n/)
  .map((k) => k.trim())
  .filter(Boolean)
writeFileSync('args.json', JSON.stringify(args))
const fake = existsSync('fake.json') ? JSON.parse(readFileSync('fake.json', 'utf8')) : {}
const start = fake[/-(\w+)$/.exec(dirname(process.argv[1]))?.[1]]
if (start === 'crashes') process.exit(1)
if (start === 'stalls') await new Promise(() => setInterval(() => {}, 1000))
if (fake.unreadable === 'header' && args.includes('--model')) {
  console.error(`[ERROR] model_loader.cpp:275  - failed to open '${value('--model')}' with GGUFReader`)
  console.error('[ERROR] main.cpp:102  - sd_ctx_create failed: could not create the context')
  process.exit(1)
}

if (fake.declines && args.includes('--model')) {
  console.error(fake.declines)
  process.exit(1)
}

/** A PNG's signature and IHDR, which is all the plugin reads of one. */
function png(width, height) {
  const head = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head)
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'latin1')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  return head.toString('base64')
}

const MIME = { webm: 'video/webm', avi: 'video/x-msvideo' }
const jobs = new Map()
/** When each job called off stops. */
const cancels = new Map()

const server = createServer((req, res) => {
  const given = req.headers['x-api-key'] ?? /^bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
  if (req.method === 'GET' && req.url === '/') return res.end('Stable Diffusion Server is running')
  if (!keys.includes(given)) {
    res.writeHead(401, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { code: 401, message: 'Invalid API Key' } }))
  }
  let text = ''
  req.on('data', (chunk) => (text += chunk))
  req.on('end', () => {
    appendFileSync(
      'requests.jsonl',
      JSON.stringify({ method: req.method, url: req.url, ...(text ? { body: JSON.parse(text) } : {}) }) + '\n',
    )
    const answer = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.url === '/sdcpp/v1/capabilities')
      return answer(200, { preview_modes: ['none', 'proj'], output_formats_by_mode: { vid_gen: fake.videoFormats ?? ['webm', 'avi'] } })
    const submitted = /^\/sdcpp\/v1\/(img_gen|vid_gen)$/.exec(req.url)
    if (submitted && fake.refuses) return answer(...fake.refuses)
    if (submitted && fake.dies) {
      console.error(fake.dies)
      process.exit(1)
    }
    if (submitted) {
      const body = JSON.parse(text)
      const id = `job_${jobs.size + 1}`
      const result =
        submitted[1] === 'img_gen'
          ? { output_format: 'png', images: [{ index: 0, b64_json: png(body.width, body.height) }] }
          : {
              output_format: body.output_format,
              mime_type: MIME[body.output_format],
              fps: body.fps,
              frame_count: body.video_frames,
              b64_json: Buffer.from(`fake ${body.output_format}`).toString('base64'),
            }
      const lost = fake.unreadable === 'weights' ? 'failed to prepare model weights' : undefined
      if (lost) console.error(`[ERROR] model_loader.cpp:1312 - read tensor data failed: '${value('--model')}'`)
      const error = lost ?? fake.error
      jobs.set(
        id,
        error
          ? { id, status: 'failed', error: { code: 'generation_failed', message: error } }
          : body.prompt === 'wait'
            ? { id, status: 'generating', progress: { stage: 'sampling', completed: 1, total: 2 } }
            : { id, status: 'completed', result },
      )
      return answer(202, { id, kind: submitted[1], status: 'queued' })
    }
    const job = jobs.get(/^\/sdcpp\/v1\/jobs\/([^/]+)/.exec(req.url)?.[1])
    if (!job) return answer(404, { error: 'job not found' })
    if (req.url.endsWith('/cancel')) cancels.set(job, Date.now() + (fake.cancelMs ?? 0))
    if (cancels.get(job) <= Date.now())
      Object.assign(job, { status: 'cancelled', error: { code: 'cancelled', message: 'job cancelled by client' } })
    answer(200, job)
  })
})
server.listen(Number(value('--listen-port')), value('--listen-ip'), () => {
  writeFileSync('listening.json', JSON.stringify(server.address()))
})
