/**
 * Record what this build keeps on a device and on the leaderboard, so a later build can be
 * shown to load it: `test/replays/saves.json`, which `test/upgrade.test.ts` restores.
 *
 *   node scripts/record-saves.ts
 *
 * Run it on the build whose saves must keep working, before changing what drives the car
 * (a Ritmo upgrade, say), never after: what it writes is the old build's word. It holds:
 *
 * - laps the bot drove on every track with both steerings, one of them knocked about by
 *   noise so it hits walls and props, each as replay text with what driving it again gave
 *   (time, splits, and a fingerprint of every ghost pose), with and without the ghost;
 * - every key the page's save services wrote for a visit that set each of them (settings,
 *   name, best lap, rival with its run, the run waiting to be sent), as the raw strings;
 * - a snapshot of the race in the middle of a lap (props shoved, a split on the clock), with
 *   what the race held when it was taken and after the bot drove on from it. The page keeps
 *   no snapshot between visits; this is the runtime's own save format, kept to show it.
 */
import { writeFileSync } from "node:fs"
import { Effect, Layer } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import { Bests, boardsLayer, Outbox, Rivals } from "../src/host/boards.ts"
import { Profile, layer as profileLayer } from "../src/host/profile.ts"
import { Settings, layer as settingsLayer } from "../src/host/settings.ts"
import { botInput } from "../src/sim/bot.ts"
import { Car, Game, Input, Lap, Obstacles, ReadView, SteeringMode, makeRuntime, update } from "../src/sim/game.ts"
import type { DriveIntent } from "../src/sim/game.ts"
import { createRecorder, createSession, quantise, replayFromText, replayToText, rulesVersion, runReplay, tracks } from "../src/sim/index.ts"
import type { DriveInput, Steering, TrackEntry } from "../src/sim/index.ts"
import { fingerprint } from "../test/fingerprint.ts"

/** The bot drives one lap the way the page records one; `noise` (0 to 1) shakes its steering and throttle, the same every run. */
const drive = (entry: TrackEntry, steering: Steering, noise: number): string | null => {
  const session = createSession(entry.data, steering)
  const recorder = createRecorder()
  let seed = 0x2545f491
  const next = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000 - 0.5
  }
  let timeMs: number | null = null
  for (let tick = 0; tick < 120 * 120 && timeMs === null; tick++) {
    const bot = botInput(session.view(), entry.data)
    const asked: DriveInput = noise === 0 ? bot : { ...bot, steer: Math.max(-1, Math.min(1, bot.steer + next() * 2 * noise)), throttle: Math.max(0, Math.min(1, bot.throttle + next() * noise)) }
    const input = quantise(asked)
    session.tick(input)
    recorder.push(input, session.view().lap.phase !== "ready")
    for (const event of session.drainEvents()) {
      if (event.kind === "finish") timeMs = event.timeMs
      if (event.kind === "reset") return null
    }
  }
  const bytes = recorder.take(entry.id, steering)
  return timeMs === null || bytes === null ? null : replayToText(bytes)
}

interface RecordedLap {
  readonly name: string
  readonly track: string
  readonly steering: Steering
  readonly replay: string
  /** What driving it again for a ghost gave. */
  readonly run: { readonly timeMs: number; readonly splitsMs: ReadonlyArray<number>; readonly ticks: number; readonly poses: string }
  /** What the server's drive (`ghost: false`) gave. */
  readonly server: { readonly timeMs: number; readonly splitsMs: ReadonlyArray<number>; readonly poses: number }
}

const laps: Array<RecordedLap> = []
for (const entry of tracks) {
  for (const steering of ["car", "screen"] as const) {
    for (const noise of [0, 0.35]) {
      const replay = drive(entry, steering, noise)
      if (replay === null) {
        console.log(`${entry.id} ${steering} noise ${noise}: no lap, left out`)
        continue
      }
      const bytes = replayFromText(replay)
      if (bytes === null) throw new Error(`${entry.id} ${steering}: the replay is not text`)
      const run = runReplay(bytes)
      const server = runReplay(bytes, { ghost: false })
      if (!run.ok || !server.ok) throw new Error(`${entry.id} ${steering}: the lap does not drive again`)
      const name = `${entry.id} ${steering}${noise === 0 ? "" : " noisy"}`
      laps.push({
        name,
        track: entry.id,
        steering,
        replay,
        run: { timeMs: run.timeMs, splitsMs: run.splitsMs, ticks: run.ticks, poses: fingerprint(run.poses) },
        server: { timeMs: server.timeMs, splitsMs: server.splitsMs, poses: server.poses.length }
      })
      console.log(`${name}: ${(run.timeMs / 1000).toFixed(3)} s`)
    }
  }
}

