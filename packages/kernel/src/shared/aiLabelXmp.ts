/** The XMP packet that carries a picture's AI label (TC260-PG-20259A), and what its three formats share; see aiLabel.ts. */

/** One character a byte, so a place in the text is that place in the bytes. */
export const latin1 = new TextDecoder('latin1')
export const encoder = new TextEncoder()

export function joined(...parts: Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length
  }
  return whole
}

export const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.length)

const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const RDF_END = '</rdf:RDF>'
const PACKET = encoder.encode(
  '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${RDF_END}</x:xmpmeta><?xpacket end="w"?>`,
)

/** XMP packet `before` with `label` beside what else it says; a packet of its own when the picture had none. */
export function packetWith(label: string, before: Uint8Array = PACKET): Uint8Array {
  const at = latin1.decode(before).lastIndexOf(RDF_END)
  if (at < 0) throw new Error('its XMP has no RDF')
  const property =
    '<rdf:Description rdf:about="" xmlns:TC260="http://www.tc260.org.cn/ns/AIGC/1.0/">' +
    `<TC260:AIGC>${escaped(label)}</TC260:AIGC></rdf:Description>`
  return joined(before.subarray(0, at), encoder.encode(property), before.subarray(at))
}
