/**
 * Fakes for the session layer (src/session/*), shared with the runtime tests: a scriptable
 * `SessionPort`, an in-memory `HistoryPort`, and `bus`, a builder for the host bus envelopes the
 * event pump hands to `SessionStore.dispatch` (`{ type, data: { sessionID, ... } }`).
 *
 * Field names follow what `RequestCollector` reads (src/session/events.ts); when the host's event
 * shapes change, change them here once.
 */
import type { DirectToolSchema, HistoryPort, Json, SessionPort, StoredAnswer } from "../../src/session/host.js"
import type { OperatorRule } from "../../src/session/seeds.js"

type CreateInput = Parameters<SessionPort["create"]>[0]
type PromptInput = Parameters<SessionPort["prompt"]>[0]

/** A recorded `SessionPort`. Each method can be made to fail or wait via `script`. */
export class FakeSessionPort implements SessionPort {
  readonly created: Array<CreateInput & { readonly id: string }> = []
  readonly prompted: PromptInput[] = []
  readonly interrupted: string[] = []
  readonly removed: string[] = []
  /** The sessions `archive` was called for, in order (recorded even when the script makes the call fail). */
  readonly archived: string[] = []
  /** `create`, `archive`, `prompt`, `interrupt` and `remove` calls with their session id, in the order they were made. */
  readonly order: string[] = []
  /** The sessions whose stored last assistant message was read (`lastAnswer`), in order. */
  readonly answerReads: string[] = []
  /** Skills and agents the fake app directory has: `skills.set(id, content)`, `agents.set(id, { system })`. */
  readonly skills = new Map<string, string>()
  readonly agents = new Map<string, { readonly system?: string }>()
  /** The OpenCode tool ids `directTools()` reports (the location's direct tools). Empty by default. */
  readonly toolIDs: string[] = []
  /** The description and JSON schema `directToolSchemas()` reports for a tool id (empty description, `{ type: "object" }` by default). */
  readonly toolSchemas = new Map<string, { readonly description: string; readonly input: Record<string, unknown> }>()
  /** Answers per method; default: create returns `ses_<n>`, prompt and interrupt resolve. */
  readonly script: {
    create?: (input: CreateInput) => Promise<{ id: string }>
    prompt?: (input: PromptInput) => Promise<unknown>
    interrupt?: (sessionID: string) => Promise<void>
    remove?: (sessionID: string) => Promise<void>
    /** What the host has stored as the session's last assistant message. Default: none. */
    lastAnswer?: (sessionID: string) => Promise<StoredAnswer | undefined>
    /** Makes `archive` fail, as a host without `archived` does (2.0.x). */
    archive?: (sessionID: string) => Promise<void>
  } = {}

  async create(input: CreateInput): Promise<{ id: string }> {
    const { id } = this.script.create ? await this.script.create(input) : { id: `ses_${this.created.length + 1}` }
    this.created.push({ ...input, id })
    this.order.push(`create ${id}`)
    return { id }
  }

  prompt(input: PromptInput): Promise<unknown> {
    this.prompted.push(input)
    this.order.push(`prompt ${input.sessionID}`)
    return this.script.prompt ? this.script.prompt(input) : Promise.resolve(undefined)
  }

  interrupt(sessionID: string): Promise<void> {
    this.interrupted.push(sessionID)
    this.order.push(`interrupt ${sessionID}`)
    return this.script.interrupt ? this.script.interrupt(sessionID) : Promise.resolve()
  }

  async remove(sessionID: string): Promise<void> {
    this.removed.push(sessionID)
    this.order.push(`remove ${sessionID}`)
    if (this.script.remove) await this.script.remove(sessionID)
  }

  async archive(sessionID: string): Promise<void> {
    this.archived.push(sessionID)
    this.order.push(`archive ${sessionID}`)
    if (this.script.archive) await this.script.archive(sessionID)
  }

  async lastAnswer(sessionID: string): Promise<StoredAnswer | undefined> {
    this.answerReads.push(sessionID)
    return this.script.lastAnswer ? this.script.lastAnswer(sessionID) : undefined
  }

  async skill(_directory: string, id: string): Promise<string | undefined> {
    return this.skills.get(id)
  }

  async agent(_directory: string, id: string): Promise<{ readonly system?: string } | undefined> {
    return this.agents.get(id)
  }

  directTools(): Promise<ReadonlyArray<string>> {
    return Promise.resolve([...this.toolIDs])
  }

  directToolSchemas(): Promise<ReadonlyArray<DirectToolSchema>> {
    return Promise.resolve(this.toolIDs.map((id) => ({ id, description: this.toolSchemas.get(id)?.description ?? "", input: this.toolSchemas.get(id)?.input ?? { type: "object" } })))
  }

  /** The operator's rules for the agent the request sessions run as (`agentRules`). Default: every tool allowed. */
  operatorRules: OperatorRule[] | undefined = [{ action: "*", resource: "*", effect: "allow" }]

  async agentRules(_directory: string, _agent: string | undefined): Promise<ReadonlyArray<OperatorRule> | undefined> {
    return this.operatorRules
  }
}

/**
 * `ctx.storage` plus `session.remove` in memory. Keys scan in ascending order like the host's
 * key-value table. `sessions` are the session IDs the host still has; `failing` ones reject on
 * remove.
 */
export class FakeHistoryPort implements HistoryPort {
  readonly entries = new Map<string, string>()
  readonly sessions = new Set<string>()
  readonly failing = new Set<string>()
  readonly removed: string[] = []

