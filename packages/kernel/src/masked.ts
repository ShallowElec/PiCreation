/** A credential shorter than this is not looked for: it would match ordinary words and numbers. */
const SECRET_MIN = 4
/** Shorter than this, what it gives in base64 is too few characters to look for. */
const ENCODED_MIN = 8

/** What stands for `secret` within a longer text in base64, whichever of its three places in a group it begins at. */
function encoded(secret: string): string[] {
  const bytes = Buffer.from(secret)
  if (bytes.length < ENCODED_MIN) return []
  return [0, 1, 2].flatMap((before) => {
    const size = before + bytes.length
    const all = Buffer.concat([Buffer.alloc(before), bytes])
    // The characters at either end hold bits of what stands beside it, too.
    const [from, to] = [Math.ceil((before * 8) / 6), Math.floor((size * 8) / 6)]
    return [all.toString('base64').slice(from, to), all.toString('base64url').slice(from, to)]
  })
}

/**
 * `text` with every one of `secrets` in it masked, as typed, as an address carries it and in base64, as signing in does: what a page shows or a model
 * reads can hold a key, in a URL that signs in by query or in a platform's answer that echoes it.
 */
export function masked(text: string, secrets: Iterable<string>): string {
  const forms = [...secrets]
    .filter((secret) => secret.length >= SECRET_MIN)
    .flatMap((v) => [v, encodeURIComponent(v), new URLSearchParams({ v }).toString().slice(2), ...encoded(v)])
  // The longest first, so a key that contains another is masked whole rather than around the other.
  return [...new Set(forms)].sort((a, b) => b.length - a.length).reduce((t, v) => t.replaceAll(v, '••••'), text)
}
