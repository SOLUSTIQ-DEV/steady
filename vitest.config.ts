import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const src = (path: string) => fileURLToPath(new URL(`./src/${path}`, import.meta.url))

export default defineConfig({
  resolve: {
    // The examples import the package by name; tests run them against the source.
    alias: [
      { find: /^@solustiq\/steady$/, replacement: src("index.ts") },
      { find: /^@solustiq\/steady\/(pg|postgres|neon)$/, replacement: src("adapters/$1.ts") },
    ],
  },
  test: {
    include: ["src/**/*.test.ts", "examples/**/*.test.ts"],
    environment: "node",
  },
})
