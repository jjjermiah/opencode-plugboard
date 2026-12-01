/**
 * The session-backed `ModelCaller`: one model call = one kept OpenCode session in the caller
 * app's directory under the data root, one model step.
 *
 * Lifecycle of `stream()`: validate the app name, prepare images, create the session, register
 * its request state, start the prompt, then relay the collector's events until it is terminal.
 * Abort is checked before every side effect (directory, backend, create, register, prompt), and
 * the awaited host call (create) is raced against the request signal; teardown never is.
 * Request sessions are registered in the process-wide session store (`state.ts`) so the
 * app-directory hook (`context.ts`) and the event pump can find them.
 *
 * The response and the host execution have different lifetimes (docs/architecture.md). When the
 * response is over, `finally` interrupts unless the host already reported the end of the
 * execution or the turn settled with a plain stop (a step can fail while the runner goes on) and hands the store entry, the
 * request guard, to `sessions.retire`: it stays until the host reports the end of the execution
 * or a bounded cleanup runs out (logged). Nothing here waits for that.
 */

import { randomUUID } from "node:crypto"
import { raceAbort } from "../abort.js"
import { DEFAULT_APP, DEFAULT_OPENCODE_TOOL_CALLS, DEFAULT_OPENCODE_TOOL_STEPS, appPolicy, isAppName, type AppPolicy, type PlugboardOptions, type PromptCache } from "../config.js"
import { isPlugError, type CallContext, type ModelCaller, type PlugError, type PlugEvent, type PlugRequest } from "../contract.js"
import { debugEnabled, log, logDebug, logError, logRequest, logWarn } from "../log.js"
import { currentRecorder } from "../record.js"
import type { Metrics } from "../metrics.js"
import { checkAppModel, type Persona } from "../models.js"
import { RequestCollector } from "./events.js"
import { requestSystem } from "./context.js"
import { ensureAppDir, makeTitle, renderTranscript } from "./history.js"
import { describeError, MissingParentError, type DirectToolSchema, type SessionPort } from "./host.js"
import { ImageError, prepareImages, type ImageFetch, type RemoteImages } from "./media.js"
import { requestPermissions, seedToolsFor, ungrantedOpencodeTool, type OperatorRule } from "./seeds.js"
import { maxAnchorsOf, PROMPT_CACHE_OFF, scopeKey, type Affinity } from "./affinity.js"
import type { SessionStore } from "./state.js"

export interface SessionCallerDeps {
  readonly port: SessionPort
  /** The process-wide store request sessions are registered in. */
  readonly sessions: SessionStore
  /** The seed pool size of the app directories (option `maxTools`); a request needing more tools fails before dispatch. */
  readonly maxTools: number
  /** Per-app policy (option `apps`): model scope, tools off, a lower tool cap. The system prompt part is applied by the context hook. */
  readonly apps?: PlugboardOptions["apps"]
  /** Allow fetching http(s) image URLs (option `remoteImages`: off, public addresses only, or with an allowlist). */
  readonly remoteImages?: RemoteImages
  /**
   * Make sure the backend of `app` can run request sessions (the app directory's plugin is loaded),
   * called right before `session.create`. An error ends the request without creating anything.
   */
  readonly ensureBackend?: (app: string, signal: AbortSignal) => Promise<PlugError | undefined>
  /**
   * What the requested name stands for beyond a plain model (`personaOf` in src/models.ts): a skill alias adds
   * the skill's content to the system prompt, an agent runs its own system prompt and OpenCode agent.
   */
  readonly persona?: (model: string) => Persona | undefined
  /** Global prompt-cache affinity (option `promptCache`); an app's `apps.<name>.promptCache` overrides it. Absent: off. */
  readonly promptCache?: PromptCache
  /** The store of anchor sessions (src/session/affinity.ts). Absent: no affinity, whatever the policy says. */
  readonly affinity?: Affinity
  /** Global `sessions.hideFromList` (#337); an app's `apps.<name>.sessions.hideFromList` overrides it. Absent: off. */
  readonly hideFromList?: boolean
  /** The global `requestTimeoutMs` (the route's deadline; an app's own value wins). Absent: no deadline to keep clear of (#390). */
  readonly requestTimeoutMs?: number
  /** Test seams for the settle timers (#390): defaults are `SETTLE_MS` and `STOP_DRAIN_MS`. */
  readonly settleMs?: number
  readonly stopDrainMs?: number
  /** The global `silenceMs`: how long a request may hear no event before the stored messages are read (#515). Absent: `SILENCE_MS`. */
  readonly silenceMs?: number
  /** The metrics to count a request settled from the host's stored messages because its terminal events never came (#515). Absent: not counted. */
  readonly metrics?: () => Pick<Metrics, "settledFromTranscript">
  /** Called once for a run whose usage the host never reported (`reason` `disconnect`, see `settleMs`). Counted, never estimated. */
  readonly onUsageMissing?: (app: string) => void
  /** Called once for each remote image fetch that ended (metrics): outcome, body bytes and duration, never the URL. */
  readonly onImageFetch?: (fetched: ImageFetch) => void
}

