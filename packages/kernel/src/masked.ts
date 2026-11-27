/** A credential shorter than this is not looked for: it would match ordinary words and numbers. */
const SECRET_MIN = 4

/**
 * `text` with every one of `secrets` in it masked, as typed and as an address carries it: what a page shows or a model
 * reads can hold a key, in a URL that signs in by query or in a platform's answer that echoes it.
 */
export function masked(text: string, secrets: Iterable<string>): string {
  const forms = [...secrets]
    .filter((secret) => secret.length >= SECRET_MIN)
    .flatMap((v) => [v, encodeURIComponent(v), new URLSearchParams({ v }).toString().slice(2)])
  // The longest first, so a key that contains another is masked whole rather than around the other.
  return [...new Set(forms)].sort((a, b) => b.length - a.length).reduce((t, v) => t.replaceAll(v, '••••'), text)
}
