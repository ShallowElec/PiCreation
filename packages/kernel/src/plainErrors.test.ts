/**
 * Keeps a caught error's own words, English and with paths in them, out of what a person reads, by reading the sources:
 * sentences in Chinese put together by a template or by `+`, a `KernelError`'s message, and the `reason`, `problem` and
 * `error` of an answer. Its `detail` is `worded`'s, which leaves out what the sentence says already. This does not see a
 * `message` taken out by destructuring, words that pass through a helper with a body or through another error
 * (`new Error(messageOf(error))`, which the table words where it is told), nor the plugins and `packages/agent`, which it
 * does not read.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

const SOURCES = fileURLToPath(new URL('.', import.meta.url))
/** The desktop app's main process, which tells failures in native dialogs and to the page. */
const SHELL = fileURLToPath(new URL('../../../apps/desktop/src/main/', import.meta.url))
const PAGE = fileURLToPath(new URL('../../../apps/desktop/src/renderer/', import.meta.url))

const isChinese = (text: string) => /[\p{Script=Han}：]/u.test(text)
const some = (node: ts.Node, test: (inner: ts.Node) => boolean): boolean =>
  test(node) || ts.forEachChild(node, (inner) => some(inner, test) || undefined) === true

/** Whether `node` hears of a promise's failure: what `catch` is given, or `then` as its second. */
function hearsFailure(node: ts.Node): boolean {
  const call = node.parent
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false
  return call.arguments.indexOf(node as ts.Expression) === { catch: 0, then: 1 }[call.expression.name.text]
}

/**
 * Whether the `name` seen at `from` is a caught error: a `catch`'s, or a parameter that hears of one or is typed as one,
 * or, unless it must be `sure`, named as one with no type to say what it is, which a text in words may be too.
 */
function isCaught(name: string, from: ts.Node, sure = false): boolean {
  for (let node: ts.Node | undefined = from; node; node = node.parent) {
    if (ts.isCatchClause(node) && node.variableDeclaration?.name.getText() === name) return true
    if (!ts.isFunctionLike(node)) continue
    const parameter = node.parameters.find((one) => one.name.getText() === name)
    if (!parameter) continue
    const type = parameter.type?.getText()
    if (type !== undefined && type !== 'unknown') return /Error$|Exception$/.test(type)
    return hearsFailure(node) || ((type === 'unknown' || !sure) && /^(e|err|error|cause|reason|why)$/.test(name))
  }
  return !sure && name === 'error' && madeOf(name, from) === undefined
}

/** What the constant `name` seen at `from` is made of, when a block around it declares it. */
function madeOf(name: string, from: ts.Node): ts.Expression | undefined {
  for (let node: ts.Node | undefined = from; node; node = node.parent)
    if (ts.isBlock(node) || ts.isSourceFile(node))
      for (const statement of node.statements)
        if (ts.isVariableStatement(statement))
          for (const made of statement.declarationList.declarations) if (made.name.getText() === name) return made.initializer
  return undefined
}

const isCaughtError = (node: ts.Node | undefined, sure = false): boolean =>
  node !== undefined && ts.isIdentifier(node) && isCaught(node.text, node, sure)

/** Whether `call` looks for a pattern in what it is given, which takes no more than what it names. */
const looksFor = (call: ts.Node): boolean =>
  ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && /^(exec|test)$/.test(call.expression.name.text)

/** Whether `node` is a caught error's `message`, or its text by `String` or `toString`. */
function readsRaw(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    let of: ts.Node = node.expression
    while (ts.isParenthesizedExpression(of) || ts.isAsExpression(of)) of = of.expression
    return node.name.text === 'message' && isCaughtError(of) && !looksFor(node.parent)
  }
  if (!ts.isCallExpression(node)) return false
  const { expression } = node
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text === 'toString' && isCaughtError(expression.expression)
  return expression.getText() === 'String' && isCaughtError(node.arguments[0])
}

/** Whether `node` takes a caught error's own words for being an `Error`, whoever threw it, and not to compare them. */
function takesAny(node: ts.Node): boolean {
  if (!readsRaw(node) || (ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken))
    return false
  // Put into another error, they are worded where that is told.
  if (ts.isCallExpression(node)) return !ts.isNewExpression(node.parent)
  if (some(node, (inner) => ts.isAsExpression(inner))) return true
  for (let up = node.parent; !ts.isStatement(up); up = up.parent)
    if (
      /\binstanceof Error\b/.test(
        (ts.isConditionalExpression(up) ? up.condition : ts.isBinaryExpression(up) ? up.left : undefined)?.getText() ?? '',
      )
    )
      return true
  return false
}