/** How long the request guard may outlive the response while the host has not reported the end of the execution. */
const CLEANUP_TIMEOUT_MS = 30_000

/**
 * After a stop sequence ended the answer (`CallContext.stopAnswer`, #390), how long the host may run the step on its own before it is
 * interrupted. The host reports a step's usage only when the step finishes: an interrupted step has none (OpenCode 2.0.27 publishes
 * `session.step.failed` without tokens), so the step is let to finish. The model writes what follows the sequence meanwhile; nothing
 * of it reaches the caller.
 *
 * The same window is given to a client that left mid-run (`settleMs`, option `apps.<name>.settleMs`): nobody waits for it, and the
 * usage the host reports inside it is recorded when it arrives.
 */
const SETTLE_MS = 2_000

/** After the interrupt, how long the host may take to report the end before the stream closes with the usage counted so far. */
const STOP_DRAIN_MS = 5_000

/**
 * How long a request may hear no event before its session's stored messages are read (#515). The host sends a delta for every piece of
 * text, reasoning and tool input, so a model that is writing is never quiet this long; a model that thinks without streaming is, and the
 * read then finds an unfinished message and the request keeps waiting. The cost of a short value is one more read, not a wrong answer.
 */
export const SILENCE_MS = 30_000

/** Kept clear of the request deadline when a stop match is near it: the answer must finish before the route answers 504 (#390 review). */
const STOP_DEADLINE_MARGIN_MS = 250

const failure = (status: number, message: string, code: string): PlugEvent => ({
  type: "error",
  error: { status, kind: status >= 500 ? "server" : "invalid_request", message, code },
})

/** The anchor session's title (`plugboard anchor: <app>[/<key>]`); it is never prompted. */
const anchorTitle = (app: string, key: string): string => (key === "" ? `plugboard anchor: ${app}` : `plugboard anchor: ${app}/${key}`)
/**
 * The anchor of an app with `sessions.hideFromList` (#337) and `promptCache` affinity `anchor`: titled `plugboard: <app>`.
 * It is made for the cache key, never prompted and never indexed, and archived once it exists (#751).
 */
const hiddenParentTitle = (app: string): string => `plugboard: ${app}`

const notFound = (message: string): PlugError => ({ status: 404, kind: "not_found", message, code: "model_not_found", param: "model" })

const countMedia = (request: PlugRequest): number => request.messages.reduce((sum, message) => sum + message.content.filter((part) => part.type === "media").length, 0)

/** Everything the hook will need must exist before dispatch: one prompt file per image, one seed tool per offered tool. */
function checkPreparation(request: PlugRequest, images: number, maxTools: number): PlugError | undefined {
  const wanted = countMedia(request)
  if (images !== wanted) {
    // The counts are for the log only; the caller gets the generic message (#288).
    log("request.preparation_failed", { images, wanted })
    return { status: 500, kind: "server", code: "backend_preparation_failed", message: "Could not prepare the model request" }
  }
  const tools = seedToolsFor(request).length
  if (tools > maxTools) {
    return {
      status: 400,
      kind: "invalid_request",
      code: "backend_preparation_failed",
      param: "tools",
      message: `The request offers ${tools} tools but plugboard supports at most ${maxTools} (option \`maxTools\`)`,
    }
  }
  return undefined
}

/**
 * The app's tool policy applied to the request: `tools: false` drops the caller's tools (and a tool choice that
 * would refer to them). A structured answer (`json_schema`) is carried by the `respond` tool (`structuredTool`), which
 * stays and is forced, so the app keeps its structured output (#252). Returns the request the session is built from,
 * and whether a caller tool was dropped.
 */
function applyToolPolicy(request: PlugRequest, policy: AppPolicy | undefined): { request: PlugRequest; stripped: boolean } {
  if (policy?.tools !== false) return { request, stripped: false }
  const structured = request.structuredTool
  const kept = structured === undefined ? [] : request.tools.filter((tool) => tool.name === structured)
  if (structured === undefined || kept.length === 0) {
    // `none` refers to no tool at all, so it stays (#421): the OpenCode tools stay out too.
    const { toolChoice: dropped, ...rest } = request
    return { request: { ...rest, tools: [], ...(dropped === "none" ? { toolChoice: "none" as const } : {}) }, stripped: request.tools.length > 0 }
  }
  return { request: { ...request, tools: kept, toolChoice: { type: "tool", name: structured } }, stripped: request.tools.length > kept.length }
}