  async put(key: string, value: string): Promise<void> {
    this.entries.set(key, value)
  }

  async drop(key: string): Promise<void> {
    this.entries.delete(key)
  }

  async scan(input: { readonly prefix: string; readonly after?: string; readonly limit: number }) {
    const keys = [...this.entries.keys()].filter((key) => key.startsWith(input.prefix) && (input.after === undefined || key > input.after)).sort()
    const page = keys.slice(0, input.limit)
    return { keys: page, ...(keys.length > input.limit ? { next: page.at(-1)! } : {}) }
  }

  async removeSession(sessionID: string): Promise<"removed" | "missing"> {
    if (this.failing.has(sessionID)) throw new Error(`remove ${sessionID} failed`)
    if (!this.sessions.delete(sessionID)) return "missing"
    this.removed.push(sessionID)
    return "removed"
  }
}

/**
 * A `HistoryPort` for a host that can answer `hasChild` (OpenCode 2.1+): `childrenOf` maps a session to its child sessions, and removing
 * a session removes them too, which is what the host's `Session.remove` does. `childrenOf` is the only record: a session with no entry
 * has no children.
 */
export class FakeChildHistoryPort extends FakeHistoryPort {
  /** Parent session id -> its child session ids. */
  readonly childrenOf = new Map<string, string[]>()
  /** Child sessions a removal took with it: what the sweep's guard exists to avoid. */
  readonly destroyed = new Set<string>()
  /** Index keys whose drop fails, like a host storage error. */
  readonly failingDrops = new Set<string>()

  /** `child` becomes a live host session under `parent`. */
  addChild(parent: string, child: string): void {
    const list = this.childrenOf.get(parent) ?? []
    list.push(child)
    this.childrenOf.set(parent, list)
    this.sessions.add(child)
  }

  hasChild = async (sessionID: string): Promise<boolean> => (this.childrenOf.get(sessionID) ?? []).length > 0

  async drop(key: string): Promise<void> {
    if (this.failingDrops.has(key)) throw new Error(`drop ${key} failed`)
    await super.drop(key)
  }

  async removeSession(sessionID: string): Promise<"removed" | "missing"> {
    const result = await super.removeSession(sessionID)
    if (result === "removed")
      for (const child of this.childrenOf.get(sessionID) ?? []) {
        this.destroyed.add(child)
        this.sessions.delete(child)
      }
    return result
  }
}

/** A host bus envelope as the event pump receives it. */
export interface BusEnvelope {
  readonly type: string
  readonly data: { readonly sessionID: string; readonly [key: string]: unknown }
}

/** Host token usage (`RawUsage` in src/session/events.ts): non-overlapping, as OpenCode reports it. */
export interface HostTokens {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cache?: { readonly read?: number; readonly write?: number }
}

/** Host `SessionError` (`RawError` in src/session/events.ts). `response.body` is the provider's raw text. */
export interface HostError {
  readonly type: string
  readonly message?: string
  readonly status?: number
  readonly response?: { readonly body?: string }
}

/** Envelope builders for one session: `bus("ses_1").textDelta("Hi")`. */
export function bus(sessionID: string) {
  const envelope = (type: string, data: Record<string, unknown> = {}): BusEnvelope => ({ type, data: { sessionID, ...data } })
  return {
    textDelta: (delta: string, ordinal = 0) => envelope("session.text.delta", { delta, ordinal }),
    textEnded: (text: string, ordinal = 0) => envelope("session.text.ended", { text, ordinal }),
    reasoningDelta: (delta: string) => envelope("session.reasoning.delta", { delta }),
    /** The end of a reasoning block; `state` is the provider state the host attaches, already unwrapped from its provider key (`{ signature }`). OpenCode 2.1 publishes the same payload under `native`. */
    reasoningEnded: (state: Json = {}, field: "state" | "native" = "state") => envelope("session.reasoning.ended", { text: "", ordinal: 0, [field]: state }),
    toolInputStarted: (id: string, name: string) => envelope("session.tool.input.started", { id, name }),
    toolCalled: (id: string, name: string, input: Json = {}) => envelope("session.tool.called", { id, name, input }),
    usage: (tokens: HostTokens) => envelope("session.usage.updated", { tokens }),
    /** The start of a step, which the runner sends for every model call after the first (#14). */
    stepStarted: () => envelope("session.step.started", { assistantMessageID: "msg_1", started: 0 }),
    stepEnded: (finish = "stop", tokens?: HostTokens) => envelope("session.step.ended", { finish, ...(tokens ? { tokens } : {}) }),
    stepFailed: (error: HostError, finish?: string) => envelope("session.step.failed", { error, ...(finish ? { finish } : {}) }),
    /** The host waits, then runs the model step again (OpenCode 2.0.27 `session.retry.scheduled`). */
    retryScheduled: (error: HostError, attempt = 1) => envelope("session.retry.scheduled", { error, attempt, at: 0, assistantMessageID: "msg_1" }),
    executionSucceeded: () => envelope("session.execution.succeeded"),
    executionFailed: (error: HostError = { type: "unknown" }) => envelope("session.execution.failed", { error }),
    executionInterrupted: () => envelope("session.execution.interrupted"),
    toolSucceeded: (id: string) => envelope("session.tool.success", { id, content: [{ type: "text", text: "result" }], executed: true }),
    toolFailed: (id: string) => envelope("session.tool.failed", { id, error: { type: "unknown" }, executed: true }),
  }
}
