import { renameSync, writeFileSync } from 'node:fs'

/** A worker interrupted mid-write must leave its last complete observation readable. */
export function writeEvidence(path: string, data: object, secret?: string) {
  const redact = secret
    ? (_: string, value: unknown) => (typeof value === 'string' ? value.replaceAll(secret, '[redacted]') : value)
    : undefined
  const next = `${path}.tmp`
  writeFileSync(next, JSON.stringify(data, redact, 2))
  renameSync(next, path)
}
