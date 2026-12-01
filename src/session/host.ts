/**
 * The host adapter: the one place that touches OpenCode's Effect plugin API on behalf of the
 * session code. It turns `ctx.session` into the Promise-shaped `SessionPort`, `ctx.model.list`
 * into a neutral catalog, and defines the narrow shapes the session code reads from the host (the
 * `context` hook event, the flat bus-event record).
 *
 * Pinned to the OpenCode version in docs/architecture.md. Beyond `Effect.runPromise` this module
 * only imports host types; no module under `session/` imports `@opencode/ai` or core internals at
 * runtime.
 */

import type { Plugin } from "@opencode/plugin/effect"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Effect, Schema } from "effect"
import type { CatalogCost, CatalogModel } from "../contract.js"
import type { KeepAliveHost } from "../keepalive.js"
import { logWarn } from "../log.js"
import type { OperatorRule } from "./seeds.js"

export type HostContext = Plugin.Context

/**
 * A child session's parent (the anchor, `promptCache`) no longer exists: it was deleted in OpenCode, so the host failed with
 * `Session.NotFoundError` (packages/core/src/session.ts, the `parentID` check). The caller recreates the anchor once.
 */
export class MissingParentError extends Error {
  constructor() {
    super("The anchor session of this request no longer exists")
    this.name = "MissingParentError"
  }
}

/** JSON value, the shape of session metadata (the host's `Json`). */
export type Json = string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json }

/** Promise-shaped view of the host calls the session caller needs (the entry wires them to `ctx.session`). */
export interface SessionPort {
  create(input: {
    readonly directory: string
    readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string }
    /** The OpenCode agent the session runs as (option `agents`); absent: the host's default agent. */
    readonly agent?: string
    readonly title: string
    readonly metadata: { readonly [key: string]: Json }
    readonly permissions: ReadonlyArray<{ action: string; resource: string; effect: "allow" | "deny" }>
    /** The anchor session this one is a child of (`promptCache` affinity `anchor`). A child takes its parent's location, so `directory` is not sent. */
    readonly parentID?: string
  }): Promise<{ id: string }>
  prompt(input: { readonly sessionID: string; readonly text: string; readonly files: ReadonlyArray<{ uri: string; name: string }> }): Promise<unknown>
  interrupt(sessionID: string): Promise<void>
  /** Deletes a host session. Used only for a session that was created after its request was aborted (#155). */
  remove(sessionID: string): Promise<void>
  /**
   * Archives a session (`ctx.session.update({ archived: true })`), which keeps it out of OpenCode's session lists and app home
   * screen. Only input a person types through the HTTP API unarchives a session; an in-process prompt does not, so a session
   * archived before its prompt stays archived (#751).
   */
  archive(sessionID: string): Promise<void>
  /** The content of skill `id` in the Location at `directory`, or undefined when there is none. Briefly cached per directory. */
  skill(directory: string, id: string): Promise<string | undefined>
  /** The agent `id` in the Location at `directory` (its `system` prompt may be absent), or undefined when there is none. */
  agent(directory: string, id: string): Promise<{ readonly system?: string } | undefined>
  /**
   * The ids of the OpenCode tools this location offers directly to a model (`codemode: false`), the only
   * ones a request session can call by name. CodeMode-wrapped tools are reached through `execute`, which a
   * request session denies, so they are not listed. A tool whose permission name differs from its id is
   * not listed either: the session's permission rules are written by id.
   */
  directTools(): Promise<ReadonlyArray<string>>
  /**
   * The direct tools of `directTools` with their descriptions and model-facing JSON schemas: what a request session offers
   * for a server tool. `count_tokens` counts them (#201).
   */
  directToolSchemas(): Promise<ReadonlyArray<DirectToolSchema>>
  /**
   * The permission rules of the agent a request session runs as: `agent`, or the host's selected default when absent
   * (the first selectable agent of the list). Undefined when there is no such agent. Read per request for an app with
   * `opencodeTools` (#194), never at setup.
   */
  agentRules(directory: string, agent: string | undefined): Promise<ReadonlyArray<OperatorRule> | undefined>
  /**
   * The last assistant message the host stored for the session (`ctx.session.context`), or undefined when there is none. Read only when a
   * request has heard no event for a while (#515): the stored message is what the host's own events were built from.
   */
  lastAnswer(sessionID: string): Promise<StoredAnswer | undefined>
}

