import { z } from 'zod'
import { createSchema, type Creation } from '../filmCreation'
import { call, type CallTable } from '../rpc'
import type { FilmJob, FilmPreflight } from '../filmExport'
import { finishSchema, type FinishResult } from '../finish'
import { storedCutSchema } from '../timeline'
import { MEDIA_ID } from '../mediaId'
import type { StudioMedia } from '../studio'

const job = z.string().min(1).max(128)
export const saved = z.strictObject({
  documentId: z.string().min(1),
  episodeId: z.string().min(1),
  /** As it is stored, so that it is the one the caller sees; what its clips play is worked out from the document. */
  cut: storedCutSchema,
})
const side = z.int().min(16).max(7680).multipleOf(2)
export const outputOptions = z.strictObject({
  range: z
    .strictObject({ start: z.int().nonnegative(), end: z.int().positive() })
    .refine(({ start, end }) => start < end, '出点必须晚于入点')
    .optional(),
  size: z.strictObject({ width: side, height: side }).optional(),
  quality: z.enum(['draft', 'standard', 'high']).optional(),
})
const output = saved.extend({
  format: z.enum(['mp4', 'webm']),
  captions: z.enum(['none', 'srt', 'embedded', 'burn']),
  ...outputOptions.shape,
})
/** `mark` shows 「AI 生成」 at the start of a film with anything in it that a model made. */
const marked = output.extend({ mark: z.boolean(), name: z.string().trim().min(1).max(128).optional() })

export const filmCalls = {
  studioMediaInfo: call('view', z.string().regex(MEDIA_ID)).returns<StudioMedia>({
    plumbing: 'Reads a local source’s actual display size and timing without installing any component',
    of: 'node.create',
  }),
  /** Return a proposal against this exact snapshot, not a write to whichever cut opens next. */
  finishFilm: call('own', saved.extend({ rev: z.int().nonnegative(), operation: finishSchema }), job).returns<FinishResult>({
    plumbing: 'Prepares a local finishing proposal for the cut editor or finish_cut',
    of: 'film.save',
  }),
  composeFilm: call('own', saved.extend({ rev: z.int().nonnegative(), operation: createSchema }), job).returns<Creation>({
    plumbing: 'Prepares a composition proposal for the cut editor or compose_cut',
    of: 'film.save',
  }),
  checkFilm: call('own', output).returns<FilmPreflight>({ plumbing: 'Shows what an export would lack before it starts', of: 'exportFilm' }),
  /** Answers as the export starts; how it goes on is on `filmJob`, and its record is in the film once it is done. */
  exportFilm: call('own', marked).returns<FilmJob>({
    title: '导出成片',
    at: 'film',
    risks: ['code'],
    undo: 'none',
    note: '还没有 FFmpeg 时会先下载安装',
  }),
  /** Stops the film job of this id, for the person who started it, and answers once it has ended. */
  cancelFilm: call('edit', job).returns({ title: '取消剪辑任务', at: 'film', risks: ['interrupt'], undo: 'none' }),
  /** `soundId` may also name a main video clip until its sound is detached. */
  transcribeFilmSound: call(
    'own',
    saved.extend({ soundId: z.string().min(1), language: z.enum(['auto', 'zh', 'en']) }),
    job,
  ).returns<string>({
    title: '本机转写',
    at: 'film',
    risks: ['code'],
    undo: 'look',
    note: '得到的文字要另外存进剪辑；还没有 FFmpeg 时会先下载安装',
  }),
  /**
   * Whether a video of the project has a sound to detach, which takes an FFmpeg to see. Only with `fetch`, as when a person
   * detaches it, is one downloaded first; without, the answer is null, not known, while there is none.
   */
  filmHasSound: call('edit', z.string().min(1), z.boolean().optional()).returns<boolean | null>({
    plumbing: 'Looks whether a video has a sound to detach',
  }),
} satisfies CallTable
