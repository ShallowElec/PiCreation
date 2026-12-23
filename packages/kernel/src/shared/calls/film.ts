import { z } from 'zod'
import { call, type CallTable } from '../rpc'
import type { FilmJob, FilmPreflight } from '../filmExport'
import { cutSchema, type FilmSource } from '../timeline'

const job = z.string().min(1).max(128)
const saved = z.strictObject({
  documentId: z.string().min(1),
  episodeId: z.string().min(1),
  cut: cutSchema,
})
const output = saved.extend({
  format: z.enum(['mp4', 'webm']),
  captions: z.enum(['none', 'srt', 'embedded', 'burn']),
})

export const filmCalls = {
  checkFilm: call('own', output).returns<FilmPreflight>(),
  /** Answers as the export starts; how it goes on is on `filmJob`, and its record is in the film once it is done. */
  exportFilm: call('own', output).returns<FilmJob>(),
  /** Stops the film job of this id, for the person who started it, and answers once it has ended. */
  cancelFilm: call('edit', job).returns(),
  transcribeFilmSound: call(
    'own',
    saved.extend({ soundId: z.string().min(1), language: z.enum(['auto', 'zh', 'en']) }),
    job,
  ).returns<string>(),
  filmAudioSource: call('edit', z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1)).returns<FilmSource>(),
} satisfies CallTable
