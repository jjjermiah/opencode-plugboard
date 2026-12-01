/**
 * `sessions.hideFromList` (#337, #751): a request session is a root (no `parentID`) archived right after it is created, so
 * OpenCode's lists keep it out of view and the host never treats it as a subagent. OpenCode reports a settled subagent to
 * its parent and wakes it; a root has no parent to report to. An app that also sets `promptCache` affinity `anchor` keeps
 * its parented children, because the cache key is the anchor: that anchor and the child are archived, and that case still
 * wakes the anchor. Checked on the fake host's `parentID` and `archived`; the live session list is checked in the PR.
 */
import { describe, expect, test } from "bun:test"
import type { AppPolicy, PromptCache } from "../../src/config.js"
import type { CallContext, PlugEvent } from "../../src/contract.js"
import { createAffinity } from "../../src/session/affinity.js"
import { createSessionCaller } from "../../src/session/caller.js"
import { MissingParentError } from "../../src/session/host.js"
import { recordSession, sweepSessions } from "../../src/session/prune.js"
import { createSessionStore } from "../../src/session/state.js"
import { plugRequest, gate, until } from "../support/fixtures.js"
import { captureLogs } from "../support/logs.js"
import { bus, FakeHistoryPort, FakeSessionPort } from "../support/session.js"
import { FakeStorage } from "../support/usage.js"

const logs = captureLogs()
const PARENT = "plugboard: bot"
const APP_RECORD = "affinity/bot/anchor/app/"
const ANCHOR_CACHE: PromptCache = { affinity: "anchor", scope: "app" }

interface Setup {
  readonly hideFromList?: boolean
  readonly apps?: Record<string, AppPolicy>
  readonly promptCache?: PromptCache
  readonly storage?: FakeStorage
}

function setup(options: Setup = {}) {
  const port = new FakeSessionPort()
  const sessions = createSessionStore()
  const storage = options.storage ?? new FakeStorage()
  const caller = createSessionCaller({
    port,
    sessions,
    maxTools: 2,
    affinity: createAffinity({ storage }),
    hideFromList: options.hideFromList,
    apps: options.apps,
    promptCache: options.promptCache,
  })
  port.script.prompt = async (input) => {
    queueMicrotask(() => [bus(input.sessionID).textDelta("Hi"), bus(input.sessionID).stepEnded("stop"), bus(input.sessionID).executionSucceeded()].forEach((event) => sessions.dispatch(event)))
  }
  return { port, sessions, caller, storage }
}

async function drain(stream: AsyncIterable<PlugEvent>): Promise<PlugEvent[]> {
  const out: PlugEvent[] = []
  for await (const event of stream) out.push(event)
  return out
}

const context = (extra: Partial<CallContext> = {}): CallContext => ({ app: "bot", signal: new AbortController().signal, ...extra })
const parents = (port: FakeSessionPort) => port.created.filter((created) => created.title === PARENT)
const children = (port: FakeSessionPort) => port.created.filter((created) => created.title !== PARENT)
const hasError = (events: PlugEvent[]) => events.some((event) => event.type === "error")