const [best, rival, waiting] = [laps[0], laps[1], laps[laps.length - 1]]
if (best === undefined || rival === undefined || waiting === undefined) throw new Error("no laps")

const store = await Effect.runPromise(
  Effect.gen(function*() {
    yield* (yield* Settings).change({ muted: true, track: best.track, board: false, signup: false })
    yield* (yield* Profile).setIdentity({ id: "p-recorded", name: "Lap Hound", secret: "s-recorded" })
    yield* Bests.use((bests) => bests.set(best.track, rulesVersion, { version: 1, replay: best.replay, timeMs: best.run.timeMs, splitsMs: best.run.splitsMs, steering: best.steering }))
    yield* Rivals.use((rivals) =>
      rivals.set(rival.track, rulesVersion, {
        version: 2,
        choice: { kind: "sectors", runs: [null, "r-9", null] },
        order: 1,
        picked: ["r-3", "r-9"],
        run: { runId: "r-9", name: "Wren", timeMs: Math.floor(rival.run.timeMs), steering: rival.steering, replay: rival.replay }
      })
    )
    yield* Outbox.use((outbox) => outbox.put(waiting.track, rulesVersion, { version: 1, replay: waiting.replay, timeMs: waiting.run.timeMs }))
    // Every key the visit wrote, as the page's IndexedDB would hold it.
    const kept = yield* KeyValueStore.KeyValueStore
    const keys = [...(yield* kept.keys.pipe(Effect.orDie))].sort()
    const entries: Array<[string, string]> = []
    for (const key of keys) entries.push([key, (yield* kept.get(key).pipe(Effect.orDie)) ?? ""])
    return Object.fromEntries(entries)
  }).pipe(Effect.provide(Layer.mergeAll(settingsLayer, profileLayer, boardsLayer).pipe(Layer.provideMerge(KeyValueStore.layerMemory))))
)

/** Everything a snapshot keeps, and what the page sees, as JSON gives it back. */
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
const entry = tracks[0]
if (entry === undefined) throw new Error("no track")
let asked: DriveIntent = { input: { throttle: 0, brake: 0, steer: 0, aim: null, restart: false }, steering: "screen" }
const runtime = makeRuntime(entry.data, "screen", { snapshot: () => asked })
const tick = (input: DriveInput): void => {
  asked = { input, steering: "screen" }
  if (!runtime.tick(update).ok) throw new Error("the race failed")
}
const seen = () => JSON.parse(JSON.stringify({ saved: runtime.inspect(Saved), view: runtime.inspect(ReadView) }))
// As `test/save.test.ts`: off the line with the wheel held over until a prop is shoved, then the bot until a split is on the clock.
for (let i = 0; i < 3000 && runtime.inspect(Saved).obstacles.props.every((prop) => !prop.awake); i++) tick({ throttle: 1, brake: 0, steer: 0, aim: { x: -1, z: -0.4 }, restart: false })
for (let i = 0; i < 10000; i++) {
  const lap = runtime.inspect(Saved).lap
  if (lap._tag === "running" && lap.splitsMs.length >= 1) break
  tick(botInput(runtime.inspect(ReadView), entry.data))
}
for (let i = 0; i < 40; i++) tick(botInput(runtime.inspect(ReadView), entry.data))
const snapshot = runtime.snapshot()
if (!snapshot.ok) throw new Error(`no snapshot: ${JSON.stringify(snapshot.error)}`)
const atSave = seen()
for (let i = 0; i < 1500; i++) tick(botInput(runtime.inspect(ReadView), entry.data))
const race = { track: entry.id, steering: "screen", snapshot: JSON.parse(JSON.stringify(snapshot.value)), atSave, after1500: seen() }

writeFileSync(
  "test/replays/saves.json",
  `${JSON.stringify({ rules: rulesVersion, recordedOn: process.argv[2] ?? "this build", laps, store, race }, null, 2)}\n`
)
console.log(`${laps.length} laps, ${Object.keys(store).length} saved keys and a race snapshot, rules ${rulesVersion}`)
