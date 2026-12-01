import { FlowDefinitionError } from "./errors.js"
import type { AnyFlow, Flow, FlowFn, RetryPolicy } from "./types.js"
import { assertFlowName } from "./validate.js"

/** Options of `defineFlow`. */
export interface DefineFlowOptions {
  /** Default retry policy for every step of the flow; a step's own `retry` overrides it. */
  retry?: Partial<RetryPolicy>
}

/**
 * Build a flow object. Most code calls `steady.defineFlow`, which also registers it; only a
 * registered flow can be started, scheduled or signalled by name.
 */
export function createFlow<I, O>(name: string, fn: FlowFn<I, O>, options: DefineFlowOptions = {}): Flow<I, O> {
  assertFlowName(name)
  if (typeof fn !== "function") throw new FlowDefinitionError(`Flow "${name}" needs a function`)
  return Object.freeze({ name, fn, retry: options.retry })
}

/** The flows one Steady instance can execute, by name. */
export class FlowRegistry {
  private readonly flows = new Map<string, AnyFlow>()

  register(flow: AnyFlow): void {
    const existing = this.flows.get(flow.name)
    if (existing && existing !== flow) {
      throw new FlowDefinitionError(`Flow "${flow.name}" is already defined`)
    }
    this.flows.set(flow.name, flow)
  }

  get(name: string): AnyFlow | undefined {
    return this.flows.get(name)
  }

  has(name: string): boolean {
    return this.flows.has(name)
  }

  names(): string[] {
    return [...this.flows.keys()]
  }
}
