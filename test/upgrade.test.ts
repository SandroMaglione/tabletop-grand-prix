/**
 * What an earlier build kept still loads: `test/replays/saves.json` was written by
 * `scripts/record-saves.ts` on the build named in its `recordedOn`. Every lap in it must
 * drive again to the same time, splits and ghost, bit for bit (the leaderboard's server
 * files runs by that drive, and a ghost is that drive on the player's device), and every key
 * the page saved must read back through this build's save services as what was saved. The
 * race snapshot in it (the runtime's own save, which the page does not keep) must restore as
 * the race it was and play on the same.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { Effect, Layer } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import { Bests, boardsLayer, Outbox, Rivals } from "../src/host/boards.ts"
import { Profile, layer as profileLayer } from "../src/host/profile.ts"
import { Settings, layer as settingsLayer } from "../src/host/settings.ts"
import { botInput } from "../src/sim/bot.ts"
import { Car, Game, Input, Lap, Obstacles, ReadView, SteeringMode, makeRuntime, update } from "../src/sim/game.ts"
import type { DriveIntent } from "../src/sim/game.ts"
import { replayFromText, rulesVersion, runReplay, trackById } from "../src/sim/index.ts"
import type { Steering } from "../src/sim/index.ts"
import { fingerprint } from "./fingerprint.ts"

interface Recorded {
  readonly rules: number
  readonly recordedOn: string
  readonly laps: ReadonlyArray<{
    readonly name: string
    readonly track: string
    readonly steering: Steering
    readonly replay: string
    readonly run: { readonly timeMs: number; readonly splitsMs: ReadonlyArray<number>; readonly ticks: number; readonly poses: string }
    readonly server: { readonly timeMs: number; readonly splitsMs: ReadonlyArray<number>; readonly poses: number }
  }>
  readonly store: Readonly<Record<string, string>>
  readonly race: { readonly track: string; readonly steering: Steering; readonly snapshot: unknown; readonly atSave: unknown; readonly after1500: unknown }
}

const recorded = JSON.parse(readFileSync(new URL("./replays/saves.json", import.meta.url), "utf8")) as Recorded

/** The lap a replay drives to now, in the fixture's terms. */
const driveAgain = (replay: string) => {
  const bytes = replayFromText(replay)
  assert.ok(bytes !== null, "the kept replay is not text")
  const run = runReplay(bytes)
  const server = runReplay(bytes, { ghost: false })
  assert.ok(run.ok, run.ok ? "" : `no longer drives: ${run.fault}`)
  assert.ok(server.ok, server.ok ? "" : `the server no longer drives it: ${server.fault}`)
  return {
    run: { timeMs: run.timeMs, splitsMs: run.splitsMs, ticks: run.ticks, poses: fingerprint(run.poses) },
    server: { timeMs: server.timeMs, splitsMs: server.splitsMs, poses: server.poses.length }
  }
}

test(`laps recorded on ${recorded.recordedOn} drive again to the same time, splits and ghost`, () => {
  assert.equal(recorded.rules, rulesVersion, "the rules moved since the saves were recorded: they are filed under another board now")
  assert.ok(recorded.laps.length >= 4)
  for (const lap of recorded.laps) {
    const again = driveAgain(lap.replay)
    assert.deepEqual(again.run, lap.run, lap.name)
    assert.deepEqual(again.server, lap.server, lap.name)
  }
})

