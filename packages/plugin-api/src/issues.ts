import { z } from 'zod'

/**
 * Has zod word its messages in Chinese, for the people who read them. The locale is global to a process, so each
 * process that shows them calls this once as it starts; a message for a model is parsed with `IN_ENGLISH` instead.
 */
export function chineseIssues(): void {
  z.config(z.locales.zhCN())
}

/** Parse options whose messages stay in English whatever the process's locale, for the text a model reads. */
export const IN_ENGLISH: z.core.ParseContext<z.core.$ZodIssue> = { error: z.locales.en().localeError }

/** What people call the fields of a value: a field's title, or its title and those of the fields inside it. */
export interface FieldTitles {
  readonly [key: string]: string | { readonly title: string; readonly fields: FieldTitles }
}

/**
 * What a value people fill in has to be, by the kind of field, in the words every check of such a value says after the
 * field's title: 「亮度」不能大于 100. The answers to the kernel's questions (`shared/ask.ts`) are checked in these too.
 */
export const MUST = {
  fill: '还没有填',
  text: '要填文字',
  number: '要填数字',
  integer: '要填整数',
  boolean: '要选是或否',
  choice: '要从选项里选一个',
  atLeast: (n: number | bigint) => `不能小于 ${n}`,
  atMost: (n: number | bigint) => `不能大于 ${n}`,
}

const TYPES: Record<string, string> = { string: MUST.text, number: MUST.number, int: MUST.integer, boolean: MUST.boolean }

/** A bound zod checked, as a number's or a length's: 不能大于 1, 最多 20 个字, 至少 1 项. */
function bound(issue: z.core.$ZodIssueTooBig | z.core.$ZodIssueTooSmall): string {
  const big = issue.code === 'too_big'
  const n = big ? issue.maximum : issue.minimum
  const unit = issue.origin === 'string' ? '个字' : issue.origin === 'array' || issue.origin === 'set' ? '项' : undefined
  if (unit === undefined) {
    if (issue.inclusive === false) return big ? `要小于 ${n}` : `要大于 ${n}`
    return big ? MUST.atMost(n) : MUST.atLeast(n)
  }
  if (!big && Number(n) === 1) return MUST.fill
  return big ? `最多 ${n} ${unit}` : `至少 ${n} ${unit}`
}

/**
 * What is wrong with a value, by what zod found, never in zod's own words, which name types and codes. The issue no
 * longer has the value, but zod named it in the message: one zod would word the same of a missing value is missing.
 */
function wrong(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type':
      return zodWords({ ...issue, input: undefined }, issue.message) ? MUST.fill : (TYPES[issue.expected] ?? '格式不对')
    case 'invalid_value':
      return issue.values.length === 1 ? `只能是 ${String(issue.values[0])}` : MUST.choice
    case 'too_big':
    case 'too_small':
      return bound(issue)
    case 'not_multiple_of':
      return Number(issue.divisor) === 1 ? MUST.integer : `要是 ${issue.divisor} 的倍数`
    case 'unrecognized_keys':
      return `没有${issue.keys.map((key) => `「${key}」`).join('、')}这一项`
    // What these say in zod's words names a format, a pattern or a schema; people need only know the value is wrong.
    case 'invalid_format':
    case 'invalid_union':
    case 'invalid_key':
    case 'invalid_element':
    case 'custom':
      return '格式不对'
  }
}

/** What zod says of an issue by itself, in each language a process has it speak (`chineseIssues`). */
const DEFAULTS = [z.locales.en().localeError, z.locales.zhCN().localeError]

/** Whether `message` is what zod says by itself of `issue`, in any language a process has it speak. */
function zodWords(issue: z.core.$ZodRawIssue, message: string): boolean {
  return DEFAULTS.some((said) => {
    const words = said(issue)
    return (typeof words === 'string' ? words : words?.message) === message
  })
}

/**
 * Whether the schema gave `issue` its message, as `regex(…, '…')` and `refine` do: a sentence for people, kept as it
 * is. zod words the rest itself; what it says of a wrong type depends on the value, which the issue no longer has, and
 * no schema here words one.
 */
function ownMessage(issue: z.core.$ZodIssue): boolean {
  return issue.code !== 'invalid_type' && !zodWords(issue as z.core.$ZodRawIssue, issue.message)
}

/**
 * The issues of `error` as one sentence, each the field by its title and what is wrong with it in the app's words:
 * 「旋转」要从选项里选一个. A nested field names each field on its path, `›` between them; a key without a title is named
 * by itself, a place in a list by its number, and the fields of a list's items are titled as the list's own. A message
 * of the schema's own follows its field after a colon, as it is a sentence of its own.
 */
export function explainIssues(error: Pick<z.ZodError, 'issues'>, titles: FieldTitles = {}): string {
  return error.issues
    .map((issue) => {
      const at = fieldPath(issue.path, titles)
      if (ownMessage(issue)) return at ? `${at}：${issue.message}` : issue.message
      return at ? `「${at}」${wrong(issue)}` : wrong(issue)
    })
    .join('；')
}

function fieldPath(path: readonly PropertyKey[], titles: FieldTitles): string {
  const names: string[] = []
  let level: FieldTitles | undefined = titles
  for (const key of path) {
    if (typeof key === 'number') {
      names.push(`第 ${key + 1} 项`)
      continue
    }
    const name = String(key)
    const entry: FieldTitles[string] | undefined = level && Object.hasOwn(level, name) ? level[name] : undefined
    names.push(typeof entry === 'string' ? entry : (entry?.title ?? name))
    level = typeof entry === 'object' ? entry.fields : undefined
  }
  return names.join(' › ')
}