/** The last assistant message of a session, as the host stored it. Parts keep their order. */
export interface StoredAnswer {
  /** The host set `time.completed`: the step is over, whatever the way it ended. */
  readonly completed: boolean
  /** The step's finish reason (`stop`, `tool-calls`, `length`, ...), absent while it runs or when it failed. */
  readonly finish?: string
  /** The step's failure (the host's `SessionError`), when it failed. */
  readonly error?: Readonly<Record<string, unknown>>
  /** The host's token record of the step (`RawUsage` in `events.ts`). */
  readonly tokens?: Readonly<Record<string, unknown>>
  readonly parts: ReadonlyArray<{ readonly type: "text"; readonly text: string } | { readonly type: "tool"; readonly id: string; readonly name: string; readonly input: Json }>
}

/** A direct tool as a request session offers it: its id (the name the model calls it by), description and JSON schema. */
export interface DirectToolSchema {
  readonly id: string
  readonly description: string
  readonly input: Readonly<Record<string, unknown>>
}

type HostSession = HostContext["session"]

/**
 * The host's branded session ID. It is a string with a type-level brand and no runtime form, so
 * the one cast below is the only unchecked step: the ID always comes from the host's own
 * `session.create` result (or an event of that session).
 */
type HostSessionID = Parameters<HostSession["interrupt"]>[0]["sessionID"]
const hostSessionID = (id: string): HostSessionID => id as HostSessionID

/** The slice of OpenCode 2.1+'s `ctx.session.list` the sweep uses; absent from the 2.0.x types, so it is declared here. */
type SessionListChildren = (input: { readonly parentID: HostSessionID; readonly limit: number }) => Effect.Effect<{ readonly data: ReadonlyArray<unknown> }, unknown>

/**
 * The slice of `ctx.session.update` the archive uses. `archived` arrived in OpenCode 2.1; a 2.0.x host's update input has only
 * `sessionID`, `title`, `metadata` and `permissions`, so the call is typed here the way `SessionListChildren` is. On such a host
 * the call rejects, which every caller handles as a warning, never a failed request (I31, #751).
 */
type SessionArchive = (input: { readonly sessionID: HostSessionID; readonly archived: boolean }) => Effect.Effect<unknown, unknown>

/** Archives `sessionID` through one cast that compiles against every host in the peer range (2.0.26 included). */
const archiveSession = (session: HostSession, sessionID: string): Promise<void> =>
  Effect.runPromise((session as unknown as { readonly update: SessionArchive }).update({ sessionID: hostSessionID(sessionID), archived: true })).then(() => undefined)

type HostCreate = NonNullable<Parameters<HostSession["create"]>[0]>
type HostModelRef = NonNullable<HostCreate["model"]>
type HostDirectory = NonNullable<HostCreate["location"]>["directory"]
type HostAgent = NonNullable<HostCreate["agent"]>

/** How long a directory's skill list is reused: a skill edit is seen within this window (per plugin generation). */
const SKILL_CACHE_MS = 30_000

/**
 * Branded model ref and directory. Same kind of cast as the session ID: the values are the
 * resolved catalog ref (a model the host listed) and the app directory `ensureAppDir` returned
 * (absolute, inside the data root); the host validates both again at runtime.
 */