/** An app's own `maxTools`, checked on top of the global one (which `checkPreparation` and the request decoders enforce). */
function checkAppTools(request: PlugRequest, app: string, policy: AppPolicy | undefined): PlugError | undefined {
  const max = policy?.maxTools
  if (max === undefined || request.tools.length <= max) return undefined
  return {
    status: 400,
    kind: "invalid_request",
    code: "too_many_tools",
    param: "tools",
    message: `Request has ${request.tools.length} tools; app ${app} allows ${max} (option \`apps.${app}.maxTools\`)`,
  }
}
/** A caller tool may not share a name with one of the app's OpenCode tools: the model would see two tools under one name. */
function checkOpencodeToolNames(request: PlugRequest, policy: AppPolicy | undefined): PlugError | undefined {
  const clash = request.tools.find((tool) => policy?.opencodeTools?.includes(tool.name))
  if (!clash) return undefined
  return {
    status: 400,
    kind: "invalid_request",
    code: "opencode_tool_collision",
    param: "tools",
    message: `Tool \`${clash.name}\` is one of this app's OpenCode tools (option \`apps.<name>.opencodeTools\`); rename the caller's tool`,
  }
}

/** A listed OpenCode tool the operator's permissions for the agent do not allow (#194): nothing is created. */
function deniedByOperator(tool: string): PlugError {
  return {
    status: 400,
    kind: "invalid_request",
    code: "opencode_tool_denied_by_operator",
    param: "tools",
    message: `The OpenCode permissions of this app's agent do not allow \`${tool}\` (option \`apps.<name>.opencodeTools\`). Add an allow rule for it to the agent, or remove it from opencodeTools`,
  }
}

/** Every OpenCode tool must be a direct tool of this location right now (fail closed; checked per request, never at setup). */
async function checkOpencodeToolsAvailable(port: SessionPort, policy: AppPolicy | undefined, signal: AbortSignal): Promise<PlugError | undefined> {
  if (!policy?.opencodeTools) return undefined
  const offered = new Set(await raceAbort(port.directTools(), signal))
  const missing = policy.opencodeTools.filter((tool) => !offered.has(tool))
  if (missing.length === 0) return undefined
  return {
    status: 400,
    kind: "invalid_request",
    code: "opencode_tool_unavailable",
    message: `OpenCode tool(s) not available in this location: ${missing.join(", ")} (option \`apps.<name>.opencodeTools\`). CodeMode tools, including MCP tools by default, cannot be listed; set codemode: false on the tool`,
  }
}

/** The prompt a persona adds to a request session (#79): a skill's content leads the system prompt, an agent's prompt replaces the caller's. */
export interface PersonaPrompt {
  /** Goes before the caller's system prompts (a skill's content). */
  readonly prelude: ReadonlyArray<string>
  /** Replaces the caller's system prompts (an agent's prompt). Absent when the persona keeps them. */
  readonly system?: ReadonlyArray<string>
}

/** Reads a persona's prompt in the app directory `directory`. A skill or agent that is not there is a 404, as the request answers it. */
export async function personaPrompt(port: SessionPort, directory: string, persona: Persona | undefined): Promise<PersonaPrompt | PlugError> {
  if (persona?.kind === "skill") {
    const content = await port.skill(directory, persona.skill)
    return content === undefined ? notFound(`Skill ${persona.skill} is not available`) : { prelude: [content] }
  }
  if (persona?.kind === "agent") {
    const agent = await port.agent(directory, persona.agent)
    return agent === undefined ? notFound(`Agent ${persona.agent} is not available`) : { prelude: [], system: agent.system ? [agent.system] : [] }
  }
  return { prelude: [] }
}

/** What a count route needs from the session: the port, the persona lookup and the backend readiness (see `SessionCallerDeps`). */
export type SessionPromptDeps = Pick<SessionCallerDeps, "port" | "persona" | "ensureBackend">

/**
 * The request as the session sends it, for `count_tokens` and `countTokens` (#201): the same refusals as `stream` (model scope,
 * tool count, OpenCode tool name clash, the app's OpenCode tools' existence and operator grant), the app's tool policy, the persona's
 * prompt, the system prompt with the app's policy and steering, and the tools the session offers: the caller's tools that get a
 * seed (`seedToolsFor`) and the app's OpenCode tool schemas, unless the tool choice is `none`. Returns the request with `system` and
 * `tools` as the model reads them, or the error the request would stop with. The persona and OpenCode tools are read from the
 * session only when there are some and `deps` is given. Side effects, as the request has them: the app directory is created and
 * the Location may boot (`ensureAppDir`, `ensureBackend`), and a backend that is not ready answers 503. Image preparation (remote
 * fetches) is not run. `app` is the authenticated app name, validated by config, so the caller's name check is not repeated.
 */
