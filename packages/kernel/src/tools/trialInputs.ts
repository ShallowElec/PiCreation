/**
 * What a trial of a platform works on where its models take a file: a picture drawn here, or a clip of it, never the
 * person's own.
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GenerateRequest, MediaKind } from '@picreation/plugin-api'
import { loadSharp } from '../loadSharp'
import { TRIAL_CLIP } from './trialClip'

type Task = (at: { picture: string; mask: string; clip: string }, size: { width: number; height: number }) => Partial<GenerateRequest>

const CLIP = { width: 832, height: 480, duration: 2 }

/** The tasks a trial can ask for and what each makes; those of `takes` work on what that says, the others on the prompt alone. */
export const TRIAL_TASKS: Readonly<Record<string, { makes: MediaKind; takes?: Task; clip?: true }>> = {
  'text-to-image': { makes: 'image' },
  'text-to-video': { makes: 'video' },
  'text-to-audio': { makes: 'audio' },
  'text-to-speech': { makes: 'audio' },
  'image-to-image': { makes: 'image', takes: ({ picture }) => ({ init: { path: picture, strength: 0.6 } }) },
  inpaint: { makes: 'image', takes: ({ picture, mask }) => ({ init: { path: picture, strength: 1 }, mask }) },
  outpaint: { makes: 'image', takes: ({ picture, mask }) => ({ init: { path: picture, strength: 1 }, mask }) },
  references: { makes: 'image', takes: ({ picture }) => ({ references: [picture] }) },
  'instruct-edit': { makes: 'image', takes: ({ picture }) => ({ references: [picture] }) },
  upscale: { makes: 'image', takes: ({ picture }) => ({ media: [picture], params: { factor: UPSCALE } }) },
  'remove-background': { makes: 'image', takes: ({ picture }) => ({ media: [picture] }) },
  depth: { makes: 'image', takes: ({ picture }) => ({ media: [picture] }) },
  segment: {
    makes: 'image',
    takes: ({ picture }, { width, height }) => ({
      media: [picture],
      params: { points: [{ x: Math.round(width / 2), y: Math.round(height * 0.55), include: true }] },
    }),
  },
  erase: { makes: 'image', takes: ({ picture, mask }) => ({ media: [picture, mask] }) },
  'camera-angle': {
    makes: 'image',
    takes: ({ picture }) => ({ media: [picture], params: { azimuth: 45, elevation: 0, distance: 1 } }),
  },
  'image-to-video': { makes: 'video', takes: ({ picture }) => ({ firstFrame: picture }) },
  'last-frame': { makes: 'video', takes: ({ picture }) => ({ firstFrame: picture, lastFrame: picture }) },
  'video-extend': { makes: 'video', clip: true, takes: ({ clip }) => ({ media: [clip] }) },
  'video-interpolate': { makes: 'video', clip: true, takes: ({ clip }) => ({ media: [clip], params: { multiplier: 2 } }) },
  'video-upscale': { makes: 'video', clip: true, takes: ({ clip }) => ({ media: [clip], params: { factor: UPSCALE } }) },
  'video-to-audio': { makes: 'audio', clip: true, takes: ({ clip }) => ({ media: [clip] }) },
}
const UPSCALE = 2

/** The size and length `task` is asked for by itself, where its model names none: what it works on, larger where it enlarges. */
export function sizeOf(task: string): { width: number; height: number; duration?: number } {
  const by = task.endsWith('upscale') ? UPSCALE : 1
  if (TRIAL_TASKS[task]?.clip) return { width: CLIP.width * by, height: CLIP.height * by, duration: CLIP.duration }
  return { width: 1024, height: 1024 }
}

/** What `task` works on, in folder `dir`. */
export const inputsOf = (task: string, dir: string, size: { width: number; height: number }): Partial<GenerateRequest> =>
  TRIAL_TASKS[task]?.takes?.({ picture: join(dir, 'picture.png'), mask: join(dir, 'mask.png'), clip: join(dir, 'clip.mp4') }, size) ?? {}

/** Writes what `inputsOf` names. */
export async function writeInputs(task: string, dir: string, { width, height }: { width: number; height: number }): Promise<void> {
  const { takes, clip } = TRIAL_TASKS[task] ?? {}
  if (!takes) return
  if (clip) return writeFile(join(dir, 'clip.mp4'), TRIAL_CLIP, 'base64')
  const by = task === 'upscale' ? UPSCALE : 1
  const sharp = await loadSharp()
  const drawn = (body: string) =>
    sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" width="${width / by}" height="${height / by}" preserveAspectRatio="xMidYMid slice">${body}</svg>`,
      ),
    ).png()
  const apple = (fill: string) => `<circle cx="4" cy="4.4" r="1.6" fill="${fill}"/>`
  await drawn(
    `<path fill="#dfe6ea" d="M0 0h8v8H0z"/><path fill="#fafafa" d="M0 5h8v3H0z"/>${apple('#c8202c')}` +
      '<path stroke="#5b3a1e" stroke-width=".18" d="M4 2.9 4.2 2.2"/>',
  ).toFile(join(dir, 'picture.png'))
  await drawn(`<path d="M0 0h8v8H0z"/>${apple('#fff')}`).toFile(join(dir, 'mask.png'))
}