const hostModel = (model: { readonly providerID: string; readonly id: string; readonly variant?: string }): HostModelRef => ({
  providerID: model.providerID as HostModelRef["providerID"],
  id: model.id as HostModelRef["id"],
  ...(model.variant ? { variant: model.variant as NonNullable<HostModelRef["variant"]> } : {}),
})
const hostDirectory = (directory: string): HostDirectory => directory as HostDirectory

/**
 * `ctx.session` as a Promise port. Inputs are built as object literals that must `satisfy` the
 * host's own parameter types, so a host upgrade that changes them fails `bunx tsc --noEmit`;
 * the only casts are the branded IDs (session, model, directory), one helper each. The host's effects need no services (it provides them).
 */
export function createSessionPort(ctx: HostContext): SessionPort {
  const run = <A>(effect: Effect.Effect<A, unknown>): Promise<A> => Effect.runPromise(effect)
  const skillsByDirectory = new Map<string, { readonly at: number; readonly skills: ReadonlyMap<string, string> }>()
  return {
    create: (input) =>
      (input.parentID === undefined
        ? run(
            ctx.session.create({
              model: hostModel(input.model),
              ...(input.agent === undefined ? {} : { agent: input.agent as HostAgent }),
              title: input.title,
              metadata: input.metadata,
              permissions: input.permissions,
              location: { directory: hostDirectory(input.directory) },
            } satisfies HostCreate),
          )
        : childOrMissing(
            ctx.session.create({
              model: hostModel(input.model),
              title: input.title,
              metadata: input.metadata,
              permissions: input.permissions,
              parentID: input.parentID as NonNullable<HostCreate["parentID"]>,
            } satisfies HostCreate),
          )
      ).then((created) => ({ id: String(created.id) })),
    skill: async (directory, id) => {
      const now = Date.now()
      let held = skillsByDirectory.get(directory)
      if (held === undefined || now - held.at >= SKILL_CACHE_MS) {
        const listed = await run(ctx.skill.list({ location: { directory } }))
        held = { at: now, skills: new Map(listed.data.map((skill): [string, string] => [skill.id, skill.content])) }
        skillsByDirectory.set(directory, held)
      }
      return held.skills.get(id)
    },
    agent: async (directory, id) => {
      const listed = await run(ctx.agent.list({ location: { directory } }))
      return listed.data.find((agent) => agent.id === id)
    },
    prompt: (input) =>
      run(
        ctx.session.prompt({
          sessionID: hostSessionID(input.sessionID),
          text: input.text,
          files: input.files,
        } satisfies Parameters<HostSession["prompt"]>[0]),
      ),
    interrupt: (sessionID) => run(ctx.session.interrupt({ sessionID: hostSessionID(sessionID) } satisfies Parameters<HostSession["interrupt"]>[0])).then(() => undefined),
    remove: (sessionID) => run(ctx.session.remove({ sessionID: hostSessionID(sessionID) } satisfies Parameters<HostSession["remove"]>[0])).then(() => undefined),
    archive: (sessionID) => archiveSession(ctx.session, sessionID),
    agentRules: async (directory, id) => {
      const listed = await run(ctx.agent.list({ location: { directory } }))
      const agent = id === undefined ? listed.data.find((item) => item.mode !== "subagent" && !item.hidden) : listed.data.find((item) => item.id === id)
      return agent?.permissions.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))
    },
    lastAnswer: async (sessionID) => toStoredAnswer(await run(ctx.session.context({ sessionID: hostSessionID(sessionID) } satisfies Parameters<HostSession["context"]>[0]))),
    directTools: () => run(ctx.tool.list()).then((tools) => tools.filter(isDirect).map((tool) => tool.id)),
    directToolSchemas: () => run(ctx.tool.list()).then((tools) => tools.filter(isDirect).map((tool) => ({ id: tool.id, description: tool.description, input: modelSchema(tool.input) }))),
  }
}

/**
 * The last assistant message of the host's stored messages, in the neutral shape. Read defensively like the bus events: a part that
 * does not have the expected fields is skipped, and a tool whose input is still streaming (a string) is not a call yet.
 */
