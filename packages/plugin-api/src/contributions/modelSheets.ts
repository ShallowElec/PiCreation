import { z } from 'zod'
import { byId, defineKind, httpsUrl, uniqueIds } from './kind'
import { familyId, modelGuidance } from './modelFamilies'

const target = z.union([
  z.strictObject({ repo: z.string().regex(/^[\w-]+(?:\.[\w-]+)*\/[\w-]+(?:\.[\w-]+)*$/, 'a repository is owner/name') }),
  z.strictObject({ identity: familyId }),
  z.strictObject({ family: familyId }),
])

// The plugin contract has neither DOM nor Node types. Check the raw text before URL parsing can strip control characters.
declare const URL: new (value: string) => { username: string; password: string; hostname: string }
const sourceUrl = z
  .string()
  .max(2048)
  .regex(/^https:\/\/(?!\/)[^\s\\\p{Cc}\p{Cf}]+$/iu)
  .pipe(httpsUrl)
  .pipe(
    z.string().refine((value) => {
      const { username, password, hostname } = new URL(value)
      return !username && !password && z.regexes.domain.test(hostname) && !/\.(local|localhost|internal)$/.test(hostname)
    }, 'a source must be a public HTTPS address without credentials'),
  )

const fact = z.strictObject({
  topic: z.enum(['writing', 'parameters', 'strength', 'weakness', 'input', 'licence', 'terms', 'price', 'retirement']),
  text: z
    .string()
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]{1,120}$/u, 'a fact is one line of at most 120 characters')
    .trim()
    .min(1),
  source: z.enum(['official', 'measured', 'community']),
  url: sourceUrl,
  checked: z.iso.date(),
})

/** One account of a model or family. `of` can name several editions, such as the original weights and a quantization. */
const sheet = z
  .strictObject({
    id: familyId,
    of: z.array(target).min(1),
    facts: z.array(fact).min(1),
    ...modelGuidance,
  })
  .superRefine(({ of, facts }, ctx) => {
    const family = of.some((t) => 'family' in t)
    const count = { strength: 0, weakness: 0 }
    for (const [i, { topic }] of facts.entries()) {
      if (family && (topic === 'licence' || topic === 'terms'))
        ctx.addIssue({ code: 'custom', path: ['facts', i, 'topic'], message: 'licences and terms cannot apply to a whole family' })
      if ((topic === 'strength' || topic === 'weakness') && ++count[topic] > 3)
        ctx.addIssue({ code: 'custom', path: ['facts', i, 'topic'], message: 'at most three strengths and three weaknesses' })
    }
  })

export const modelSheets = defineKind({
  schema: z.array(sheet).refine(uniqueIds, 'each model sheet needs an id of its own'),
  entries: byId,
})

export type ModelSheet = z.infer<typeof sheet>
