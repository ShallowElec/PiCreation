/**
 * Keeps a caught error's own words, English and with paths in them, out of what a person reads, by reading the sources:
 * sentences in Chinese put together by a template or by `+`, a `KernelError`'s message, and the `reason`, `problem` and
 * `error` of an answer. Its `detail` is `worded`'s, which leaves out what the sentence says already. Of the page, any of a
 * caught error's words but the app's own. This does not see words that pass through a helper with a body or through
 * another error (`new Error(messageOf(error))`, which the table words where it is told), what a sentence takes from a
 * `message` got by destructuring or an error boundary from its state, nor the plugins and `packages/agent`, which it does
 * not read.
 */
import { readdirSync, readFileSync } from 'node:fs'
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
    // Whatever type it is given there, a promise fails with anything.
    if (hearsFailure(node)) return true
    const type = parameter.type?.getText()
    // One of these two is the app's own, in words already.
    if (type !== undefined && type !== 'unknown') return /(?<!^Kernel|^Command)Error$|Exception$/.test(type)
    return (type === 'unknown' || !sure) && /^(e|err|error|cause|reason|why)$/.test(name)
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

/** What `node` is without brackets around it and the type it is taken `as`. */
function bare(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) node = node.expression
  return node
}

/** The error `node` takes the words of, whatever it is: its `message`, also by destructuring, or its text by any means. */
function readOf(node: ts.Node): ts.Node | undefined {
  if (ts.isPropertyAccessExpression(node)) return /^(message|toString)$/.test(node.name.text) ? bare(node.expression) : undefined
  if (ts.isCallExpression(node)) return /^(String|messageOf)$/.test(node.expression.getText()) ? node.arguments[0] : undefined
  if (ts.isIdentifier(node)) return ts.isTemplateSpan(node.parent) || isSum(node.parent) ? node : undefined
  if (!ts.isBindingElement(node) || (node.propertyName ?? node.name).getText() !== 'message') return undefined
  const from = node.parent.parent
  return ts.isVariableDeclaration(from) && from.initializer ? bare(from.initializer) : undefined
}

/** Whether nothing after `node` runs once it has. */
const leaves = (node: ts.Node | undefined): boolean =>
  node !== undefined && (ts.isBlock(node) ? leaves(node.statements.at(-1)) : ts.isThrowStatement(node) || ts.isReturnStatement(node))

/** Whether the caught error `name` is asked for being the app's own, in words already, on the way to `node`. */
function isOurs(name: string, node: ts.Node): boolean {
  const own = `${name} instanceof (KernelError|CommandError)`
  const passes = new RegExp(String.raw`(^| && )${own}($| && )`)
  const stops = new RegExp(String.raw`^!\(${own}\)($| \|\| )`)
  for (let at = node; !ts.isFunctionLike(at) && !ts.isSourceFile(at); at = at.parent) {
    const up = at.parent
    if (ts.isIfStatement(up) && at === up.thenStatement && passes.test(up.expression.getText())) return true
    if (ts.isConditionalExpression(up) && at === up.whenTrue && passes.test(up.condition.getText())) return true
    if (ts.isBinaryExpression(up) && at === up.right && up.operatorToken.getText() === '&&' && passes.test(up.left.getText())) return true
    const before = ts.isBlock(up) ? up.statements.filter((one) => one.pos < at.pos) : []
    if (before.some((one) => ts.isIfStatement(one) && stops.test(one.expression.getText()) && leaves(one.thenStatement))) return true
  }
  return false
}

/** Whether the text `node` is only compared, or asked for what it holds. */
const isAsked = ({ parent }: ts.Node): boolean =>
  (ts.isBinaryExpression(parent) && /^[!=]==$/.test(parent.operatorToken.getText())) ||
  (ts.isPropertyAccessExpression(parent) && /^(includes|startsWith)$/.test(parent.name.text)) ||
  looksFor(parent)

