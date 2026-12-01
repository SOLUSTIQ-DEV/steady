/**
 * The shape of an encrypted JSON value as stored (see core/crypto). Kept apart from the cipher so
 * size checks can recognise an envelope without loading `node:crypto`.
 */

/** Marker of the envelope format. */
export const ENVELOPE_VERSION = "steady.enc.v1"

/** An AES-256-GCM encrypted JSON value. `data` is the ciphertext, as long as the plaintext. */
export interface Envelope {
  $enc: typeof ENVELOPE_VERSION
  /** 12-byte IV, base64. New for every value. */
  iv: string
  /** 16-byte GCM tag, base64. */
  tag: string
  /** Ciphertext, base64. */
  data: string
}

/** True when a stored value is an encrypted envelope. */
export function isEnvelope(value: unknown): value is Envelope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return v.$enc === ENVELOPE_VERSION && typeof v.iv === "string" && typeof v.tag === "string" && typeof v.data === "string"
}

/** Marker property of a sensitive step result (stored only encrypted, never shown in history or events). */
export const SENSITIVE_MARKER = "$steady.sensitive"

/** A sensitive step result as recorded in the journal: the real value, wrapped. */
export interface SensitiveValue {
  [SENSITIVE_MARKER]: true
  value: unknown
}

/** What `history()` and `onEvent` show in place of a sensitive step result. */
export const SENSITIVE_PLACEHOLDER = "[sensitive]"

/** True when a recorded step result is a wrapped sensitive value. */
export function isSensitive(value: unknown): value is SensitiveValue {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)[SENSITIVE_MARKER] === true &&
    "value" in value
  )
}

/** Wrap a step result as sensitive. */
export function sensitive(value: unknown): SensitiveValue {
  return { [SENSITIVE_MARKER]: true, value }
}

/** Bytes of the plaintext JSON inside an envelope (GCM ciphertext is as long as the plaintext). */
export function envelopePlainBytes(envelope: Envelope): number {
  const padding = envelope.data.endsWith("==") ? 2 : envelope.data.endsWith("=") ? 1 : 0
  return Math.floor((envelope.data.length * 3) / 4) - padding
}
