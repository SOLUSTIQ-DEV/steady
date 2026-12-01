/**
 * Secret hygiene (spec 6a). Before anything is stored or emitted, values whose property name looks
 * like a secret are replaced, at any depth: run and schedule inputs, step results, flow outputs and
 * signal payloads. Texts (error messages, log lines) get `name=value` and `name: value` pairs and
 * `Bearer` / `Basic` credentials masked.
 *
 * Redaction happens before storage, so the flow itself receives the redacted value too (first run
 * and replay must see the same thing). Do not pass secrets through Steady; pass a reference.
 *
 * Names are matched as words: every pattern is tested against the name as written and against
 * its normalized form, where camelCase humps and separators become `_` and letters are lowercase
 * (`apiKey` and `X-Api-Key` become `api_key` and `x_api_key`). The default pattern matches a name
 * whose normalized form is a secret word or ends with one as its final word(s), so `clientSecret`
 * and `X-Api-Key` are redacted while `passengers`, `keyword`, `dateKey`, `turkeyHotels` and
 * `tokenExpiresAt` are left alone. A name that starts with a secret word other than token
 * (`passwordHash`, `secretName`, `apiKeyId`) is redacted too. Model usage counts (`tokens`,
 * `inputTokens`, `max_tokens`, `tokenCount`) and `cookieConsent` / `passwordResetRequired` are
 * allow-listed.
 */
import type { Scrubber } from "./engine.js"

/** Options of `createSteady({ redact })`. */
export interface RedactOptions {
  /**
   * Property names matching any of these are redacted. Each pattern is tested against the name as
   * written and against its normalized form (see `normalizeName`). Replaces the default list
   * (`DEFAULT_REDACT_PATTERNS`), so spread it in if you want to extend it.
   */
  patterns?: RegExp[]
  /** Replacement value. Default `"[redacted]"`. */
  replacement?: string
}

/**
 * Final words of a normalized name that are never redacted by the default pattern, although they
 * end with a secret word: model usage counts and flags that only name a secret.
 */
export const DEFAULT_REDACT_ALLOW = Object.freeze([
  "tokens",
  "token_count",
  "input_tokens",
  "output_tokens",
  "max_tokens",
  "cookie_consent",
  "password_reset_required",
])

/**
 * Default property-name pattern: the normalized name is, or ends with (as its final word or
 * words), one of password, passwd, secret, token, api key, private key, authorization, cookie,
 * credential, singular or plural, unless it ends with an entry of `DEFAULT_REDACT_ALLOW`.
 */
export const DEFAULT_REDACT_PATTERNS: readonly RegExp[] = Object.freeze([
  new RegExp(
    "^(?!(?:.*_)?(?:" +
      DEFAULT_REDACT_ALLOW.join("|") +
      ")$)(?:.*_)?(?:password|passwd|secret|token|api_?key|private_?key|authorization|cookie|credential)s?$",
    "i",
  ),
  // A name that STARTS with a secret word is a secret's attribute (`passwordHash`, `secretName`,
  // `apiKeyId`, `credentialBlob`). `token` is left out of this rule on purpose: `tokenCount`,
  // `tokenExpiresAt` and `token_usage` are ordinary bookkeeping.
  new RegExp(
    "^(?!(?:" + DEFAULT_REDACT_ALLOW.join("|") + ")$)(?:password|passwd|secret|api_?key|private_?key|credential|authorization)s?_",
    "i",
  ),
])

/**
 * A property name as lowercase words joined by `_`: camelCase humps and every run of characters
 * other than letters and digits are word breaks (`clientSecret` -> `client_secret`,
 * `X-API-Key` -> `x_api_key`, `APIToken` -> `api_token`).
 */
export function normalizeName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase()
}

/** Default replacement. */
export const REDACTED = "[redacted]"

/** The `name=` / `name:` / `"name":` part of a pair in free text. */
const NAME_SEPARATOR = /([A-Za-z0-9_.-]+)["']?\s*[:=]\s*/g
/** The value of a pair: a quoted string or a run of characters up to a delimiter. */
const VALUE = /"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;&)}\]]+/y
/** HTTP credentials in free text. */
const CREDENTIAL = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** Set a property without ever touching the prototype (a JSON key may be `__proto__`). */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/** Build a redactor. `false` disables redaction. */
export function createRedactor(options: RedactOptions | false | undefined): Scrubber {
  if (options === false) return { value: (v) => v, text: (t) => t }
  const patterns = (options?.patterns ?? DEFAULT_REDACT_PATTERNS).map((p) => {
    if (!(p instanceof RegExp)) throw new TypeError("redact.patterns must be regular expressions")
    // Stateless copies: a global or sticky flag would make `test` depend on earlier calls.
    return new RegExp(p.source, p.flags.replace(/[gy]/g, ""))
  })
  const replacement = options?.replacement ?? REDACTED
  const isSecret = (name: string): boolean => {
    const normalized = normalizeName(name)
    return patterns.some((p) => p.test(name) || p.test(normalized))
  }

  /** Deep copy of a JSON value with secret-named properties replaced. Iterative: deep nesting cannot overflow the stack. */
  const value = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") return input
    const work: Array<[Json[] | Record<string, Json>, Json[] | Record<string, unknown>]> = []
    const copy = (v: unknown): unknown => {
      if (v === null || typeof v !== "object") return v
      const target: Json[] | Record<string, unknown> = Array.isArray(v) ? [] : {}
      work.push([v as Json[] | Record<string, Json>, target])
      return target
    }
    const root = copy(input)
    while (work.length > 0) {
      const [source, target] = work.pop()!
      if (Array.isArray(source)) {
        const list = target as unknown[]
        for (let i = 0; i < source.length; i++) list[i] = copy(source[i])
      } else {
        const record = target as Record<string, unknown>
        for (const key of Object.keys(source)) {
          setOwn(record, key, isSecret(key) ? replacement : copy(source[key]))
        }
      }
    }
    return root
  }

  /** Mask the value after every secret-named `name=` / `name:`; other pairs are left intact and not consumed. */
  const maskPairs = (input: string): string => {
    let out = ""
    let copied = 0
    NAME_SEPARATOR.lastIndex = 0
    for (let match = NAME_SEPARATOR.exec(input); match; match = NAME_SEPARATOR.exec(input)) {
      if (!isSecret(match[1]!)) {
        // Continue right after the name, so `Error: token=x` still finds `token=`.
        NAME_SEPARATOR.lastIndex = match.index + match[1]!.length
        continue
      }
      const valueAt = match.index + match[0].length
      VALUE.lastIndex = valueAt
      const value = VALUE.exec(input)
      if (!value) continue
      const quote = value[0][0] === '"' || value[0][0] === "'" ? value[0][0] : ""
      out += input.slice(copied, valueAt) + quote + replacement + quote
      copied = valueAt + value[0].length
      NAME_SEPARATOR.lastIndex = copied
    }
    return out + input.slice(copied)
  }

  const text = (input: string): string =>
    maskPairs(input.replace(CREDENTIAL, (_match, scheme: string) => scheme + " " + replacement))

  return { value, text }
}