/** Whether `node` takes a caught error's own words to show them, and not to ask what they are, for the log or into another error. */
function takesAny(node: ts.Node): boolean {
  const error = readOf(node)
  if (!error || !ts.isIdentifier(error) || !isCaught(error.text, error, true) || isOurs(error.text, node) || isAsked(node)) return false
  // Put into another error, they are worded where that is told.
  if (ts.isNewExpression(node.parent) || isLogged(ts.isTemplateSpan(node.parent) ? node.parent.parent : node)) return false
  for (let up = node.parent; !ts.isSourceFile(up); up = up.parent)
    if (ts.isMethodDeclaration(up)) return up.name.getText() !== 'getDerivedStateFromError'
  return true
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
  ts.isCallExpression(node.parent) && /(^|\.#?)(log|logPage|pluginLog|warn|error)$/.test(node.parent.expression.getText())

/** Where `source` puts a caught error's own words into what a person reads: a sentence in Chinese, or why something failed. */
const rawSentences = (path: string, source: string): string[] =>
  placesOf(path, source, (node) => {
    const alone = saidAlone(node)
    if (alone) return !ts.isTemplateExpression(alone) && !isSum(alone) && !isWorded(alone) && holdsRaw(alone)
    return putInto(node).some((part) => isCaughtError(part, true) || holdsRaw(part)) && !isLogged(node)
  })

/** Give each source directory its own test deadline. Scanning the whole kernel in one test exceeded it on CI. */
function sourcesOf(folder: string) {
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((name) => /(?<!\.test)\.tsx?$/.test(name))
    .map((name) => name.replaceAll('\\', '/'))
    .sort()
  return [...Map.groupBy(files, (path) => path.slice(0, path.lastIndexOf('/') + 1) || '.')]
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
  ['its message once it is an Error', 'try {} catch (e) { if (e instanceof Error) say(e.message) }', 1],
  ['its message as its type here has it', 'run().catch((e: Error) => say(e.message))', 1],
  ['its message as the kernel’s, which its type here only claims', 'run().catch((e: KernelError) => say(e.message))', 1],
  ['its message taken out of it', 'try {} catch (e) { const { message } = e as Error; say(message) }', 1],
  ['its message once it is not the kernel’s', 'try {} catch (e) { if (e instanceof KernelError) stop(); else say(e.message) }', 1],
  ['its text', 'run().catch((e: unknown) => say(String(e)))', 1],
  ['its text by a template', 'run().catch((e: unknown) => say(`${e}`))', 1],
  ['all it says', 'run().catch((e: unknown) => say(messageOf(e)))', 1],
  ['the kernel’s message', "try {} catch (e) { if (e instanceof KernelError && e.code === 'invalid') say(e.message) }", 0],
  ['a command’s own', 'try {} catch (e) { if (!(e instanceof CommandError)) throw e\nsay(e.message) }', 0],
  ['the message of one typed as the kernel’s', 'const said = (e: KernelError) => say(e.message)', 0],
  ['the kernel’s message or nothing', 'try {} catch (e) { say(e instanceof KernelError && e.message) }', 0],
  [
    'the kernel’s message of one code',
    "try {} catch (e) { if (!(e instanceof KernelError) || e.code !== 'invalid') throw e\nsay(e.message) }",
    0,
  ],
  [
    'the kernel’s message, any other told first',
    'try {} catch (e) { if (!(e instanceof KernelError)) { tell(e); return }\nsay(e.message) }',
    0,
  ],
  ['any message, though others were told', 'try {} catch (e) { if (!(e instanceof KernelError)) { tell(e) }\nsay(e.message) }', 1],
  ['all it says, for the log', 'run().catch((e: unknown) => logPage(where, `${what}: ${messageOf(e)}`))', 0],
  ['what an error boundary keeps', 'class Edge { static getDerivedStateFromError(e: unknown) { return { error: messageOf(e) } } }', 0],
  ['a message it compares', "try {} catch (e) { if (e instanceof Error && e.message === 'busy') wait() }", 0],
  [
    'a message it searches',
    "run().catch((e: Error) => e.message.includes('busy') || BUSY.test(e.message) || e.message !== '' || stop())",
    0,
  ],
  ['its text as another error', 'run().catch((e: unknown) => keep(new Error(String(e))))', 0],
])('finds on a page %s', (_, source, times) => {
  expect(placesOf('one.tsx', source, takesAny)).toHaveLength(times)
})

for (const [area, root] of [
  ['kernel', SOURCES],
  ['shell', SHELL],
] as const) {
  it.each(sourcesOf(root))(
    `${area}/%s puts no system’s own words, English and with paths in them, into a sentence for a person`,
    (_, files) => {
      const found = files.flatMap((path) => rawSentences(path, readFileSync(join(root, path), 'utf8')))
      expect(found, 'say these with `saying`, `because` or `worded` (shared/reason.ts)').toEqual([])
    },
  )
}

// What it says goes into a dialog or a state as it is, in no sentence the rule above could find.
it.each(sourcesOf(SHELL))('shell/%s reads an error’s words only through the table', (_, files) => {
  const found = files.flatMap((path) => placesOf(path, readFileSync(join(SHELL, path), 'utf8'), readsRaw))
  expect(found, 'tell these with `inFull` or `worded`, and log them with `messageOf`').toEqual([])
})

// The page hears of the kernel by a `KernelError`, in words already, so only those of any error are not to be read.
it.each(sourcesOf(PAGE))('renderer/%s reads any error’s words only through the table', (_, files) => {
  const found = files.flatMap((path) => placesOf(path, readFileSync(join(PAGE, path), 'utf8'), takesAny))
  expect(found, 'tell these with `wordsOf`, what they leave out behind 「详情」 (`Said`)').toEqual([])
})
