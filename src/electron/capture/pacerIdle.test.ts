import { describe, expect, it } from "vitest"
import { IDLE_AFTER_MS, IDLE_KEEPALIVE_FPS, nextPaceInterval } from "./pacerIdle"

const FPS30 = 1000 / 30
const KEEPALIVE = 1000 / IDLE_KEEPALIVE_FPS

describe("nextPaceInterval", () => {
    it("keeps the full rate when the keepalive is off", () => {
        expect(nextPaceInterval({ interval: FPS30, idleKeepalive: false, lastRealAt: 0 }, 60_000)).toBe(FPS30)
    })

    it("keeps the full rate while frames are changing, including through a transition", () => {
        expect(nextPaceInterval({ interval: FPS30, idleKeepalive: true, lastRealAt: 10_000 }, 10_000)).toBe(FPS30)
        expect(nextPaceInterval({ interval: FPS30, idleKeepalive: true, lastRealAt: 10_000 }, 10_000 + IDLE_AFTER_MS - 1)).toBe(FPS30)
    })

    it("slows repeats to the keepalive rate once the picture has been still", () => {
        expect(nextPaceInterval({ interval: FPS30, idleKeepalive: true, lastRealAt: 10_000 }, 10_000 + IDLE_AFTER_MS)).toBe(KEEPALIVE)
        expect(nextPaceInterval({ interval: 1000 / 60, idleKeepalive: true, lastRealAt: 0 }, 60_000)).toBe(KEEPALIVE)
    })

    it("returns to the full rate as soon as a real frame arrives", () => {
        const still = { interval: FPS30, idleKeepalive: true, lastRealAt: 0 }
        expect(nextPaceInterval(still, 60_000)).toBe(KEEPALIVE)
        expect(nextPaceInterval({ ...still, lastRealAt: 60_000 }, 60_000)).toBe(FPS30)
    })

    it("never speeds up a rate that is already slower (1 fps with no receivers)", () => {
        expect(nextPaceInterval({ interval: 1000, idleKeepalive: true, lastRealAt: 0 }, 60_000)).toBe(1000)
    })

    it("does not idle before the first real frame", () => {
        expect(nextPaceInterval({ interval: FPS30, idleKeepalive: true }, 60_000)).toBe(FPS30)
    })
})
