import { z } from 'zod'
import { call, type CallTable } from '../rpc'
import type { FilmExport } from '../film'
import type { FilmPreflight } from '../filmExport'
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
  exportFilm: call('own', output, job).returns<FilmExport>(),
  cancelFilm: call('own', job).returns(),
  transcribeFilmSound: call(
    'own',
    saved.extend({ soundId: z.string().min(1), language: z.enum(['auto', 'zh', 'en']) }),
    job,
  ).returns<string>(),
  filmAudioSource: call('own', z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1)).returns<FilmSource>(),
} satisfies CallTable