/** Whether `node` holds the words of a caught error as they came: read from it, or by `messageOf`. */
const holdsRaw = (node: ts.Node, depth = 0): boolean =>
  some(node, (inner) => {
    if (readsRaw(inner)) return true
    if (ts.isPropertyAccessExpression(inner)) return false
    if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression)) {
      const { text } = inner.expression
      if (text === 'messageOf') return true
      if (text === 'String') return false
      const called = depth > 0 ? undefined : madeOf(text, inner)
      return called !== undefined && ts.isArrowFunction(called) && !ts.isBlock(called.body) && holdsRaw(called.body, 1)
    }
    if (!ts.isIdentifier(inner) || depth > 0 || ts.isPropertyAccessExpression(inner.parent)) return false
    const made = madeOf(inner.text, inner)
    return made !== undefined && !ts.isFunctionLike(made) && holdsRaw(made, 1)
  })

/** Where in `source` a node is that `test` finds. */
function placesOf(path: string, source: string, test: (node: ts.Node) => boolean): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (test(node)) found.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

const isSum = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken

/** What a sum adds up, in order; a node that is none, itself. */
const summed = (node: ts.Expression): ts.Expression[] => (isSum(node) ? [...summed(node.left), ...summed(node.right)] : [node])

/** What is put into the text `node` makes with Chinese in it, by a template or by `+`; nothing when it makes none. */
function putInto(node: ts.Node): ts.Expression[] {
  if (ts.isTemplateExpression(node)) {
    const parts = [node.head, ...node.templateSpans.map((span) => span.literal)]
    return parts.some((part) => isChinese(part.text)) ? node.templateSpans.map((span) => span.expression) : []
  }
  if (!isSum(node) || isSum(node.parent)) return []
  const parts = summed(node)
  return parts.some((part) => ts.isStringLiteral(part) && isChinese(part.text)) ? parts : []
}

/** What says alone why something failed: a call's failure, or an answer's `reason`, `problem`, `error` or `detail`. */
function saidAlone(node: ts.Node): ts.Expression | undefined {
  if (ts.isNewExpression(node) && node.expression.getText() === 'KernelError') return node.arguments?.[1]
  if (!ts.isPropertyAssignment(node) || !/^(reason|problem|error|detail)$/.test(node.name.getText())) return undefined
  // The kernel hears this one of the shell, and words it where it tells of it.
  return /\btype: 'keychain'/.test(node.parent.getText()) ? undefined : node.initializer
}

/** Whether `node` is what a function of its file with a body makes, whose words this does not see. */
const isWorded = (node: ts.Expression): boolean =>
  ts.isCallExpression(node) &&
  node.getSourceFile().statements.some((one) => ts.isFunctionDeclaration(one) && one.name?.text === node.expression.getText())

