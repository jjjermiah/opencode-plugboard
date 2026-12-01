import { describe, expect, test } from "bun:test"
import { parseOptions } from "../../src/config.js"

const KEY = "sk-plug-bot-test-key-0123456789"

describe("option sessions.hideFromList (#337)", () => {
  test("off by default: no hideFromList flag on the global sessions or any app", () => {
    const options = parseOptions({ keys: { bot: KEY } })
    expect(options.sessions.hideFromList).toBeUndefined()
    expect(options.apps.bot).toBeUndefined()
  })

  test("global true is parsed and keeps the pruning fields", () => {
    const options = parseOptions({ keys: { bot: KEY }, sessions: { hideFromList: true, maxSessions: 50 } })
    expect(options.sessions).toEqual({ maxSessions: 50, maxAgeDays: 30, hideFromList: true })
  })

  test("global must be a boolean", () => {
    expect(() => parseOptions({ keys: { bot: KEY }, sessions: { hideFromList: "yes" } })).toThrow(/`sessions\.hideFromList` must be a boolean/)
  })

  test("apps.<name>.sessions.hideFromList is parsed, and an app with only it still gets a policy", () => {
    const options = parseOptions({ keys: { bot: KEY }, apps: { bot: { sessions: { hideFromList: true } } } })
    expect(options.apps.bot?.sessions).toEqual({ hideFromList: true })
  })

  test("an explicit false on the app is kept, so it can override a global true", () => {
    const options = parseOptions({ keys: { bot: KEY }, sessions: { hideFromList: true }, apps: { bot: { sessions: { hideFromList: false } } } })
    expect(options.apps.bot?.sessions?.hideFromList).toBe(false)
    expect(options.sessions.hideFromList).toBe(true)
  })

  test("the app's hideFromList must be a boolean and names the app in the error", () => {
    expect(() => parseOptions({ keys: { bot: KEY }, apps: { bot: { sessions: { hideFromList: 1 } } } })).toThrow(/apps\.bot\.sessions\.hideFromList` must be a boolean/)
  })

  test("unknown keys under sessions still fail, and the list names hideFromList", () => {
    expect(() => parseOptions({ keys: { bot: KEY }, sessions: { hiden: true } })).toThrow(/known: maxSessions, maxAgeDays, hideFromList/)
  })

  test("hideFromList with a per-user promptCache anchor is accepted: each end user's requests stay under that user's anchor", () => {
    const options = parseOptions({ keys: { bot: KEY }, sessions: { hideFromList: true }, promptCache: { affinity: "anchor", scope: "user" } })
    expect(options.promptCache).toEqual({ affinity: "anchor", scope: "user" })
    expect(options.sessions.hideFromList).toBe(true)
  })

  test("hideFromList with an app-scope promptCache anchor is accepted: the anchor is the cache key", () => {
    const options = parseOptions({ keys: { bot: KEY }, sessions: { hideFromList: true }, promptCache: { affinity: "anchor", scope: "app" } })
    expect(options.promptCache).toEqual({ affinity: "anchor", scope: "app" })
  })

  test("a named app keeps hideFromList and its own per-user anchor", () => {
    const options = parseOptions({ keys: { bot: KEY }, sessions: { hideFromList: true }, apps: { bot: { promptCache: { affinity: "anchor", scope: "user" } } } })
    expect(options.sessions.hideFromList).toBe(true)
    expect(options.apps.bot?.promptCache).toEqual({ affinity: "anchor", scope: "user" })
  })

  test("the keyless default app keeps hideFromList and a per-user anchor", () => {
    const options = parseOptions({ sessions: { hideFromList: true }, promptCache: { affinity: "anchor", scope: "user" } })
    expect(options.sessions.hideFromList).toBe(true)
    expect(options.promptCache).toEqual({ affinity: "anchor", scope: "user" })
  })

  test("an app can turn hideFromList off and still set a per-user promptCache anchor", () => {
    const options = parseOptions({
      keys: { bot: KEY },
      sessions: { hideFromList: true },
      apps: { bot: { sessions: { hideFromList: false }, promptCache: { affinity: "anchor", scope: "user" } } },
    })
    expect(options.apps.bot?.promptCache).toEqual({ affinity: "anchor", scope: "user" })
  })
})
