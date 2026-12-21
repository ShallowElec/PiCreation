import { z } from 'zod'
import { call, type CallTable } from '../rpc'
import type { FilmExport } from '../film'
import type { FilmPreflight } from '../filmExport'
import { cutSchema } from '../timeline'

const job = z.string().min(1).max(128)
const output = z.strictObject({
  documentId: z.string().min(1),
  episodeId: z.string().min(1),
  cut: cutSchema,
  format: z.enum(['mp4', 'webm']),
  captions: z.enum(['none', 'srt', 'embedded', 'burn']),
})

export const filmCalls = {
  checkFilm: call('own', output).returns<FilmPreflight>(),
  exportFilm: call(['own', 'edit'], output, job).returns<FilmExport>(),
  cancelFilm: call(['own', 'edit'], job).returns(),
} satisfies CallTable
