import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { localProcesses } from '@picreation/kernel/testing'
import { png, requestFor } from '@picreation/provider-kit/testing'
import { Comfy } from './client.ts'
import { isEditor } from './editor.ts'
import { filesOf } from './templates.ts'
import { inspectMove, MOVE, moveGraph, moveOrigin } from './wanMove.ts'

it('does not trust a discovered port, a remote URL, a proxy path or a login; a saved localhost is pinned to loopback', () => {
  const local = 'http://127.0.0.1:8188'
  expect(moveOrigin(local, false, undefined)).toBeUndefined()
  expect(moveOrigin(local, true, undefined)).toBe(local)
  expect(moveOrigin('http://localhost:8188', false, 'http://localhost:8188/')).toBe(local)
  for (const url of [
    'https://example.invalid',
    'http://127.0.0.1:8188/api',
    'http://someone@localhost:8188',
    'https://localhost.example.invalid',
    'http://127.0.0.1:8188?host=example.invalid',
  ])
    expect(moveOrigin(url, false, url)).toBeUndefined()
})

const root = process.env['PICREATION_COMFYUI_ROOT']
const python = process.env['PICREATION_COMFYUI_PYTHON']

it.skipIf(!root || !python)(
  'validates the complete graph against ComfyUI and renders the same coordinates with native CPU nodes, without weights',
  { timeout: 90_000 },
  async ({ signal }) => {
    const processes = localProcesses(() => {})
    const dir = await mkdtemp(join(tmpdir(), 'picreation-wan-move-'))
    try {
      const program = processes.supervise({
        name: 'ComfyUI',
        command: resolve(python!),
        cwd: resolve(root!),
        port: true,
        args: [
          '-s',
          'main.py',
          '--port',
          '{port}',
          '--listen',
          '127.0.0.1',
          '--base-directory',
          dir,
          '--cpu',
          '--offline',
          '--disable-auto-launch',
          '--disable-all-custom-nodes',
        ],
        ready: { http: '/system_stats', timeoutMs: 60_000 },
      })
      const { port } = await program.ready()
      const comfy = new Comfy(`http://127.0.0.1:${port}`, () => {}, 'studio')
      const setup = await inspectMove(comfy, undefined, signal)
      expect(setup.problem).toContain('CUDA')
      const editor = await comfy.template('video_wanmove_480p.json', signal)
      if (!isEditor(editor)) throw new Error('The official Wan-Move 480p template is missing')
      // No local files should ever be loaded here, even when the release has its own extra model paths.
      const names = new Map(
        filesOf(editor, (why) => {
          throw new Error(why)
        }).map((f) => [f.directory, `not-installed/${f.name}`]),
      )
      const source = join(dir, 'still.png')
      await writeFile(source, png(64, 64))
      const image = await comfy.upload(source, signal)
      const request = await requestFor({
        model: MOVE,
        kind: 'video',
        dir,
        width: 832,
        height: 480,
        duration: 81 / 16,
        fps: 16,
        media: [source],
        steps: 1,
        creation: {
          studio: {
            kind: 'move',
            steps: 1,
            tracks: [
              {
                name: 'diagonal',
                radius: 0.05,
                points: [
                  { x: 0.1, y: 0.1, t: 0 },
                  { x: 0.9, y: 0.9, t: 1 },
                ],
              },
            ],
          },
        },
      })
      const graph = moveGraph(request, request.seed, image, names)
      // ComfyUI validates the graph recursively before accepting a prompt. Every error must be a missing weight.
      const checked = await fetch(`${comfy.base}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ prompt: graph }),
        headers: { 'content-type': 'application/json' },
        signal,
        redirect: 'error',
      })
      const refused = (await checked.json()) as { node_errors: Record<string, { class_type: string; errors: { type: string }[] }> }
      expect(checked.status).toBe(400)
      const failures = Object.values(refused.node_errors)
      expect(failures.map((f) => f.class_type).sort()).toEqual(['CLIPLoader', 'CLIPVisionLoader', 'UNETLoader', 'VAELoader'])
      for (const failure of failures) expect(failure.errors.map((e) => e.type)).toEqual(['value_not_in_list'])

      // Execute the track input and video output on a 64×64 visualization, not a substitute inference path in the backend.
      const small = moveGraph({ ...request, width: 64, height: 64 }, request.seed, image, names)
      const preview = Object.fromEntries(
        Object.entries(small).filter(([, node]) =>
          ['LoadImage', 'ImageScale', 'PrimitiveStringMultiline', 'WanMoveTracksFromCoords', 'CreateVideo', 'SaveVideo'].includes(
            node.class_type,
          ),
        ),
      )
      const motion = Object.values(small).find((n) => n.class_type === 'WanMoveTrackToVideo')!.inputs
      preview['visualize'] = {
        class_type: 'WanMoveVisualizeTracks',
        inputs: { images: motion['start_image'], tracks: motion['tracks'], line_resolution: 4, circle_size: 2, opacity: 1, line_width: 1 },
      }
      Object.values(preview).find((n) => n.class_type === 'CreateVideo')!.inputs['images'] = ['visualize', 0]
      const follow = { signal, progress: () => {} }
      const results = await comfy.run(preview, follow, () => {})
      expect(results).toMatchObject([{ type: 'output', filename: expect.stringMatching(/\.mp4$/) }])
      const clip = join(dir, 'clip.mp4')
      await comfy.download(results[0]!, clip, follow)
      const bytes = await readFile(clip)
      expect(bytes.toString('ascii', 4, 8)).toBe('ftyp')
      expect(bytes.includes('mdat')).toBe(true)
    } finally {
      await processes.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
