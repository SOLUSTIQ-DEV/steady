/**
 * Encryption at rest (spec 6a): AES-256-GCM over the JSON text of a value, a fresh random 96-bit IV
 * per value, and associated data that binds the ciphertext to its row and column (a value copied
 * into another run or column does not decrypt). The key is never stored.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { ENVELOPE_VERSION, isEnvelope, type Envelope } from "./envelope.js"
import { DecryptionError, SteadyError } from "./errors.js"

/** Options of `createSteady({ encryption })`. */
export interface EncryptionOptions {
  /** 32 random bytes, base64 encoded (for example `openssl rand -base64 32`). */
  key: string
  /**
   * Migration mode: also read values that are not encrypted (rows written before encryption was
   * turned on). Default `false`: with a key configured, a stored value that is not an encrypted
   * envelope throws `DecryptionError`, so a database writer cannot inject plaintext that the flow
   * would trust. Turn it on only while old plaintext rows are still in flight.
   */
  allowPlaintext?: boolean
}

/** Options of `Cipher.decrypt`. */
export interface DecryptOptions {
  /** SQL NULL is a legal stored value here (a run output before the run completed). */
  nullable?: boolean
}

/** Encrypts and decrypts JSON values. `aad` names the row and column the value belongs to. */
export interface Cipher {
  encrypt(value: unknown, aad: string): Envelope
  decrypt(value: unknown, aad: string, options?: DecryptOptions): unknown
}

const ALGORITHM = "aes-256-gcm"
/** GCM IV and tag sizes Steady writes; anything else is refused when reading. */
const IV_BYTES = 12
const TAG_BYTES = 16

/** Parse and check an encryption key. */
function parseKey(key: unknown): Buffer {
  if (typeof key !== "string") throw new SteadyError("encryption.key must be a base64 string of 32 bytes")
  const bytes = Buffer.from(key, "base64")
  if (bytes.length !== 32 || bytes.toString("base64").replace(/=+$/, "") !== key.trim().replace(/=+$/, "")) {
    throw new SteadyError("encryption.key must be exactly 32 bytes, base64 encoded (openssl rand -base64 32)")
  }
  return bytes
}

/** Create the cipher for `createSteady({ encryption })`. */
export function createCipher(options: EncryptionOptions): Cipher {
  const key = parseKey(options?.key)
  const allowPlaintext = options?.allowPlaintext === true
  return {
    encrypt(value, aad) {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv(ALGORITHM, key, iv)
      cipher.setAAD(Buffer.from(aad, "utf8"))
      const plain = Buffer.from(JSON.stringify(value === undefined ? null : value), "utf8")
      const data = Buffer.concat([cipher.update(plain), cipher.final()])
      return {
        $enc: ENVELOPE_VERSION,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      }
    },
    decrypt(value, aad, decryptOptions = {}) {
      if (!isEnvelope(value)) {
        // A plain value is accepted only in migration mode, or where SQL NULL is legal.
        if (allowPlaintext || (value === null && decryptOptions.nullable === true)) return value
        throw new DecryptionError(
          "Stored data is not encrypted, but this Steady instance requires encryption (set encryption.allowPlaintext: true only while migrating rows written before encryption was turned on)",
        )
      }
      try {
        const iv = Buffer.from(value.iv, "base64")
        const tag = Buffer.from(value.tag, "base64")
        if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("bad IV or tag length")
        const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
        decipher.setAAD(Buffer.from(aad, "utf8"))
        decipher.setAuthTag(tag)
        const plain = Buffer.concat([decipher.update(Buffer.from(value.data, "base64")), decipher.final()])
        return JSON.parse(plain.toString("utf8"))
      } catch {
        throw new DecryptionError(
          "Stored data could not be decrypted: the encryption key is not the one it was written with, or the data was altered",
        )
      }
    },
  }
}

/** Used when no key is configured: plain values pass, encrypted ones fail clearly. */
export const NO_CIPHER: Cipher = {
  encrypt() {
    throw new SteadyError("No encryption key is configured")
  },
  decrypt(value) {
    if (isEnvelope(value)) {
      throw new DecryptionError("Stored data is encrypted, but this Steady instance has no encryption key configured")
    }
    return value
  },
}