describe("sessions.hideFromList: archived root request sessions (#751)", () => {
  test("hidden off still creates top-level sessions: no parent, no parentID, nothing archived", async () => {
    const run = setup()
    await drain(run.caller.stream(plugRequest(), context()))
    await drain(run.caller.stream(plugRequest(), context()))
    expect(run.port.created).toHaveLength(2)
    expect(parents(run.port)).toHaveLength(0)
    expect(run.port.created.every((created) => created.parentID === undefined)).toBe(true)
    expect(run.port.archived).toEqual([])
  })

  test("global on: every request is a root with no parentID, archived before its prompt, and no plugboard: <app> exists", async () => {
    const run = setup({ hideFromList: true })
    await drain(run.caller.stream(plugRequest(), context()))
    await drain(run.caller.stream(plugRequest(), context()))
    expect(run.port.created).toHaveLength(2)
    for (const created of run.port.created) expect(created.parentID).toBeUndefined()
    expect(parents(run.port)).toHaveLength(0)
    expect(run.port.archived).toEqual(run.port.created.map((created) => created.id))
    for (const created of run.port.created) {
      const archivedAt = run.port.order.indexOf(`archive ${created.id}`)
      const promptedAt = run.port.order.indexOf(`prompt ${created.id}`)
      expect(archivedAt).toBeGreaterThanOrEqual(0)
      expect(archivedAt).toBeLessThan(promptedAt)
    }
  })

  test("an app's own sessions.hideFromList turns it on while the global option is off", async () => {
    const run = setup({ apps: { bot: { systemMode: "prepend", tools: true, sessions: { hideFromList: true } } } })
    await drain(run.caller.stream(plugRequest(), context()))
    expect(run.port.created[0]!.parentID).toBeUndefined()
    expect(run.port.archived).toEqual([run.port.created[0]!.id])
  })

  test("an app's own sessions.hideFromList: false keeps that app top-level and visible while the global option is on", async () => {
    const run = setup({ hideFromList: true, apps: { bot: { systemMode: "prepend", tools: true, sessions: { hideFromList: false } } } })
    await drain(run.caller.stream(plugRequest(), context()))
    expect(run.port.created[0]!.parentID).toBeUndefined()
    expect(run.port.archived).toEqual([])
  })

  test("an archive failure does not fail the request: the session still runs, warned once per app", async () => {
    const run = setup({ hideFromList: true })
    run.port.script.archive = async (sessionID) => {
      throw new Error(`archive ${sessionID} failed`)
    }
    for (let turn = 0; turn < 3; turn++) expect(hasError(await drain(run.caller.stream(plugRequest(), context())))).toBe(false)
    expect(run.port.prompted).toHaveLength(3)
    expect(run.port.archived).toHaveLength(3)
    expect(logs.of("sessions.archive_failed")).toHaveLength(1)
  })

  test("with promptCache affinity anchor too, the child stays parented, and the anchor and the child are archived", async () => {
    const run = setup({ hideFromList: true, promptCache: ANCHOR_CACHE })
    await drain(run.caller.stream(plugRequest(), context()))
    await drain(run.caller.stream(plugRequest(), context()))
    const [anchor] = parents(run.port)
    expect(parents(run.port)).toHaveLength(1)
    expect(children(run.port)).toHaveLength(2)
    for (const child of children(run.port)) expect(child.parentID).toBe(anchor!.id)
    expect(run.port.archived).toEqual([anchor!.id, ...children(run.port).map((child) => child.id)])
  })

  test("the anchor is recreated once if it was deleted in OpenCode, and the request is retried once", async () => {
    const run = setup({ hideFromList: true, promptCache: ANCHOR_CACHE })
    await drain(run.caller.stream(plugRequest(), context()))
    const stale = parents(run.port)[0]!.id
    run.port.script.create = async (input) => {
      if (input.parentID === stale) throw new MissingParentError()
      return { id: `ses_${run.port.created.length + 1}` }
    }
    const events = await drain(run.caller.stream(plugRequest(), context()))
    run.port.script.create = undefined
    expect(hasError(events)).toBe(false)
    const fresh = parents(run.port)[1]!
    expect(fresh.id).not.toBe(stale)
    expect(run.port.created.at(-1)!.parentID).toBe(fresh.id)
    expect(logs.of("affinity.anchor_recreated")).toHaveLength(1)
    expect(logs.of("affinity.anchor_recreated")[0]!.fields.previous).toBe(stale)
  })

  test("concurrent requests after a parent delete share one replacement: no second parent is made", async () => {
    const run = setup({ hideFromList: true, promptCache: ANCHOR_CACHE })
    await drain(run.caller.stream(plugRequest(), context()))
    const stale = parents(run.port)[0]!.id
    // Both requests read the stale parent before either is refused (the first waits for the second). The second
    // refusal then waits until the replacement is stored, so a `forget` that drops whatever record is there (the old
    // code) would drop the fresh record, and the second request would make another parent.
    let refused = 0
    let next = 0
    const until = async (condition: () => boolean) => {
      for (let spins = 0; spins < 2000 && !condition(); spins++) await new Promise((done) => setImmediate(done))
    }
    run.port.script.create = async (input) => {
      if (input.title === PARENT) return { id: `ses_parent_${++next}` }
      if (input.parentID !== stale) return { id: `ses_child_${++next}` }
      refused++
      if (refused === 1) await until(() => refused >= 2)
      else await until(() => run.storage.values.has(APP_RECORD))
      throw new MissingParentError()
    }
    const [a, b] = await Promise.all([drain(run.caller.stream(plugRequest(), context())), drain(run.caller.stream(plugRequest(), context()))])
    run.port.script.create = undefined
    expect([...a, ...b].some((event) => event.type === "error")).toBe(false)
    expect(refused).toBe(2)
    const fresh = parents(run.port).filter((parent) => parent.id.startsWith("ses_parent_"))
    expect(fresh).toHaveLength(1)
    const recent = run.port.created.slice(-2)
    for (const child of recent) expect(child.parentID).toBe(fresh[0]!.id)
  })

  test("an anchor made by promptCache keeps its title and is left alone; the hidden child under it is archived", async () => {
    const storage = new FakeStorage()
    const before = setup({ promptCache: ANCHOR_CACHE, storage })
    await drain(before.caller.stream(plugRequest(), context()))
    const anchor = before.port.created[0]!
    expect(anchor.title).toBe("plugboard anchor: bot")
    expect(before.port.archived).toEqual([])

    const after = setup({ hideFromList: true, promptCache: ANCHOR_CACHE, storage })
    await drain(after.caller.stream(plugRequest(), context()))
    expect(after.port.created).toHaveLength(1)
    expect(after.port.created[0]!.parentID).toBe(anchor.id)
    expect(after.port.archived).toEqual([after.port.created[0]!.id])
  })

  test("at the prompt-cache anchor cap a hidden request is a root, still archived, and no anchor is made", async () => {
    const storage = new FakeStorage()
    // A stored per-user record from an earlier `scope: user` config fills the cap of 1; the app-scope anchor cannot be made.
    await storage.put("affinity/bot/anchor/user/alice", JSON.stringify({ sessionID: "ses_old" }))
    const run = setup({ hideFromList: true, promptCache: { affinity: "anchor", scope: "app", maxAnchors: 1 }, storage })
    for (let turn = 0; turn < 2; turn++) expect(hasError(await drain(run.caller.stream(plugRequest(), context())))).toBe(false)
    expect(parents(run.port)).toHaveLength(0)
    expect(run.port.created).toHaveLength(2)
    expect(run.port.created.every((created) => created.parentID === undefined)).toBe(true)
    expect(run.port.archived).toEqual(run.port.created.map((created) => created.id))
  })

  test("hideFromList with promptCache off ignores stored anchor records: the request is a root and the records stay", async () => {
    const storage = new FakeStorage()
    await storage.put(APP_RECORD, JSON.stringify({ sessionID: "ses_stale" }))
    const run = setup({ hideFromList: true, promptCache: { affinity: "off", scope: "app", maxAnchors: 1 }, storage })
    expect(hasError(await drain(run.caller.stream(plugRequest(), context())))).toBe(false)
    expect(run.port.created).toHaveLength(1)
    expect(run.port.created[0]!.parentID).toBeUndefined()
    expect(run.port.archived).toEqual([run.port.created[0]!.id])
    expect(storage.values.has(APP_RECORD)).toBe(true)
  })

  test("an abort while the archive is in flight settles: the session is registered, interrupted and never prompted", async () => {
    const run = setup({ hideFromList: true })
    const held = gate()
    run.port.script.archive = () => held.promise
    const controller = new AbortController()
    const drained = drain(run.caller.stream(plugRequest(), context({ signal: controller.signal })))
    await until(() => run.port.archived.length === 1, 1_000, "the archive call")
    const sessionID = run.port.created[0]!.id
    expect(run.sessions.size()).toBe(1)
    controller.abort({ kind: "disconnect" })
    const events = await drained
    expect(held.opened).toBe(false)
    expect(hasError(events)).toBe(false)
    expect(run.port.prompted).toEqual([])
    expect(run.port.interrupted).toEqual([sessionID])
    expect(run.port.removed).toEqual([])
    expect(run.sessions.size()).toBe(0)
    held.open()
  })

  test("a late create that cannot be removed is archived instead, so no visible root is left", async () => {
    const run = setup({ hideFromList: true })
    const created = gate<{ id: string }>()
    let called = false
    run.port.script.create = () => {
      called = true
      return created.promise
    }
    run.port.script.remove = async () => {
      throw new Error("remove failed")
    }
    const controller = new AbortController()
    const drained = drain(run.caller.stream(plugRequest(), context({ signal: controller.signal })))
    await until(() => called, 1_000, "the pending create")
    controller.abort({ kind: "disconnect" })
    expect(hasError(await drained)).toBe(false)
    created.open({ id: "ses_late" })
    await until(() => run.port.archived.includes("ses_late"), 1_000, "the late session archived")
    expect(logs.of("session.late_remove_failed")).toHaveLength(1)
    expect(run.port.removed).toEqual(["ses_late"])
  })

  test("the request still gets its history record, and pruning removes the archived root session", async () => {
    const run = setup({ hideFromList: true })
    const recorded: string[] = []
    await drain(run.caller.stream(plugRequest(), context({ onRecord: (sessionID) => void recorded.push(sessionID) })))
    const session = run.port.created[0]!
    expect(recorded).toEqual([session.id])
    expect(session.parentID).toBeUndefined()
    expect(run.port.archived).toEqual([session.id])

    // Pruning still sees it: its index entry is swept like any other request session.
    const port = new FakeHistoryPort()
    port.sessions.add(session.id)
    await recordSession(port, "bot", session.id, Date.now() - 10 * 86_400_000)
    const swept = await sweepSessions({ port, limits: { maxAgeDays: 1 }, sessions: createSessionStore(), now: Date.now(), signal: new AbortController().signal })
    expect(swept.removed).toBe(1)
    expect(port.removed).toEqual([session.id])
  })
})