export function toStoredAnswer(messages: ReadonlyArray<unknown>): StoredAnswer | undefined {
  const last = [...messages].reverse().find((message) => record(message)?.type === "assistant")
  const message = record(last)
  if (message === undefined) return undefined
  const parts: Array<StoredAnswer["parts"][number]> = []
  for (const raw of Array.isArray(message.content) ? message.content : []) {
    const part = record(raw)
    if (part?.type === "text" && typeof part.text === "string") parts.push({ type: "text", text: part.text })
    else if (part?.type === "tool" && typeof part.id === "string" && typeof part.name === "string") {
      const input = record(record(part.state)?.input)
      if (input !== undefined) parts.push({ type: "tool", id: part.id, name: part.name, input: input as Json })
    }
  }
  const error = record(message.error)
  const tokens = record(message.tokens)
  return {
    completed: record(message.time)?.completed !== undefined,
    ...(typeof message.finish === "string" ? { finish: message.finish } : {}),
    ...(error === undefined ? {} : { error }),
    ...(tokens === undefined ? {} : { tokens }),
    parts,
  }
}

/** A tool as `ctx.tool.list()` reports it, taken from the host so a change to that shape fails this file's typecheck. */
type ListedTool = Effect.Success<ReturnType<HostContext["tool"]["list"]>>[number]

/**
 * A tool a request session can call by name: direct (`codemode: false`), with a permission name equal to its id.
 * From OpenCode 2.4 `codemode` may also be an object (`{ pinned, description, input, output }`), which still means
 * the tool is reached through Code Mode, so only `false` is direct.
 */
const isDirect = (tool: ListedTool): boolean => tool.options?.codemode === false && (tool.options?.permission ?? tool.id) === tool.id

/**
 * A tool input as the model reads it. Mirrors `inputJsonSchema` in OpenCode core (packages/core/src/tool/runtime.ts): a standard
 * JSON Schema converts through its own `jsonSchema`, an Effect schema through `Schema.toJsonSchemaDocument`, and a plain object
 * is already JSON Schema. Core's draft-07 normalisation is not repeated, so the count can differ from the host's document.
 */
function modelSchema(input: unknown): Readonly<Record<string, unknown>> {
  if (input === undefined || input === null) return {}
  const standard = (input as { readonly "~standard"?: { readonly jsonSchema?: { readonly input?: (options: { readonly target: string }) => unknown } } })["~standard"]
  if (standard?.jsonSchema?.input) return standard.jsonSchema.input({ target: "draft-2020-12" }) as Readonly<Record<string, unknown>>
  if (Schema.isSchema(input)) return Schema.toJsonSchemaDocument(input).schema as Readonly<Record<string, unknown>>
  return input as Readonly<Record<string, unknown>>
}

/**
 * What the history index needs from the host: the plugin's own key-value storage (`ctx.storage`,
 * namespaced by plugin id and shared by every Location of the server), `session.remove`, and, on a host
 * that can list sessions, whether a session has children. The plugin session API has no `list`, so
 * plugboard indexes its own request sessions in that storage and prunes from the index
 * (src/session/prune.ts).
 */
export interface HistoryPort {
  put(key: string, value: string): Promise<void>
  drop(key: string): Promise<void>
  /** Keys under `prefix` in ascending order, after `after` (exclusive); `next` is set when more remain. */
  scan(input: { readonly prefix: string; readonly after?: string; readonly limit: number }): Promise<{ readonly keys: ReadonlyArray<string>; readonly next?: string }>
  /** `missing` when the session no longer exists (the host's `Session.NotFoundError`); any other failure rejects. */
  removeSession(sessionID: string): Promise<"removed" | "missing">
  /**
   * Whether `sessionID` has a child session. Removing a session deletes its children with it (`Session.remove` in
   * `packages/core/src/session.ts`: it lists them by `parentID` and removes each), and a child of a request session is never
   * plugboard's, because the session's permissions run no tool that could start one. Absent on OpenCode 2.0.x, whose plugin
   * session API has no `list` and so cannot ask; the sweep then removes without the check, as it always did.
   */
  hasChild?(sessionID: string): Promise<boolean>
}

