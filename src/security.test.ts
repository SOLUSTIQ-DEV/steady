/**
 * Security controls of spec 6a that do not depend on the store (the store-level ones run in the
 * contract suite against memory and Postgres).
 */
import { randomBytes } from "node:crypto"
import { describe, expect, it } from "vitest"
import { createCipher } from "./core/crypto.js"
import { isEnvelope } from "./core/envelope.js"
import { DecryptionError, LimitExceededError, ValidationError } from "./core/errors.js"
import type { SteadyEvent } from "./core/events.js"
import { LIMITS } from "./core/limits.js"
import { REDACTED, createRedactor, normalizeName } from "./core/redact.js"
import { NAME_PATTERN, assertFlowName, assertKey, assertSignalName, assertStepName } from "./core/validate.js"
import { createSteady } from "./steady.js"
import { memoryStore } from "./store/memory.js"
import { fakeClock } from "./test-utils.js"

const fast = () => {
  const clock = fakeClock()
  const store = memoryStore({ yieldEachCall: false })
  return { clock, store, steady: createSteady({ db: store, tenant: "acme", clock: clock.now }) }
}

describe("validation", () => {
  it("flow and signal names follow ^[a-z0-9][a-z0-9._-]{0,63}$", () => {
    for (const ok of ["a", "intro-meeting", "v1.report_daily", "0", "a".repeat(64)]) {
      expect(() => assertFlowName(ok)).not.toThrow()
      expect(() => assertSignalName(ok)).not.toThrow()
    }
    for (const bad of ["", "A", "-a", ".a", "_a", "a b", "a/b", "a'b", "a;drop", "$once", "a".repeat(65), "ü", null, 1]) {
      expect(() => assertFlowName(bad), String(bad)).toThrow(ValidationError)
      expect(() => assertSignalName(bad), String(bad)).toThrow(ValidationError)
    }
    expect(NAME_PATTERN.source).toBe("^[a-z0-9][a-z0-9._-]{0,63}$")
  })

  it("keys are non-empty and at most 200 characters; step names may not use the reserved $ prefix", () => {
    expect(() => assertKey("key", "k".repeat(200))).not.toThrow()
    expect(() => assertKey("key", "k".repeat(201))).toThrow(ValidationError)
    expect(() => assertKey("key", "")).toThrow(ValidationError)
    expect(() => assertStepName("Send Email (retry)")).not.toThrow()
    expect(() => assertStepName("$sleep")).toThrow(ValidationError)
    expect(() => assertStepName("   ")).toThrow(ValidationError)
  })

  it("a bad signal name inside a flow fails the run instead of being stored", async () => {
    const { steady } = fast()
    const flow = steady.defineFlow("bad-wait", async (f) => f.waitForSignal("Not Valid"))
    const run = await steady.start(flow, undefined)
    await steady.tick()
    expect(await steady.get(run.id)).toMatchObject({ status: "failed", error: expect.stringContaining("ValidationError") })
  })
})