test(`what the page saved on ${recorded.recordedOn} loads as it was, and its laps drive the same`, async () => {
  const lap = (at: number) => {
    const found = recorded.laps[at === -1 ? recorded.laps.length - 1 : at]
    assert.ok(found !== undefined)
    return found
  }
  const [best, rival, waiting] = [lap(0), lap(1), lap(-1)]
  const loaded = await Effect.runPromise(
    Effect.gen(function*() {
      const store = yield* KeyValueStore.KeyValueStore
      for (const [key, value] of Object.entries(recorded.store)) yield* store.set(key, value).pipe(Effect.orDie)
      return yield* Effect.gen(function*() {
        const settings = yield* Settings
        return {
          settings: yield* settings.saved,
          fresh: settings.fresh,
          profile: yield* (yield* Profile).saved,
          best: yield* Bests.use((bests) => bests.get(best.track, rulesVersion)),
          rival: yield* Rivals.use((rivals) => rivals.get(rival.track, rulesVersion)),
          waiting: yield* Outbox.use((outbox) => outbox.get(waiting.track, rulesVersion)),
          // Nothing was set aside as unreadable.
          keys: [...(yield* store.keys.pipe(Effect.orDie))].sort()
        }
      }).pipe(Effect.provide(Layer.mergeAll(settingsLayer, profileLayer, boardsLayer)))
    }).pipe(Effect.provide(KeyValueStore.layerMemory))
  )
  assert.deepEqual(loaded.keys, Object.keys(recorded.store).sort())
  assert.deepEqual(loaded.settings, { version: 6, muted: true, track: best.track, board: false, signup: false })
  assert.equal(loaded.fresh, false)
  assert.deepEqual(loaded.profile, { version: 1, identity: { id: "p-recorded", name: "Lap Hound", secret: "s-recorded" }, asked: true })
  assert.deepEqual(loaded.best, { version: 1, replay: best.replay, timeMs: best.run.timeMs, splitsMs: best.run.splitsMs, steering: best.steering })
  assert.deepEqual(loaded.rival, {
    version: 2,
    choice: { kind: "sectors", runs: [null, "r-9", null] },
    order: 1,
    picked: ["r-3", "r-9"],
    run: { runId: "r-9", name: "Wren", timeMs: Math.floor(rival.run.timeMs), steering: rival.steering, replay: rival.replay }
  })
  assert.deepEqual(loaded.waiting, { version: 1, replay: waiting.replay, timeMs: waiting.run.timeMs })
  // The best lap is the player's own ghost, the rival's run theirs, and the waiting run is what the server will drive.
  assert.ok(loaded.best !== null && loaded.rival.run !== null && loaded.waiting !== null)
  assert.deepEqual(driveAgain(loaded.best.replay), { run: best.run, server: best.server })
  assert.deepEqual(driveAgain(loaded.rival.run.replay), { run: rival.run, server: rival.server })
  assert.deepEqual(driveAgain(loaded.waiting.replay), { run: waiting.run, server: waiting.server })
})

const Saved = Game.Inspector(
  "Race/Saved",
  {
    resources: {
      input: Game.System.readResource(Input),
      steering: Game.System.readResource(SteeringMode),
      car: Game.System.readResource(Car),
      lap: Game.System.readResource(Lap),
      obstacles: Game.System.readResource(Obstacles)
    }
  },
  ({ resources }) => ({ input: resources.input.get(), steering: resources.steering.get(), car: resources.car.get(), lap: resources.lap.get(), obstacles: resources.obstacles.get() })
)

test(`a race snapshot taken on ${recorded.recordedOn} restores as the race it was, and plays on the same`, () => {
  const { race } = recorded
  const entry = trackById(race.track)
  assert.ok(entry !== undefined)
  let asked: DriveIntent = { input: { throttle: 0, brake: 0, steer: 0, aim: null, restart: false }, steering: race.steering }
  // A fresh runtime steered the other way, standing on the line.
  const runtime = makeRuntime(entry.data, "car", { snapshot: () => asked })
  const restored = runtime.restore(race.snapshot)
  assert.ok(restored.ok, JSON.stringify(restored))
  // Compared as JSON, as it was recorded.
  const seen = (): unknown => JSON.parse(JSON.stringify({ saved: runtime.inspect(Saved), view: runtime.inspect(ReadView) }))
  assert.deepEqual(seen(), race.atSave)
  for (let i = 0; i < 1500; i++) {
    asked = { input: botInput(runtime.inspect(ReadView), entry.data), steering: race.steering }
    assert.ok(runtime.tick(update).ok)
  }
  assert.deepEqual(seen(), race.after1500)
})