const failureTag = (error: unknown): unknown => (typeof error === "object" && error !== null ? (error as { _tag?: unknown })._tag : undefined)

/**
 * Runs an effect whose failure is a missing parent (`Session.NotFoundError`) as `MissingParentError`. The failure is
 * captured as a value first, so the promise rejects with the typed error and not with the runtime's wrapper.
 */
const childOrMissing = <A>(effect: Effect.Effect<A, unknown>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.match({ onSuccess: (value) => ({ failed: false as const, value }), onFailure: (error) => ({ failed: true as const, error }) }))).then((result) => {
    if (!result.failed) return result.value
    throw failureTag(result.error) === "Session.NotFoundError" ? new MissingParentError() : result.error
  })

/** `ctx.storage`, `ctx.session.remove` and, on a host that has it, `ctx.session.list` as a Promise port. The branded session ID is the same host-issued string as above. */
export function createHistoryPort(ctx: HostContext): HistoryPort {
  return {
    put: (key, value) => Effect.runPromise(ctx.storage.set(key, value)),
    drop: (key) => Effect.runPromise(ctx.storage.remove(key)),
    scan: (input) =>
      Effect.runPromise(ctx.storage.scan(input)).then((result) => ({
        keys: result.entries.map((entry) => entry.key),
        ...(result.next === undefined ? {} : { next: result.next }),
      })),
    removeSession: (sessionID) =>
      Effect.runPromise(
        ctx.session
          .remove({ sessionID: hostSessionID(sessionID) } satisfies Parameters<HostSession["remove"]>[0])
          .pipe(Effect.match({ onSuccess: () => undefined, onFailure: (error) => ({ error }) })),
      ).then((failed) => {
        if (failed === undefined) return "removed" as const
        if (failureTag(failed.error) === "Session.NotFoundError") return "missing" as const
        throw failed.error
      }),
    // `list` arrived in OpenCode 2.1, and it is the only way to ask for a session's children. A 2.0.x host has no such method, so
    // the sweep removes without the check there (src/session/prune.ts). The structural type keeps this compiling against the
    // 2.0.x plugin types, where `SessionDomain` has no `list`.
    ...(typeof (ctx.session as { readonly list?: unknown }).list === "function"
      ? {
          hasChild: (sessionID: string) =>
            Effect.runPromise((ctx.session as unknown as { readonly list: SessionListChildren }).list({ parentID: hostSessionID(sessionID), limit: 1 })).then((page) => page.data.length > 0),
        }
      : {}),
  }
}

/**
 * `ctx.storage` as a Promise port for string values (the usage store keeps one JSON string per app
 * and day). Same host table and namespace as `HistoryPort`; the keys never overlap (`usage/` vs `history/`).
 */
export interface StoragePort {
  get(key: string): Promise<string | undefined>
  put(key: string, value: string): Promise<void>
  drop(key: string): Promise<void>
  scan(input: { readonly prefix: string; readonly after?: string; readonly limit: number }): Promise<{ readonly keys: ReadonlyArray<string>; readonly next?: string }>
}

export function createStoragePort(ctx: HostContext): StoragePort {
  return {
    get: (key) => Effect.runPromise(ctx.storage.get(key)).then((value) => (typeof value === "string" ? value : undefined)),
    put: (key, value) => Effect.runPromise(ctx.storage.set(key, value)),
    drop: (key) => Effect.runPromise(ctx.storage.remove(key)),
    scan: (input) =>
      Effect.runPromise(ctx.storage.scan(input)).then((result) => ({
        keys: result.entries.map((entry) => entry.key),
        ...(result.next === undefined ? {} : { next: result.next }),
      })),
  }
}

