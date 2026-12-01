import { defineConfig } from "tsup"

export default defineConfig({
  entry: {
    index: "src/index.ts",
    pg: "src/adapters/pg.ts",
    postgres: "src/adapters/postgres.ts",
    neon: "src/adapters/neon.ts",
    drizzle: "src/drizzle.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  splitting: false,
  treeshake: true,
  // Drivers and drizzle are the user's optional peers: never bundled.
  external: ["pg", "postgres", "@neondatabase/serverless", "drizzle-orm"],
})
