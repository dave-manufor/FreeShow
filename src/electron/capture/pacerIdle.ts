// NDI still-frame keepalive: the send pacer repeats the last frame at the full rate when nothing changes
// (the GPU path only paints on change), so a still slide costs the same network bandwidth and compression CPU
// as video. With the keepalive on, repeats slow to a few per second once the picture has been still for a moment.
// A real frame is unaffected: it is queued and sent on the normal schedule (see enqueue in senderWorker).

/** how long the picture must be unchanged before repeats slow down; covers transitions and fades */
export const IDLE_AFTER_MS = 1000
/** repeat rate while still: enough for receivers to keep the source live, far below 30/60 */
export const IDLE_KEEPALIVE_FPS = 5

export interface PaceState {
    /** the configured frame interval (1000 / framerate) */
    interval: number
    idleKeepalive: boolean
    /** when the last real (changed) frame was queued; undefined before the first one */
    lastRealAt?: number
}

/** The delay to the next pacer tick. Never shorter than the configured interval (a 1 fps unconnected rate stays). */
export function nextPaceInterval(state: PaceState, now: number): number {
    if (!state.idleKeepalive || state.lastRealAt === undefined) return state.interval
    if (now - state.lastRealAt < IDLE_AFTER_MS) return state.interval
    return Math.max(state.interval, 1000 / IDLE_KEEPALIVE_FPS)
}