/**
 * The keep-alive's host calls (src/keepalive.ts): plugin storage for the ids, `session.create`, `session.remove` and the
 * archive. A create without a parent takes no `location`, so it is this plugin's Location, which is what restarts the eviction timer
 * (#350). A child create takes its parent's Location. A missing parent (create) or a session already gone (remove) is the
 * host's `Session.NotFoundError`, which the keep-alive treats as absent. The archive is attempted once per parent per host and
 * never rejects, so a host without `archived` leaves the parent visible and the tick runs (#751). The sessions are never
 * registered with the session store, so they are never indexed, pruned or counted in usage.
 */
export function createKeepAliveHost(ctx: HostContext, storage: StoragePort): KeepAliveHost {
  // One archive attempt per parent per host: a reused parent is looked at on every tick, and a call the host refused is not
  // retried every 30 minutes.
  const archiveAttempted = new Set<string>()
  const archive = async (sessionID: string): Promise<void> => {
    if (archiveAttempted.has(sessionID)) return
    archiveAttempted.add(sessionID)
    try {
      await archiveSession(ctx.session, sessionID)
    } catch (error) {
      // Not worth a failed keep-alive: the parent stays visible and the tick goes on.
      logWarn("location.keepalive_archive_failed", { sessionID, error: describeError(error) })
    }
  }
  return {
    get: storage.get,
    put: storage.put,
    archive,
    createRoot: (title) =>
      Effect.runPromise(
        ctx.session.create({
          title,
          metadata: { plugboard: "keep-alive" },
          permissions: [{ action: "*", resource: "*", effect: "deny" }],
        }),
      ).then((created) => String(created.id)),
    createChild: (title, parentID) =>
      Effect.runPromise(
        ctx.session.create({ title, parentID: hostSessionID(parentID) as NonNullable<HostCreate["parentID"]> }).pipe(
          Effect.map((created): string | undefined => String(created.id)),
          Effect.catch((error) => (failureTag(error) === "Session.NotFoundError" ? Effect.succeed(undefined) : Effect.fail(error))),
        ),
      ),
    remove: (sessionID) =>
      Effect.runPromise(
        ctx.session
          .remove({ sessionID: hostSessionID(sessionID) } satisfies Parameters<HostSession["remove"]>[0])
          .pipe(Effect.catch((error) => (failureTag(error) === "Session.NotFoundError" ? Effect.void : Effect.fail(error)))),
      ),
  }
}

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined)

const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
const strings = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined)
const STATUSES = new Set(["alpha", "beta", "deprecated", "active"])

/** Host `Model.Cost[]` (USD per million tokens, optional context tier) -> neutral price entries; malformed entries are skipped. */
function toCosts(raw: unknown): CatalogCost[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const costs: CatalogCost[] = []
  for (const item of raw) {
    const cost = record(item)
    const input = finite(cost?.input)
    const output = finite(cost?.output)
    if (!cost || input === undefined || output === undefined) continue
    const cache = record(cost.cache)
    const tier = record(cost.tier)
    const size = tier?.type === "context" ? finite(tier.size) : undefined
    costs.push({
      input,
      output,
      cacheRead: finite(cache?.read),
      cacheWrite: finite(cache?.write),
      ...(size === undefined ? {} : { aboveContext: size }),
    })
  }
  return costs
}

/**
 * Reduces `ctx.model.list` data (V2 `Model.Info`, tolerant of missing fields) to the catalog.
 * Models with `enabled: false` are dropped; `modelID` wins over `id`; variants may be `{ id }` or strings.
 * Cost, limits, modalities, status, family and release date are carried as the host reports them
 * (`Model.Info`, packages/schema/src/model.ts); anything absent or malformed is left out.
 */