export async function sessionRequest(deps: SessionPromptDeps | undefined, app: string, called: PlugRequest, policy: AppPolicy | undefined, signal: AbortSignal): Promise<PlugRequest | PlugError> {
  // The pure refusals first, in the order `stream` makes them: a count never sizes a request that would be refused.
  const outOfScope = checkAppModel(policy, called.model, called.ref)
  if (outOfScope) return outOfScope
  let { request } = applyToolPolicy(called, policy)
  const tooMany = checkAppTools(request, app, policy)
  if (tooMany) return tooMany
  const clash = checkOpencodeToolNames(request, policy)
  if (clash) return clash

  const persona = deps?.persona?.(called.model)
  const opencodeTools = policy?.opencodeTools
  let prelude: ReadonlyArray<string> = []
  let serverSchemas: ReadonlyArray<DirectToolSchema> = []
  if (deps && (persona !== undefined || opencodeTools !== undefined)) {
    const directory = await ensureAppDir(app)
    if (isPlugError(directory)) return directory
    const unavailable = await deps.ensureBackend?.(app, signal)
    if (unavailable) return unavailable
    const missing = await checkOpencodeToolsAvailable(deps.port, policy, signal)
    if (missing) return missing
    const parts = await personaPrompt(deps.port, directory, persona)
    if (isPlugError(parts)) return parts
    prelude = parts.prelude
    if (parts.system !== undefined) request = { ...request, system: [...parts.system] }
    if (opencodeTools !== undefined) {
      // The operator's grant for the agent the session runs as (#194): an ungranted tool is refused before any session exists.
      const rules = (await raceAbort(deps.port.agentRules(directory, persona?.kind === "agent" ? persona.agent : undefined), signal)) ?? []
      const ungranted = ungrantedOpencodeTool(opencodeTools, rules)
      if (ungranted) return deniedByOperator(ungranted)
      // Offered only when the tool choice allows tools, as the context hook does (src/session/context.ts).
      if (request.toolChoice !== "none") {
        const offered = await raceAbort(deps.port.directToolSchemas(), signal)
        serverSchemas = offered.filter((tool) => opencodeTools.includes(tool.id))
      }
    }
  }
  return {
    ...request,
    system: requestSystem(request, prelude, policy),
    tools: [...seedToolsFor(request), ...serverSchemas.map((tool) => ({ name: tool.id, description: tool.description, parameters: tool.input }))],
  }
}

