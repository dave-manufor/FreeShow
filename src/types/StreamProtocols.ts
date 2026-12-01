import type { RtmpData, RtmpDestination } from "./Output"

// Pure helpers shared by electron and the frontend for the output encoder's destinations.

export type StreamProtocol = "rtmp" | "srt" | "file"

export const SRT_DEFAULT_LATENCY_MS = 120
export const SRT_MIN_LATENCY_MS = 20
export const SRT_MAX_LATENCY_MS = 2000
// SRT's AES passphrase length limits (libsrt rejects anything outside this range)
export const SRT_PASSPHRASE_MIN = 10
export const SRT_PASSPHRASE_MAX = 79
// 7 MPEG-TS packets of 188 bytes: the largest payload that fits a standard 1500-byte MTU
const SRT_TS_PAYLOAD_SIZE = 1316

// a malformed %-escape in a user-typed URL must not throw
function queryKey(pair: string): string {
    const key = pair.split("=")[0]
    try {
        return decodeURIComponent(key).toLowerCase()
    } catch {
        return key.toLowerCase()
    }
}

export function destinationProtocol(destination: Pick<RtmpDestination, "url" | "file" | "protocol">): StreamProtocol {
    if (destination.file) return "file"
    if (destination.protocol) return destination.protocol
    return /^srt:\/\//i.test(destination.url.trim()) ? "srt" : "rtmp"
}

export function isSrtDestination(destination: RtmpDestination): boolean {
    return destinationProtocol(destination) === "srt"
}

/** SRT destinations act like an NDI output: live whenever the stream output is on, no start button. */
export function activeSrtDestinations(rtmpData: RtmpData | undefined): RtmpDestination[] {
    return (rtmpData?.destinations || []).filter((d) => d.enabled && d.url && isSrtDestination(d))
}

/** RTMP destinations only go live while the user has started streaming. */
export function activeRtmpDestinations(rtmpData: RtmpData | undefined): RtmpDestination[] {
    if (!rtmpData?.streaming) return []
    return (rtmpData.destinations || []).filter((d) => d.enabled && d.url && !isSrtDestination(d))
}

/** Whether a stream output (output.rtmp) should be encoding at all. */
export function isEncodeActive(rtmpEnabled: boolean | undefined, rtmpData: RtmpData | undefined): boolean {
    if (!rtmpEnabled) return false
    return activeRtmpDestinations(rtmpData).length > 0 || activeSrtDestinations(rtmpData).length > 0
}

export function clampSrtLatency(ms: number | undefined): number {
    const value = Number(ms)
    if (!Number.isFinite(value)) return SRT_DEFAULT_LATENCY_MS
    return Math.min(SRT_MAX_LATENCY_MS, Math.max(SRT_MIN_LATENCY_MS, Math.round(value)))
}

/** Returns a user-facing problem with an SRT destination, or null when it is usable. */
export function validateSrtDestination(destination: RtmpDestination): string | null {
    let parsed: URL
    try {
        parsed = new URL(destination.url.trim())
    } catch {
        return "Invalid SRT address, use srt://host:port"
    }
    if (parsed.protocol !== "srt:") return "Invalid SRT address, use srt://host:port"
    if (!parsed.hostname) return "The SRT address needs a host, e.g. srt://192.168.1.20:9000"
    const port = Number(parsed.port)
    if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) return "The SRT address needs a port, e.g. srt://192.168.1.20:9000"

    const passphrase = destination.srt?.passphrase || ""
    if (passphrase && (passphrase.length < SRT_PASSPHRASE_MIN || passphrase.length > SRT_PASSPHRASE_MAX)) return `The passphrase must be ${SRT_PASSPHRASE_MIN}-${SRT_PASSPHRASE_MAX} characters`
    return null
}

/**
 * The URL ffmpeg's libsrt protocol is given. Options the user already put in the query are kept as is;
 * only missing ones are added. Note ffmpeg's SRT `latency` is in MICROseconds (ffmpeg -h protocol=srt).
 */
export function buildSrtUrl(destination: RtmpDestination): string {
    const raw = destination.url.trim()
    const queryStart = raw.indexOf("?")
    const base = queryStart >= 0 ? raw.slice(0, queryStart) : raw
    const query = queryStart >= 0 ? raw.slice(queryStart + 1) : ""

    const existing = new Set(query.split("&").filter(Boolean).map(queryKey))

    const added: string[] = []
    const add = (key: string, value: string | number) => {
        if (existing.has(key)) return
        // encodeURIComponent, not URLSearchParams: ffmpeg decodes "+" in streamid/passphrase as a space
        added.push(`${key}=${encodeURIComponent(String(value))}`)
    }

    add("mode", "caller")
    add("pkt_size", SRT_TS_PAYLOAD_SIZE)
    add("latency", clampSrtLatency(destination.srt?.latencyMs ?? SRT_DEFAULT_LATENCY_MS) * 1000)
    if (destination.srt?.passphrase) add("passphrase", destination.srt.passphrase)
    if (destination.srt?.streamId) add("streamid", destination.srt.streamId)

    const parts = [query, ...added].filter(Boolean)
    return parts.length ? `${base}?${parts.join("&")}` : base
}

const SECRET_PARAMS = new Set(["passphrase", "streamid"])

/** For logs: hides SRT secrets and RTMP stream keys. */
export function redactUrl(url: string): string {
    const queryStart = url.indexOf("?")
    if (queryStart < 0) return url
    const query = url
        .slice(queryStart + 1)
        .split("&")
        .map((pair) => (SECRET_PARAMS.has(queryKey(pair)) ? `${pair.split("=")[0]}=***` : pair))
        .join("&")
    return `${url.slice(0, queryStart)}?${query}`
}