/** Whether `node` is written for the log, which keeps an error's own words. */
const isLogged = (node: ts.Node): boolean =>
  ts.isCallExpression(node.parent) && /(^|\.#?)(log|warn|error)$/.test(node.parent.expression.getText())

/** Where `source` puts a caught error's own words into what a person reads: a sentence in Chinese, or why something failed. */
const rawSentences = (path: string, source: string): string[] =>
  placesOf(path, source, (node) => {
    const alone = saidAlone(node)
    if (alone) return !ts.isTemplateExpression(alone) && !isSum(alone) && !isWorded(alone) && holdsRaw(alone)
    return putInto(node).some((part) => isCaughtError(part, true) || holdsRaw(part)) && !isLogged(node)
  })

/** Every source under `folder`, by its path there, but for tests. */
async function* sourcesOf(folder: string): AsyncGenerator<[path: string, source: string]> {
  for (const name of await readdir(folder, { recursive: true }))
    if (/(?<!\.test)\.tsx?$/.test(name)) yield [name.replaceAll('\\', '/'), await readFile(join(folder, name), 'utf8')]
}

it.each([
  ['its message in brackets', 'try {} catch (e) { say(`打不开（${e.message}）`) }', 1],
  ['its text from a constant', 'try {} catch (e) { const why = e instanceof Error ? e.message : String(e); say(`打不开：${why}`) }', 1],
  ['all it says', 'run().catch((error: unknown) => say(`打不开：${messageOf(error)}`))', 1],
  ['its message as that of an error', 'try {} catch (e) { say(`打不开：${(e as Error).message}`) }', 1],
  ['its text by a helper', 'const text = (e: unknown) => String(e)\ntry {} catch (e) { say(`打不开：${text(e)}`) }', 1],
  ['its message alone, as the failure of a call', "try {} catch (e) { throw new KernelError('refused', e.message) }", 1],
  ['its message added to it', "try {} catch (e) { say('打不开' + '：' + e.message) }", 1],
  ['the error itself', 'try {} catch (e) { say(`打不开：${e}`) }', 1],
  ['its text by toString', 'try {} catch (e) { say(`打不开：${e.toString()}`) }', 1],
  ['the message of a failure by any name', "run().catch((x) => say('打不开：' + x.message))", 1],
  ['its message as an answer’s reason', "run().then(use, (x: unknown) => ({ driver: 'unknown', reason: (x as Error).message }))", 1],
  ['its message as an answer’s problem', 'try {} catch (e) { return { problem: messageOf(e) } }', 1],
  ['the words for it', 'try {} catch (e) { say(saying(`打不开「${name}」`, e)) }', 0],
  ['all it says as the detail beside one', 'try {} catch (e) { return { message: UNKNOWN, detail: messageOf(e) } }', 1],
  ['what the sentence leaves out as its detail', 'try {} catch (e) { return { detail: worded(e).detail } }', 0],
  ['the words for it as an answer’s reason', 'try {} catch (e) { return { reason: worded(e).message } }', 0],
  ['a reason already in words', 'const said = (reason: string) => `无法运行：${reason}`', 0],
  ['what a pattern takes out of its message', 'try {} catch (e) { say(`没有权限写入「${PATH.exec(e.message)?.[1]}」`) }', 0],
  ['its message in a line of the log', 'try {} catch (e) { log(`could not open it: ${e.message}`) }', 0],
  ['its message in a Chinese line of the log', 'try {} catch (e) { this.#log(`打不开：${e.message}`) }', 0],
])('finds a sentence with %s', (_, source, times) => {
  expect(rawSentences('one.ts', source)).toHaveLength(times)
})

it.each([
  ['its message where it is an Error', "try {} catch (e) { say(e instanceof Error ? e.message : '打不开') }", 1],
  ['its message where it is an Error, else ours', "try {} catch (e) { say((e instanceof Error && e.message) || '打不开') }", 1],
  ['its message as that of an Error', 'run().catch((e: unknown) => say((e as Error).message))', 1],
  ['its text', 'run().catch((e: unknown) => say(String(e)))', 1],
  ['the kernel’s message', "try {} catch (e) { if (e instanceof KernelError && e.code === 'invalid') say(e.message) }", 0],
  ['a message it compares', "try {} catch (e) { if (e instanceof Error && e.message === 'busy') wait() }", 0],
  ['its text as another error', 'run().catch((e: unknown) => keep(new Error(String(e))))', 0],
])('finds on a page %s', (_, source, times) => {
  expect(placesOf('one.tsx', source, takesAny)).toHaveLength(times)
})

it('puts no system’s own words, English and with paths in them, into a sentence for a person', async () => {
  const found: string[] = []
  for await (const [path, source] of sourcesOf(SOURCES)) found.push(...rawSentences(path, source))
  for await (const [path, source] of sourcesOf(SHELL)) found.push(...rawSentences(path, source))
  expect(found, 'say these with `saying`, `because` or `worded` (shared/reason.ts)').toEqual([])
})

// What it says goes into a dialog or a state as it is, in no sentence the rule above could find.
it('has the shell read an error’s words only through the table', async () => {
  const found: string[] = []
  for await (const [path, source] of sourcesOf(SHELL)) found.push(...placesOf(path, source, readsRaw))
  expect(found, 'tell these with `inFull` or `worded`, and log them with `messageOf`').toEqual([])
})

// The page hears of the kernel by a `KernelError`, in words already, so only those of any error are not to be read.
it('has the page read any error’s words only through the table', async () => {
  const found: string[] = []
  for await (const [path, source] of sourcesOf(PAGE)) found.push(...placesOf(path, source, takesAny))
  expect(found, 'tell these with `wordsOf`, what they leave out behind 「详情」 (`Said`)').toEqual([])
})