describe("per-run caps fail closed", () => {
  it(`operation ${LIMITS.maxSteps + 1} fails the run with LimitExceededError`, async () => {
    const { steady } = fast()
    const flow = steady.defineFlow("endless", async (f) => {
      for (let i = 0; ; i++) await f.step("s", () => i)
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    const failed = (await steady.history(run.id))!
    expect(failed.run).toMatchObject({ status: "failed", cursor: LIMITS.maxSteps })
    expect(failed.run.error).toContain("LimitExceededError")
    expect(failed.steps).toHaveLength(LIMITS.maxSteps)
  }, 30_000)

  it(`log line ${LIMITS.maxLogLines + 1} fails the run`, async () => {
    const { steady } = fast()
    const flow = steady.defineFlow("chatty", async (f) => {
      // The cap fails the run in the engine: a flow that swallows errors cannot log past it.
      for (;;) {
        try {
          await f.log("line")
        } catch {
          // ignored on purpose
        }
      }
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    const failed = (await steady.history(run.id))!
    expect(failed.run.status).toBe("failed")
    expect(failed.run.error).toContain("Log lines per run")
    expect(failed.steps.filter((s) => s.status === "log")).toHaveLength(LIMITS.maxLogLines)
  }, 30_000)

  it("the store refuses the buffered signal over the cap even when called directly", async () => {
    const { steady, store, clock } = fast()
    steady.defineFlow("quiet", async (f) => f.waitForSignal("go"))
    const run = await steady.start("quiet", undefined, { delay: "1d" })
    for (let i = 0; i < LIMITS.maxBufferedSignals; i++) {
      await store.addSignal({ id: `s${i}`, tenant: "acme", runId: run.id, name: "noise", payload: i, now: clock.now() })
    }
    await expect(
      store.addSignal({ id: "over", tenant: "acme", runId: run.id, name: "go", payload: true, now: clock.now() }),
    ).rejects.toBeInstanceOf(LimitExceededError)
  })
})

describe("redaction", () => {
  const r = createRedactor(undefined)

  it("replaces secret-named properties at any depth and keeps everything else", () => {
    const input = {
      user: "ada",
      password: "p",
      nested: { apiKey: "k", list: [{ refresh_token: "t", keep: 1 }, "plain", 2] },
      Authorization: "Bearer x",
      clientSecret: { deep: "object" },
    }
    expect(r.value(input)).toEqual({
      user: "ada",
      password: REDACTED,
      nested: { apiKey: REDACTED, list: [{ refresh_token: REDACTED, keep: 1 }, "plain", 2] },
      Authorization: REDACTED,
      clientSecret: REDACTED,
    })
    expect(input.password).toBe("p") // the original is not changed
    expect(r.value("password")).toBe("password") // only property names are matched
    expect(r.value(null)).toBeNull()
  })

  it("never lets a __proto__ key touch the prototype", () => {
    const parsed = JSON.parse('{"__proto__": {"polluted": true}, "token": "x"}') as Record<string, unknown>
    const out = r.value(parsed) as Record<string, unknown>
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.keys(out).sort()).toEqual(["__proto__", "token"])
    expect(out.token).toBe(REDACTED)
  })

  it("handles deep nesting without recursion", () => {
    let deep: unknown = { secret: "s" }
    for (let i = 0; i < 50_000; i++) deep = [deep]
    let out = r.value(deep)
    for (let i = 0; i < 50_000; i++) out = (out as unknown[])[0]
    expect(out).toEqual({ secret: REDACTED })
  })

  it("masks key=value pairs and credentials in texts", () => {
    expect(r.text("login failed for password=hunter2, retry")).toBe("login failed for password=[redacted], retry")
    expect(r.text('body {"api_key":"abc","user":"ada"}')).toBe('body {"api_key":"[redacted]","user":"ada"}')
    expect(r.text("token: 'x y'")).toBe("token: '[redacted]'")
    // A harmless pair before a secret one does not hide it.
    expect(r.text("Error: token=t1 rejected")).toBe("Error: token=[redacted] rejected")
    expect(r.text("a: b: secret=c")).toBe("a: b: secret=[redacted]")
    expect(r.text("sent Bearer eyJhbGciOi.x.y")).toBe("sent Bearer [redacted]")
    expect(r.text("user=ada count=3")).toBe("user=ada count=3")
  })

  it("matches secret words, not substrings: travel data that merely contains them is kept", () => {
    const redacted = {
      password: 1, passwd: 1, userPassword: 1, secret: 1, client_secret: 1, clientSecrets: 1, token: 1, accessToken: 1,
      refresh_token: 1, apiKey: 1, api_key: 1, "X-Api-Key": 1, APIKey: 1, apikey: 1, privateKey: 1, private_key: 1,
      Authorization: 1, cookie: 1, "set-cookie": 1, sessionCookies: 1,
    }
    const kept = {
      passengers: 2, passport: 2, passCount: 2, compass: 2, keyword: 2, dateKey: 2, idempotencyKey: 2, turkeyHotels: 2,
      monkey: 2, keys: 2, tokenizer: 2, secretary: 2, authorName: 2,
    }
    const out = r.value({ ...redacted, ...kept }) as Record<string, unknown>
    for (const name of Object.keys(redacted)) expect(out[name], name).toBe(REDACTED)
    for (const name of Object.keys(kept)) expect(out[name], name).toBe(2)
    expect(normalizeName("X-API-Key")).toBe("x_api_key")
    expect(normalizeName("turkeyHotels")).toBe("turkey_hotels")
    expect(r.text("lookup failed for keyword=istanbul passengers=2 apiKey=abc")).toBe("lookup failed for keyword=istanbul passengers=2 apiKey=[redacted]")
  })

  it("matches a secret word as the whole name, its final word, or its first word (token excepted), with an allow-list for usage counts", () => {
    const redacted = [
      "password", "passwd", "secret", "token", "apiKey", "api_key", "X-Api-Key", "x_api_key", "apikey", "APIKEY", "APIToken",
      "privateKey", "private_key", "authorization", "Authorization", "cookie", "set-cookie", "credential", "credentials",
      "dbCredentials", "clientSecret", "clientSecrets", "accessToken", "refresh_token", "sessionToken", "csrfToken",
      "userPassword", "config.password", "sessionCookies",
      // starts with a secret word other than token: the attribute of a secret
      "passwordHash", "secretName", "apiKeyId", "credentialBlob", "private_key_pem",
    ]
    const kept = [
      // allow-list: model usage counts and flags that only name a secret
      "tokens", "token_count", "tokenCount", "inputTokens", "outputTokens", "maxTokens", "max_tokens", "cookieConsent",
      "passwordResetRequired", "usage_input_tokens",
      // token and cookie count only as the final word
      "tokenExpiresAt", "tokenUsage", "cookiePolicy",
      // not a secret word
      "passengers", "passport", "passCount", "compass", "keyword", "dateKey", "turkeyHotels", "idempotencyKey", "monkey",
      "secretary", "auth", "pwd", "bearer", "tokenizer",
    ]
    const out = r.value(Object.fromEntries([...redacted, ...kept].map((n) => [n, 7]))) as Record<string, unknown>
    for (const name of redacted) expect(out[name], name).toBe(REDACTED)
    for (const name of kept) expect(out[name], name).toBe(7)
    // Usage numbers stay numbers in texts too.
    expect(r.text("usage inputTokens=120 max_tokens=4096 token=abc")).toBe("usage inputTokens=120 max_tokens=4096 token=[redacted]")
  })

  it("takes custom patterns and replacement, or can be turned off", () => {
    const custom = createRedactor({ patterns: [/^iban$/gi], replacement: "***" })
    expect(custom.value({ iban: "TR00", password: "kept" })).toEqual({ iban: "***", password: "kept" })
    expect(custom.value({ IBAN: "TR00" })).toEqual({ IBAN: "***" }) // the g flag does not make it stateful
    const off = createRedactor(false)
    expect(off.value({ password: "p" })).toEqual({ password: "p" })
  })

  it("the flow sees the redacted step result on the first run and on replay alike", async () => {
    const { steady, clock } = fast()
    const seen: unknown[] = []
    const flow = steady.defineFlow("consistent", async (f) => {
      const creds = await f.step("creds", () => ({ user: "ada", token: "live-token" }))
      seen.push(creds)
      await f.sleep("1m")
      return creds
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    clock.advance("1m")
    await steady.tick()
    expect(seen).toEqual([
      { user: "ada", token: REDACTED },
      { user: "ada", token: REDACTED },
    ])
    expect((await steady.get(run.id))?.output).toEqual({ user: "ada", token: REDACTED })
  })

  it("onEvent payloads are redacted", async () => {
    const events: SteadyEvent[] = []
    const clock = fakeClock()
    const steady = createSteady({ db: memoryStore(), tenant: "acme", clock: clock.now, onEvent: (e) => void events.push(e) })
    const flow = steady.defineFlow("evented", async (f, input: { password: string }) => {
      await f.step("ok", () => ({ secret: "s1", visible: input.password }))
      await f.step("bad", () => {
        throw new Error("token=t1 rejected")
      }, { retry: { maxAttempts: 1 } })
    })
    await steady.start(flow, { password: "p1" })
    await steady.tick()
    const text = JSON.stringify(events)
    for (const secret of ["s1", "p1", "t1"]) expect(text).not.toMatch(new RegExp(`\\b${secret}\\b`))
    expect(events.find((e) => e.type === "run.started")).toMatchObject({ input: { password: REDACTED } })
    expect(events.find((e) => e.type === "step.failed")).toMatchObject({ error: "Error: token=[redacted] rejected" })
  })
})

describe("encryption", () => {
  const key = randomBytes(32).toString("base64")

  it("round-trips any JSON value with a fresh IV and binds it to its row", () => {
    const cipher = createCipher({ key })
    const value = { a: [1, "two", null, { b: true }], s: "ü ✓" }
    const one = cipher.encrypt(value, "row-1")
    const two = cipher.encrypt(value, "row-1")
    expect(isEnvelope(one)).toBe(true)
    expect(one.iv).not.toBe(two.iv)
    expect(one.data).not.toBe(two.data)
    expect(cipher.decrypt(one, "row-1")).toEqual(value)
    expect(() => cipher.decrypt(one, "row-2")).toThrow(DecryptionError)
    expect(() => cipher.decrypt({ ...one, data: Buffer.from("tampered!").toString("base64") }, "row-1")).toThrow(DecryptionError)
    expect(() => createCipher({ key: randomBytes(32).toString("base64") }).decrypt(one, "row-1")).toThrow(DecryptionError)
    // With a key, a value that is not an envelope is refused (a database writer cannot inject
    // plaintext), except SQL NULL where it is legal, and in the explicit migration mode.
    expect(() => cipher.decrypt({ plain: true }, "row-1")).toThrow(DecryptionError)
    expect(() => cipher.decrypt(null, "row-1")).toThrow(DecryptionError)
    expect(cipher.decrypt(null, "row-1", { nullable: true })).toBeNull()
    const migrating = createCipher({ key, allowPlaintext: true })
    expect(migrating.decrypt({ plain: true }, "row-1")).toEqual({ plain: true })
    expect(migrating.decrypt(one, "row-1")).toEqual(value)
  })

  it("refuses short GCM tags and IVs that are not 12 bytes", () => {
    const cipher = createCipher({ key })
    const sealed = cipher.encrypt({ amount: 10 }, "row-1")
    const tag = Buffer.from(sealed.tag, "base64")
    for (const bytes of [4, 8, 12]) {
      expect(() => cipher.decrypt({ ...sealed, tag: tag.subarray(0, bytes).toString("base64") }, "row-1"), `tag ${bytes}`).toThrow(DecryptionError)
    }
    const flipped = Buffer.from(tag)
    flipped[0] = flipped[0]! ^ 1
    expect(() => cipher.decrypt({ ...sealed, tag: flipped.toString("base64") }, "row-1")).toThrow(DecryptionError)
    for (const bytes of [8, 16]) {
      expect(() => cipher.decrypt({ ...sealed, iv: randomBytes(bytes).toString("base64") }, "row-1"), `iv ${bytes}`).toThrow(DecryptionError)
    }
  })

  it("a plaintext step result injected into the database fails the run instead of steering it", async () => {
    const { store, clock } = fast()
    const steady = createSteady({ db: store, tenant: "acme", clock: clock.now, encryption: { key }, onDecryptionError: "fail" })
    let decided: unknown = "unset"
    const flow = steady.defineFlow("approve", async (f) => {
      const verdict = await f.step("check", () => ({ approved: false }))
      await f.sleep("1h")
      decided = verdict
      return verdict
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    // A database writer replaces the recorded (encrypted) result with plaintext of its choice.
    const rows = await store.listSteps("acme", run.id)
    const check = rows.find((r) => r.name === "check")!
    expect(isEnvelope(check.result)).toBe(true)
    const original = store.listSteps.bind(store)
    store.listSteps = async (tenant, runId) => (await original(tenant, runId)).map((r) => (r.name === "check" ? { ...r, result: { approved: true } } : r))
    clock.advance("1h")
    const tick = await steady.tick()
    expect(decided).toBe("unset")
    expect(tick.failed).toBe(1)
    expect(await steady.get(run.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/^DecryptionError: Stored data is not encrypted/) })
  })

  it("onDecryptionError must be fail or retry", () => {
    const { store } = fast()
    expect(() => createSteady({ db: store, onDecryptionError: "ignore" as never })).toThrow(/onDecryptionError/)
  })

  it("rejects keys that are not 32 bytes of base64", () => {
    for (const bad of ["", "short", randomBytes(16).toString("base64"), randomBytes(33).toString("base64"), "!".repeat(44)]) {
      expect(() => createCipher({ key: bad }), bad).toThrow(/32 bytes/)
    }
  })

  it("size limits count the plaintext, so encryption does not shrink what fits", async () => {
    const { store, clock } = fast()
    const steady = createSteady({ db: store, tenant: "acme", clock: clock.now, encryption: { key } })
    steady.defineFlow("sized", async () => null)
    const fits = "x".repeat(LIMITS.inputBytes - 2)
    const run = await steady.start("sized", fits)
    expect(isEnvelope((await store.getRun("acme", run.id))!.input)).toBe(true)
    expect((await steady.get(run.id))!.input).toBe(fits)
  })
})
