import { storeContract } from "./contract.js"
import { memoryStore } from "./memory.js"

storeContract("memory", async () => {
  const store = memoryStore()
  return {
    store,
    reset: async () => store.reset(),
  }
})