function toCatalog(raw: ReadonlyArray<unknown>): CatalogModel[] {
  const catalog: CatalogModel[] = []
  for (const item of raw) {
    const model = record(item)
    if (!model || model.enabled === false) continue
    const providerID = model.providerID
    const id = model.modelID ?? model.id
    if (typeof providerID !== "string" || typeof id !== "string" || !providerID || !id) continue
    const variants = (Array.isArray(model.variants) ? model.variants : []).map((v) => (typeof v === "string" ? v : record(v)?.id)).filter((v): v is string => typeof v === "string" && v.length > 0)
    const caps = record(model.capabilities)
    const input = caps && Array.isArray(caps.input) ? caps.input : undefined
    const limit = record(model.limit)
    const context = limit?.context
    const limits = { context: finite(limit?.context), input: finite(limit?.input), output: finite(limit?.output) }
    const modalityIn = strings(caps?.input)
    const modalityOut = strings(caps?.output)
    const cost = toCosts(model.cost)
    const released = finite(record(model.time)?.released)
    catalog.push({
      providerID,
      id,
      ...(typeof model.name === "string" ? { name: model.name } : {}),
      variants: [...new Set(variants)],
      ...(caps
        ? {
            capabilities: {
              ...(typeof caps.tools === "boolean" ? { tools: caps.tools } : {}),
              ...(input ? { image: input.includes("image") } : {}),
            },
          }
        : {}),
      ...(typeof context === "number" ? { contextLimit: context } : {}),
      ...(limits.context !== undefined || limits.input !== undefined || limits.output !== undefined
        ? { limits: Object.fromEntries(Object.entries(limits).filter(([, value]) => value !== undefined)) }
        : {}),
      ...(modalityIn || modalityOut ? { modalities: { input: modalityIn ?? [], output: modalityOut ?? [] } } : {}),
      ...(cost && cost.length > 0 ? { cost } : {}),
      ...(typeof model.status === "string" && STATUSES.has(model.status) ? { status: model.status as NonNullable<CatalogModel["status"]> } : {}),
      ...(typeof model.family === "string" && model.family ? { family: model.family } : {}),
      ...(released !== undefined ? { released } : {}),
    })
  }
  return catalog
}

/** The serving Location's enabled models, as the neutral catalog. */
export async function loadCatalog(ctx: HostContext): Promise<ReadonlyArray<CatalogModel>> {
  const listed = await Effect.runPromise(ctx.model.list({}))
  return toCatalog(listed.data ?? [])
}

/** One part of a host message. Media parts carry host-built Assets that plugboard passes through untouched. */
export interface HostPart {
  readonly type: string
  readonly [key: string]: unknown
}

/** A tool descriptor as the `context` hook exposes it. Plugboard rewrites it in place (see `context.ts`). */
export interface HostToolDescriptor {
  description: string
  input: unknown
}

/**
 * The parts of the `session.hook("context")` event plugboard reads and writes. The host passes
 * its mutable `SessionContext`; assigning to these fields is how the hook replaces the model
 * request. Fields plugboard treats defensively are optional here.
 */
export interface ContextHookEvent {
  readonly sessionID: string
  /** The model this call runs on (the host's `model.ref`); read to decide whether signed reasoning is replayed (#374, #386). */
  readonly model?: { readonly providerID: string; readonly id?: string }
  system: unknown[]
  messages?: Array<{ content?: unknown }>
  options?: Record<string, unknown>
  tools?: Record<string, HostToolDescriptor>
}

// Compile-time gate: fails to build when the pinned host's `SessionContext` stops being usable as a `ContextHookEvent`.
type Assert<T extends true> = T
export type HostContextMatches = Assert<SessionContext extends ContextHookEvent ? true : false>

/** A flattened bus event: `{ type, ...data }` as routed by the process-wide session store. */
export type BusEvent = Record<string, unknown>

/** Short readable text for an unknown thrown value. */
export const describeError = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message
  const text = String(error)
  return text.length > 400 ? text.slice(0, 400) + "…" : text
}
