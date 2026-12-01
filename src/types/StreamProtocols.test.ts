import { describe, expect, it } from "vitest"
import type { RtmpDestination } from "./Output"
import { activeRtmpDestinations, activeSrtDestinations, buildSrtUrl, clampSrtLatency, destinationProtocol, isEncodeActive, redactUrl, validateSrtDestination } from "./StreamProtocols"

const dest = (url: string, extra: Partial<RtmpDestination> = {}): RtmpDestination => ({ id: url, url, key: "", enabled: true, ...extra })

/** query params of an srt:// url as a map */
function params(url: string): Record<string, string> {
    const query = url.split("?")[1] || ""
    return Object.fromEntries(query.split("&").map((pair) => pair.split("=").map(decodeURIComponent) as [string, string]))
}

describe("destinationProtocol", () => {
    it("infers the protocol from the scheme for configs saved before SRT existed", () => {
        expect(destinationProtocol(dest("rtmp://a.rtmp.youtube.com/live2"))).toBe("rtmp")
        expect(destinationProtocol(dest("rtmps://live-api-s.facebook.com:443/rtmp"))).toBe("rtmp")
        expect(destinationProtocol(dest("  SRT://10.0.0.5:9000"))).toBe("srt")
    })

    it("treats file destinations as files whatever the path looks like", () => {
        expect(destinationProtocol(dest("srt://looks-like-srt.mp4", { file: true }))).toBe("file")
    })

    it("lets an explicit protocol win", () => {
        expect(destinationProtocol(dest("rtmp://x", { protocol: "srt" }))).toBe("srt")
    })
})

describe("active destinations", () => {
    const data = {
        streaming: false,
        destinations: [dest("srt://10.0.0.5:9000"), dest("rtmp://yt/live2"), dest("srt://10.0.0.6:9000", { enabled: false }), dest("")]
    }

    it("runs enabled SRT destinations without the start button", () => {
        expect(activeSrtDestinations(data).map((d) => d.url)).toEqual(["srt://10.0.0.5:9000"])
    })

    it("only runs RTMP destinations while streaming was started", () => {
        expect(activeRtmpDestinations(data)).toEqual([])
        expect(activeRtmpDestinations({ ...data, streaming: true }).map((d) => d.url)).toEqual(["rtmp://yt/live2"])
    })

    it("encodes only for a stream output", () => {
        expect(isEncodeActive(true, data)).toBe(true)
        expect(isEncodeActive(false, data)).toBe(false)
        expect(isEncodeActive(true, { destinations: [dest("rtmp://yt/live2")] })).toBe(false)
    })
})

describe("buildSrtUrl", () => {
    it("adds caller mode, TS-sized packets and latency in microseconds", () => {
        const p = params(buildSrtUrl(dest("srt://192.168.1.20:9000")))
        expect(p.mode).toBe("caller")
        expect(p.pkt_size).toBe("1316")
        expect(p.latency).toBe("120000") // 120 ms default; ffmpeg's libsrt latency is in µs
    })

    it("uses the configured latency, clamped", () => {
        expect(params(buildSrtUrl(dest("srt://h:1", { srt: { latencyMs: 40 } }))).latency).toBe("40000")
        expect(params(buildSrtUrl(dest("srt://h:1", { srt: { latencyMs: 5 } }))).latency).toBe("20000")
        expect(params(buildSrtUrl(dest("srt://h:1", { srt: { latencyMs: 99999 } }))).latency).toBe("2000000")
    })

    it("never overrides options the user typed into the url", () => {
        const url = buildSrtUrl(dest("srt://h:1?mode=rendezvous&latency=500000", { srt: { latencyMs: 40 } }))
        const p = params(url)
        expect(p.mode).toBe("rendezvous")
        expect(p.latency).toBe("500000")
        expect(url.match(/latency=/g)).toHaveLength(1)
    })

    it("percent-encodes the passphrase and stream id (ffmpeg would read + as a space)", () => {
        const url = buildSrtUrl(dest("srt://h:1", { srt: { passphrase: "a b+c&d=1234", streamId: "publish:live/main" } }))
        expect(url).toContain("passphrase=a%20b%2Bc%26d%3D1234")
        expect(url).toContain("streamid=publish%3Alive%2Fmain")
        expect(params(url).passphrase).toBe("a b+c&d=1234")
    })

    it("omits empty secrets", () => {
        const url = buildSrtUrl(dest("srt://h:1", { srt: { passphrase: "", streamId: "" } }))
        expect(url).not.toContain("passphrase")
        expect(url).not.toContain("streamid")
    })
})

describe("validateSrtDestination", () => {
    it("accepts host and port, including IPv6", () => {
        expect(validateSrtDestination(dest("srt://192.168.1.20:9000"))).toBeNull()
        expect(validateSrtDestination(dest("srt://[::1]:9000"))).toBeNull()
        expect(validateSrtDestination(dest("srt://obs-pc.local:9000?latency=50000"))).toBeNull()
    })

    it("needs a port", () => {
        expect(validateSrtDestination(dest("srt://192.168.1.20"))).toMatch(/port/)
    })

    it("rejects garbage", () => {
        expect(validateSrtDestination(dest("srt://"))).not.toBeNull()
        expect(validateSrtDestination(dest("not a url"))).not.toBeNull()
    })

    it("enforces libsrt's passphrase length", () => {
        expect(validateSrtDestination(dest("srt://h:1", { srt: { passphrase: "short" } }))).toMatch(/10-79/)
        expect(validateSrtDestination(dest("srt://h:1", { srt: { passphrase: "x".repeat(80) } }))).toMatch(/10-79/)
        expect(validateSrtDestination(dest("srt://h:1", { srt: { passphrase: "long enough" } }))).toBeNull()
    })
})

describe("redactUrl", () => {
    it("hides srt secrets but keeps the rest readable", () => {
        expect(redactUrl("srt://h:1?mode=caller&passphrase=secret123&streamid=abc&latency=1")).toBe("srt://h:1?mode=caller&passphrase=***&streamid=***&latency=1")
    })

    it("does not throw on a malformed escape", () => {
        expect(redactUrl("srt://h:1?%E0%A4%A=1&passphrase=x")).toBe("srt://h:1?%E0%A4%A=1&passphrase=***")
    })
})

describe("clampSrtLatency", () => {
    it("falls back to the default for nonsense", () => {
        expect(clampSrtLatency(undefined)).toBe(120)
        expect(clampSrtLatency(Number.NaN)).toBe(120)
    })
})
