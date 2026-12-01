/**
 * Static checks over the source, the shipped SQL and the build output (spec 6a: parameterised SQL
 * everywhere; tenant filter on every statement; drivers never imported by the main entry).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"
import * as drizzleSchema from "./drizzle.js"
import { POSTGRES_STATEMENTS } from "./store/postgres.js"
import { MIGRATION_STATEMENTS, STEADY_SQL } from "./store/schema.js"

const root = join(import.meta.dirname, "..")

function files(dir: string, filter: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : files(path, filter)
    return filter(name) ? [path] : []
  })
}

const SQL_WORDS = /\b(SELECT|INSERT INTO|UPDATE|DELETE FROM|WHERE|VALUES|CREATE TABLE|CREATE INDEX)\b/

/** Template literals that contain SQL and a `${...}` substitution. */
export function interpolatedSql(code: string): string[] {
  const found: string[] = []
  for (const match of code.matchAll(/`(?:[^`\\]|\\[\s\S])*`/g)) {
    const literal = match[0]
    if (literal.includes("${") && SQL_WORDS.test(literal)) found.push(literal.slice(0, 120))
  }
  return found
}

describe("parameterised SQL only", () => {
  it("the checker catches an interpolated value", () => {
    const planted = "const q = `SELECT * FROM steady_runs WHERE id = '${id}'`"
    expect(interpolatedSql(planted)).toHaveLength(1)
    expect(interpolatedSql("const q = `SELECT 1 FROM t WHERE id = $1`")).toHaveLength(0)
  })

  it("no source file builds SQL from a template literal with ${...}", () => {
    const sources = files(join(root, "src"), (n) => n.endsWith(".ts") && !n.endsWith(".test.ts") && n !== "contract.ts")
    expect(sources.length).toBeGreaterThan(5)
    const offenders = sources.flatMap((f) => interpolatedSql(readFileSync(f, "utf8")).map((l) => `${f}: ${l}`))
    expect(offenders).toEqual([])
  })

  it("the build output has no template-literal SQL with ${...}", () => {
    const built = files(join(root, "dist"), (n) => n.endsWith(".js") || n.endsWith(".cjs"))
    if (built.length === 0) {
      // In CI the build runs first, so a missing dist/ is a failure there.
      expect(process.env.CI, "dist/ is missing: run `pnpm build` before the tests").toBeFalsy()
      console.warn("dist/ not built yet: run `pnpm build` to include the build output in this check")
      return
    }
    expect(built.some((f) => f.endsWith("index.js"))).toBe(true)
    const offenders = built.flatMap((f) => interpolatedSql(readFileSync(f, "utf8")).map((l) => `${f}: ${l}`))
    expect(offenders).toEqual([])
  })

  it("every store statement uses $n parameters and filters on the tenant", () => {
    const entries = Object.entries(POSTGRES_STATEMENTS)
    expect(entries.length).toBeGreaterThan(20)
    for (const [name, text] of entries) {
      expect(text, name).toMatch(/\$1\b/)
      expect(text, name).toMatch(/tenant/)
    }
  })
})

describe("shipped schema", () => {
  it("sql/steady.sql is the migration text verbatim and idempotent", () => {
    expect(readFileSync(join(root, "sql", "steady.sql"), "utf8")).toBe(STEADY_SQL)
    for (const statement of MIGRATION_STATEMENTS) {
      expect(statement).toMatch(/^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /)
    }
    expect(STEADY_SQL).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS steady_runs_tenant_flow_key ON steady_runs (tenant, flow, "key") WHERE "key" IS NOT NULL',
    )
  })

  it("the Drizzle schema has the same tables and columns as the SQL", () => {
    const fromSql = new Map<string, string[]>()
    for (const statement of MIGRATION_STATEMENTS) {
      const table = /^CREATE TABLE IF NOT EXISTS (\w+) \(/.exec(statement)?.[1]
      if (!table) continue
      const columns = statement
        .split("\n")
        .slice(1, -1)
        .map((line) => /^\s*"?(\w+)"?\s/.exec(line)?.[1])
        .filter((c): c is string => c !== undefined)
      fromSql.set(table, columns.sort())
    }
    const tables = Object.values(drizzleSchema) as PgTable[]
    const fromDrizzle = new Map(tables.map((t) => {
      const config = getTableConfig(t)
      return [config.name, config.columns.map((c) => c.name).sort()] as const
    }))
    expect(Object.fromEntries(fromDrizzle)).toEqual(Object.fromEntries(fromSql))
  })
})

describe("hardening script (sql/rls.sql)", () => {
  const rls = readFileSync(join(root, "sql", "rls.sql"), "utf8")
  const tables = ["steady_runs", "steady_steps", "steady_signals", "steady_schedules"]

  it("grants steady_app only SELECT, INSERT, UPDATE (and DELETE on schedules), never DDL", () => {
    const grants = [...rls.matchAll(/^GRANT ([A-Z, ]+) ON ([a-z_, ]+) TO steady_app;$/gm)].map((m) => [m[1], m[2]])
    expect(grants).toEqual([
      ["SELECT, INSERT, UPDATE", tables.join(", ")],
      ["DELETE", "steady_schedules"],
    ])
    expect(rls).toContain("CREATE ROLE steady_app NOLOGIN")
    expect(rls).not.toMatch(/GRANT (ALL|CREATE|TRUNCATE|REFERENCES|TRIGGER)/)
  })

  it("enables row-level security with a tenant policy on every table", () => {
    for (const table of tables) {
      expect(rls).toContain("ALTER TABLE " + table + " ENABLE ROW LEVEL SECURITY;")
      expect(rls).toContain("CREATE POLICY steady_tenant ON " + table + " TO steady_app")
    }
    expect(rls.match(/USING \(tenant = current_setting\('steady\.tenant', true\)\)/g)).toHaveLength(4)
    expect(rls.match(/WITH CHECK \(tenant = current_setting\('steady\.tenant', true\)\)/g)).toHaveLength(4)
  })

  it("makes steady_steps append-only", () => {
    expect(rls).toMatch(/BEFORE UPDATE OR DELETE ON steady_steps\s+FOR EACH ROW EXECUTE FUNCTION steady_steps_append_only\(\)/)
  })
})

describe("secret hygiene in the source", () => {
  it("never reads an error stack", () => {
    const sources = files(join(root, "src"), (n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))
    const offenders = sources.filter((f) => /\.stack\b/.test(readFileSync(f, "utf8")))
    expect(offenders).toEqual([])
  })
})

describe("packaging", () => {
  it("the main entry never imports a driver or drizzle", () => {
    for (const file of ["index.js", "index.cjs"]) {
      const path = join(root, "dist", file)
      if (!existsSync(path)) continue
      const code = readFileSync(path, "utf8")
      expect(code).not.toMatch(/(from|require\(|import\()\s*['"](pg|postgres|@neondatabase\/serverless|drizzle-orm[^'"]*)['"]/)
    }
    const index = readFileSync(join(root, "src", "index.ts"), "utf8")
    expect(index).not.toMatch(/adapters\/|drizzle/)
  })

  it("no em dash anywhere in the package", () => {
    const all = [
      ...files(join(root, "src"), () => true),
      ...files(join(root, "sql"), () => true),
      ...files(join(root, "scripts"), () => true),
      join(root, "package.json"),
      join(root, "SECURITY.md"),
    ]
    const offenders = all.filter((f) => readFileSync(f, "utf8").includes(String.fromCharCode(0x2014)))
    expect(offenders).toEqual([])
  })
})