export function createSessionCaller(deps: SessionCallerDeps): ModelCaller {
  const { port, sessions, maxTools, ensureBackend } = deps
  const affinity = deps.affinity
  const apps = deps.apps ?? {}
  const remoteImages = deps.remoteImages ?? false
  // Apps whose request session could not be archived, so the warning is logged once per app and process.
  const archiveWarned = new Set<string>()

  return {
    async *stream(called: PlugRequest, context: CallContext): AsyncGenerator<PlugEvent> {
      const app = isAppName(context.app) || context.app === DEFAULT_APP ? context.app : undefined
      if (!app) return yield failure(400, `Invalid app name: ${context.app}`, "invalid_app")
      if (context.signal.aborted) return

      const requestID = randomUUID()
      const startedAt = Date.now()
      if (debugEnabled()) logDebug("request.received", { requestID, app, model: called.model })
      let outcome = "cancelled"
      // Whether the model produced anything at all (text, reasoning or a tool call), for `answer.empty` (#172).
      let produced = false
      // The model's finish event, for the `model.finished` debug line (#262).
      let finish: Extract<PlugEvent, { type: "finish" }> | undefined
      let firstEvent = true
      const note = (event: PlugEvent): PlugEvent => {
        if (event.type === "finish") {
          outcome = `finish:${event.reason}`
          finish = event
        } else if (event.type === "error") outcome = `error:${event.error.status}${event.error.code ? `:${event.error.code}` : ""}`
        else produced = true
        return event
      }

      // The app's policy: model scope first (a model outside it is as unknown as one off the allowlist), then tools.
      const policy = appPolicy({ apps }, app)
      const outOfScope = checkAppModel(policy, called.model, called.ref)
      if (outOfScope) return yield note({ type: "error", error: outOfScope })
      let { request, stripped } = applyToolPolicy(called, policy)
      const tooMany = checkAppTools(request, app, policy)
      if (tooMany) return yield note({ type: "error", error: tooMany })
      const clash = checkOpencodeToolNames(request, policy)
      if (clash) return yield note({ type: "error", error: clash })
      if (stripped) {
        try {
          context.onPolicy?.(["tools-stripped"])
        } catch (error) {
          logError("request.on_policy_failed", { app, error: describeError(error) })
        }
      }

      let sessionID: string | undefined
      let collector: RequestCollector | undefined
      let promptStarted = false
      let interruptRequested = false
      const interrupt = () => {
        if (sessionID) {
          interruptRequested = true
          void port.interrupt(sessionID).catch((error) => logError("session.interrupt_failed", { requestID, app, error: describeError(error) }))
        }
      }
      // Time left before the request deadline (the route's own timeout, from this request's start) minus a margin: a window never
      // runs past it, so a complete answer near the deadline finishes before the 504 fires (#390 review).
      const roomLeft = (): number => {
        const timeout = policy?.requestTimeoutMs ?? deps.requestTimeoutMs
        return timeout === undefined ? Infinity : Math.max(0, startedAt + timeout - STOP_DEADLINE_MARGIN_MS - Date.now())
      }
      // The window a client that left gets: the app's `settleMs` (0 = interrupt at once), else the seam, else the default.
      const disconnectWindow = (): number => Math.min(policy?.settleMs ?? deps.settleMs ?? SETTLE_MS, roomLeft())
      // Only a client that left gets the window. A timeout or a cancel by plugboard (a sibling choice of `n` failed) is interrupted at once.
      const interruptAtOnce = () => {
        const kind = (context.signal.reason as { kind?: unknown } | undefined)?.kind
        return kind === "timeout" || kind === "cancelled"
      }
      // The silence watch (#515): when the host's event stream goes quiet for `silenceMs`, the session's stored last assistant message is
      // read. A finished one settles the request as the events would have; an unfinished one means the model is still working, so the
      // watch waits another interval. Events arriving at any time put the watch off, and never race the read: a read that overlapped an
      // event is dropped, so the live path is never overtaken by an older snapshot.
      let silence: ReturnType<typeof setTimeout> | undefined
      const watchSilence = (run: RequestCollector, id: string, since: number) => {
        const interval = deps.silenceMs ?? SILENCE_MS
        const arm = (delay: number) => {
          silence = setTimeout(() => void check(), delay)
          silence.unref?.()
        }
        const check = async () => {
          if (run.terminal || context.signal.aborted) return
          const quiet = Date.now() - Math.max(since, run.lastEventAt)
          if (quiet < interval) return arm(interval - quiet)
          const readAt = Date.now()
          const silentMs = readAt - Math.max(since, run.lastEventAt)
          try {
            const answer = await port.lastAnswer(id)
            if (run.terminal || context.signal.aborted) return
            if (run.lastEventAt >= readAt) return arm(interval)
            if (answer !== undefined && run.settleFromAnswer(answer)) {
              logWarn("session.settled_from_transcript", { requestID, app, sessionID: id, silentMs, finish: answer.finish ?? "error" })
              deps.metrics?.().settledFromTranscript(app)
              return
            }
          } catch (error) {
            logWarn("session.transcript_read_failed", { requestID, app, sessionID: id, error: describeError(error) })
          }
          arm(interval)
        }
        arm(interval)
      }
      let stopFired = false
      const onAbort = () => {
        collector?.cancel()
        if (!collector || stopFired || interruptAtOnce() || disconnectWindow() === 0) interrupt()
      }
      // A stop sequence ended the answer (#390): let the host finish the step for up to `SETTLE_MS` (its usage comes with the
      // finish), then interrupt it, and close with the running usage if the host still has not ended it `STOP_DRAIN_MS` later.
      let settle: ReturnType<typeof setTimeout> | undefined
      let drain: ReturnType<typeof setTimeout> | undefined
      const onStopAnswer = () => {
        collector?.markStopped()
        // Called by the collector (the match in its text) and by the stop wrapper (the same match): once.
        if (stopFired) return
        stopFired = true
        // The app's `settleMs` (0 = interrupt at once), else the seam for tests, else the default (#390 review).
        const configured = policy?.settleMs ?? deps.settleMs ?? SETTLE_MS
        const room = roomLeft()
        const settleMs = Math.min(configured, room)
        if (settleMs === 0) interrupt()
        else {
          settle = setTimeout(interrupt, settleMs)
          settle.unref?.()
        }
        drain = setTimeout(() => collector?.finishNow(), Math.min(settleMs + (deps.stopDrainMs ?? STOP_DRAIN_MS), room))
        drain.unref?.()
      }

      // Resolves true when the host reports the end of a step or of the execution (its usage is final then) within `ms`.
      const reportedWithin = (run: RequestCollector, ms: number): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          if (run.executionEnded || run.turnSettled) return resolve(true)
          const timer = setTimeout(() => resolve(false), ms)
          timer.unref?.()
          run.whenReported(() => {
            clearTimeout(timer)
            resolve(true)
          })
        })
      // The client left: give the host `windowMs` to end its step, then interrupt it and give it `STOP_DRAIN_MS` to report. Nothing
      // waits for this (the response is over). A run with no usage reported at all is counted as missing, and nothing is charged.
      const settleAfterDisconnect = (run: RequestCollector, windowMs: number) => {
        void (async () => {
          try {
            if (!(await reportedWithin(run, windowMs))) {
              interrupt()
              await reportedWithin(run, deps.stopDrainMs ?? STOP_DRAIN_MS)
            }
            if (run.spent === undefined) {
              logWarn("request.usage_missing", { requestID, app, reason: "disconnect" })
              deps.onUsageMissing?.(app)
            } else context.onRunUsage?.(run.spent)
          } catch (error) {
            logError("request.usage_settle_failed", { requestID, app, error: describeError(error) })
          }
        })()
      }

      try {
        // The chain's first-event deadline waits for the prompt (`onPrompted`): what comes before it is not the model's silence.
        context.onPreparing?.()
        // 1. Prompt files: images become data URLs (http(s) ones are fetched once).
        const images = await prepareImages(request, context.signal, remoteImages, deps.onImageFetch)
        const invalid = checkPreparation(request, images.length, maxTools)
        if (invalid) return yield note({ type: "error", error: invalid })

        // 2. The app directory under the data root; one session per request (top-level, or under the app's parent: step 3c).
        if (context.signal.aborted) return
        const directory = await ensureAppDir(app)
        if (isPlugError(directory)) return yield note({ type: "error", error: directory })

        // 3. The backend must be able to run the session before it is created.
        if (context.signal.aborted) return
        const unavailable = await ensureBackend?.(app, context.signal)
        if (unavailable) return yield note({ type: "error", error: unavailable })
        if (context.signal.aborted) return
        const missingOpencodeTools = await checkOpencodeToolsAvailable(port, policy, context.signal)
        if (missingOpencodeTools) return yield note({ type: "error", error: missingOpencodeTools })
        if (context.signal.aborted) return

        // 3b. A persona (see `Persona`). A skill's content leads the system prompt; an agent's prompt replaces the
        // caller's, and the session runs as that agent. Its permissions are still REQUEST_PERMISSIONS (deny all, then seeds).
        const persona = deps.persona?.(called.model)
        const parts = await personaPrompt(port, directory, persona)
        if (isPlugError(parts)) return yield note({ type: "error", error: parts })
        const { prelude } = parts
        if (parts.system !== undefined) request = { ...request, system: [...parts.system] }
        if (context.signal.aborted) return

        // 3c. An app with OpenCode tools runs them under the agent's own rules (#194): read them now, for the agent this session runs as.
        let operatorRules: ReadonlyArray<OperatorRule> = []
        if (policy?.opencodeTools) {
          operatorRules = (await raceAbort(port.agentRules(directory, persona?.kind === "agent" ? persona.agent : undefined), context.signal)) ?? []
          const ungranted = ungrantedOpencodeTool(policy.opencodeTools, operatorRules)
          if (ungranted) return yield note({ type: "error", error: deniedByOperator(ungranted) })
        }
        if (context.signal.aborted) return

        // The exchange record of this request (#586): the host's raw errors go to it, whole, before they are mapped.
        const exchange = currentRecorder()
        collector = new RequestCollector({
          stopTurn: interrupt,
          requestID,
          app,
          ...(exchange ? { onUpstreamError: (kind: "failed" | "retry", raw: unknown) => exchange.trace("error", { source: "upstream", kind, session: sessionID, raw }) } : {}),
          // The ids the model may name a tool by are rewritten only for this request's tools (#411).
          toolNames: [...request.tools.map((tool) => tool.name), ...(policy?.opencodeTools ?? [])],
          // The caller tools the session offers (after the tool policy): a tool call must name one of them (#463).
          callerTools: request.tools.map((tool) => tool.name),
          ...(context.fallbackNext ? { failFastRetry: true } : {}),
          // The collector sees the match in the text it emits, so calls queued behind it are already after it (#390 review).
          ...(request.structuredTool === undefined ? { stopSequences: request.generation.stop ?? [], onStopAnswer } : {}),
          ...(request.parallelToolCalls === false ? { singleToolCall: true } : {}),
          ...(policy?.opencodeTools
            ? {
                opencodeTools: new Set(policy.opencodeTools),
                maxToolSteps: policy.maxToolSteps ?? DEFAULT_OPENCODE_TOOL_STEPS,
                maxToolCalls: policy.maxToolCalls ?? DEFAULT_OPENCODE_TOOL_CALLS,
              }
            : {}),
        })

        context.stopAnswer?.addEventListener("abort", onStopAnswer, { once: true })
        if (context.stopAnswer?.aborted) onStopAnswer()

        // 3c. Prompt-cache affinity (#80): under an anchor the request session is its child, so the provider cache key stays
        // the anchor's id across requests (src/session/affinity.ts). `sessions.hideFromList` (#337) makes the request session a
        // root and archives it as soon as it exists (#751): with no parent the host never treats the session as a subagent and
        // never wakes anything. An app that also sets `promptCache` affinity `anchor` keeps its parented children, because the
        // cache key is the anchor; the anchor and the child are archived, and that case still wakes the anchor on every child.
        const cache = appPolicy({ apps }, app)?.promptCache ?? deps.promptCache ?? PROMPT_CACHE_OFF
        const hidden = (appPolicy({ apps }, app)?.sessions?.hideFromList ?? deps.hideFromList) === true
        const anchored = cache.affinity === "anchor"
        const scope = affinity && anchored ? scopeKey(cache, called) : undefined
        const modelRef = { providerID: request.ref.providerID, id: request.ref.id, ...(request.ref.variant ? { variant: request.ref.variant } : {}) }
        // Archive on the host, never failing the request: a visible session is better than a failed request. Warned once per
        // app and process, so a host that cannot archive (2.0.x has no `archived`) does not log a line per request.
        const archive = async (sessionID: string): Promise<void> => {
          try {
            await port.archive(sessionID)
          } catch (error) {
            if (archiveWarned.has(app)) return
            archiveWarned.add(app)
            logWarn("sessions.archive_failed", { requestID, app, sessionID, error: describeError(error) })
          }
        }
        const makeAnchor = (): Promise<string> =>
          port
            .create({
              directory,
              model: modelRef,
              title: hidden ? hiddenParentTitle(app) : anchorTitle(app, scope ?? ""),
              metadata: { plugboard: { app, anchor: true } },
              permissions: requestPermissions([]),
            })
            .then(async (made) => {
              if (hidden) await archive(made.id)
              return String(made.id)
            })
        let parentID: string | undefined
        const maxAnchors = maxAnchorsOf(cache)
        if (affinity && scope !== undefined) parentID = await raceAbort(affinity.anchor(app, cache.scope, scope, maxAnchors, makeAnchor), context.signal)
        if (context.signal.aborted) return

        const makeChild = (parent: string | undefined) => {
          const creating = port.create({
            directory,
            model: modelRef,
            ...(persona?.kind === "agent" ? { agent: persona.agent } : {}),
            title: makeTitle(request),
            metadata: { plugboard: { app, model: request.model, requestID } },
            permissions: requestPermissions(policy?.opencodeTools ?? [], operatorRules),
            ...(parent === undefined ? {} : { parentID: parent }),
          })
          return raceAbort(creating, context.signal).catch((error) => {
            // The host keeps creating after the abort. A session that lands now is in no index, so it is removed; when the
            // app hides its sessions and that removal fails, it is archived instead, so the root does not stay visible.
            if (context.signal.aborted)
              void creating.then(
                (late) =>
                  port.remove(late.id).catch(async (removeError) => {
                    logError("session.late_remove_failed", { requestID, app, sessionID: late.id, error: describeError(removeError) })
                    if (hidden) await archive(late.id)
                  }),
                () => {},
              )
            throw error
          })
        }
        let created: { id: string }
        try {
          created = await makeChild(parentID)
        } catch (error) {
          // The anchor was deleted in OpenCode: forget its record, make one anchor and retry the child once (never more).
          if (!(error instanceof MissingParentError) || affinity === undefined || scope === undefined || parentID === undefined) throw error
          logWarn("affinity.anchor_recreated", { requestID, app, previous: parentID })
          parentID = await raceAbort(affinity.replace(app, cache.scope, scope, parentID, maxAnchors, makeAnchor), context.signal)
          created = await makeChild(parentID)
        }
        sessionID = String(created.id)
        sessions.register({ sessionID, app, requestID, request, collector, prelude })
        if (debugEnabled()) logDebug("session.created", { requestID, app, sessionID })

        context.signal.addEventListener("abort", onAbort, { once: true })
        if (context.signal.aborted) return onAbort()
        // #751: archived before the prompt, after ownership exists (registered, and `onAbort` wired), and raced with the request
        // signal: a client that leaves while the host stalls settles here, and `finally` then interrupts and releases the session
        // like any other run that never prompted.
        if (hidden) await raceAbort(archive(sessionID), context.signal)

        // The history id is known from here on: tell the front-end before the first event.
        try {
          context.onRecord?.(sessionID, directory)
        } catch (error) {
          logError("request.on_record_failed", { requestID, app, error: describeError(error) })
        }
        if (cache.affinity === "anchor") {
          try {
            context.onAffinity?.(parentID === undefined ? "none" : "anchor")
          } catch (error) {
            logError("request.on_affinity_failed", { requestID, app, error: describeError(error) })
          }
        }

        // 4. Prompt concurrently; events stream through the collector while it runs.
        if (context.signal.aborted) return onAbort()
        const owned = collector
        promptStarted = true
        context.onPrompted?.()
        void port.prompt({ sessionID, text: renderTranscript(request), files: images }).catch((error) => {
          logError("session.prompt_failed", { requestID, app, model: request.model, error: describeError(error) })
          if (owned.terminal) return
          owned.push({ type: "session.execution.failed", error: { type: "prompt_failed", message: "Could not start the model session" } })
        })

        watchSilence(owned, sessionID, Date.now())
        for await (const event of collector.events()) {
          if (firstEvent) {
            firstEvent = false
            if (debugEnabled()) logDebug("model.first_event", { requestID, app, type: event.type })
          }
          yield note(event)
        }
      } catch (error) {
        if (error instanceof ImageError) yield note(failure(400, error.message, error.code))
        else if (!context.signal.aborted) {
          logError("request.backend_failed", { requestID, app, model: request.model, error: describeError(error) })
          yield note(failure(502, "plugboard session backend failed", "backend_failed"))
        }
      } finally {
        context.signal.removeEventListener("abort", onAbort)
        context.stopAnswer?.removeEventListener("abort", onStopAnswer)
        clearTimeout(settle)
        clearTimeout(drain)
        clearTimeout(silence)
        // A client that left mid-run gets its window (see `disconnectWindow`): the usage is recorded when the host reports it, later.
        // A finish already emitted ends the run for the caller: its usage is charged now, not again later (no double charge).
        const waiting =
          sessionID !== undefined &&
          collector !== undefined &&
          promptStarted &&
          context.signal.aborted &&
          !interruptAtOnce() &&
          !stopFired &&
          finish === undefined &&
          !collector.executionEnded &&
          !collector.turnSettled &&
          !interruptRequested &&
          disconnectWindow() > 0
        if (waiting && collector) settleAfterDisconnect(collector, disconnectWindow())
        // What the host has spent on the run so far: the usage record charges it when the run ends without a finish (timeout).
        else if (collector?.spent) context.onRunUsage?.(collector.spent)
        if (sessionID && collector) {
          // The response may be over (consumer left early, error, timeout, a failed step) while the
          // host keeps running the session: interrupt unless it reported the end of the execution
          // or the step ended plainly (the runner stops by itself), and only if no interrupt went
          // out yet (the tool-calls path asked at the step end already).
          if (!collector.terminal) collector.cancel()
          if (!waiting && !collector.executionEnded && !collector.turnSettled && !interruptRequested) interrupt()
          // The response ends here, the host execution may not have: the guard is kept until it does.
          if (promptStarted) sessions.retire(sessionID, { timeoutMs: CLEANUP_TIMEOUT_MS, onTimeout: interrupt })
          else sessions.release(sessionID)
        }
        const opencodeToolCalls = collector?.opencodeCallCount ?? 0
        if (opencodeToolCalls > 0 && context.onOpencodeTools) {
          try {
            context.onOpencodeTools(opencodeToolCalls)
          } catch (error) {
            logError("request.on_opencode_tools_failed", { requestID, app, error: describeError(error) })
          }
        }
        // A turn that stopped with nothing in it is kept as a session for inspection: the session id finds it.
        if (outcome === "finish:stop" && !produced) logWarn("answer.empty", { requestID, app, model: request.model, sessionID, tools: request.tools.length })
        if (debugEnabled())
          logDebug("model.finished", {
            requestID,
            app,
            outcome,
            finish: finish?.reason,
            inputTokens: finish?.usage?.inputTokens,
            outputTokens: finish?.usage?.outputTokens,
            durationMs: Date.now() - startedAt,
          })
        logRequest("request.finished", { requestID, app, model: request.model, durationMs: Date.now() - startedAt, outcome })
      }
    },
  }
}
