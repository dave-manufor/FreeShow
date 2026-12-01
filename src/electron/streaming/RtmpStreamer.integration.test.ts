import { execFileSync, spawn, type ChildProcess } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { RtmpDestination } from "../../types/Output"
import { buildEncoderCommand, parseAvailableProtocols, type EncoderId } from "./encoderProfiles"

// only encoder resolution is faked; the ffmpeg processes are real
const mocked = vi.hoisted(() => ({ encoder: "x264" as EncoderId }))
vi.mock("./encoderDetection", () => ({
    resolveEncoder: async () => mocked.encoder,
    getRtmpEncoderSetting: () => mocked.encoder
}))
vi.mock("./ffmpegManager", () => ({ resolveFfmpegPath: async () => "ffmpeg" }))

const { RtmpStreamer, setRtmpStatusListener, setRtmpStatsListener, setRtmpNoticeListener, setRtmpResolvers } = await import("./RtmpStreamer")
setRtmpResolvers({ resolveFfmpegPath: async () => "ffmpeg", resolveEncoder: async (enc): Promise<EncoderId> => (enc as EncoderId) || mocked.encoder })

function hasFfmpeg(): boolean {
    try {
        execFileSync("ffmpeg", ["-version"], { stdio: "ignore" })
        return true
    } catch {
        return false
    }
}

const WIDTH = 320
const HEIGHT = 180
const FPS = 15

function bgraFrame(value: number): Buffer {
    return Buffer.alloc(WIDTH * HEIGHT * 4, value)
}

function probe(file: string): any {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" })
    return JSON.parse(out)
}

const describeIfFfmpeg = hasFfmpeg() ? describe : describe.skip

describeIfFfmpeg("RTMP pipeline (real ffmpeg)", () => {
    let tmpDir: string

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "freeshow-rtmp-"))
    })

    const activeFeeds = new Set<NodeJS.Timeout>()
    afterEach(() => {
        for (const interval of activeFeeds) clearInterval(interval)
        activeFeeds.clear()
        RtmpStreamer.stopAll()
        mocked.encoder = "x264"
        setRtmpNoticeListener(() => {})
    })

    function feed(id: string, size = { width: WIDTH, height: HEIGHT }) {
        let i = 0
        const frame = Buffer.alloc(size.width * size.height * 4)
        const interval = setInterval(() => {
            frame.fill((i++ * 8) % 256)
            RtmpStreamer.updateFrame(id, frame, size)
        }, 1000 / FPS)
        activeFeeds.add(interval)
        return interval
    }

    it("encodes raw BGRA into a valid flv stream on stdout", async () => {
        const args = buildEncoderCommand({
            encoderId: "x264",
            inputWidth: WIDTH,
            inputHeight: HEIGHT,
            outputWidth: WIDTH,
            outputHeight: HEIGHT,
            fps: FPS,
            bitrate: 500,
            enableAudio: false
        })

        const ffmpeg = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] })
        const chunks: Buffer[] = []
        ffmpeg.stdout.on("data", (c) => chunks.push(c))

        for (let i = 0; i < FPS; i++) ffmpeg.stdin.write(bgraFrame(i * 8))
        ffmpeg.stdin.end()

        const exitPromise = new Promise((resolve) => ffmpeg.on("exit", resolve))
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 600))])
        ffmpeg.kill()
        await exitPromise

        const output = Buffer.concat(chunks)
        expect(output.length).toBeGreaterThan(0)
        // every FLV stream starts with 'F', 'L', 'V' (0x46, 0x4c, 0x56)
        expect(output[0]).toBe(0x46)
        expect(output.subarray(0, 3).toString("ascii")).toBe("FLV")

        const flvFile = path.join(tmpDir, "encoded.flv")
        fs.writeFileSync(flvFile, output)
        const info = probe(flvFile)
        const video = info.streams.find((s: any) => s.codec_type === "video")
        expect(video.codec_name).toBe("h264")
        expect(video.width).toBe(WIDTH)
        expect(video.height).toBe(HEIGHT)
    }, 15000)

    it("fans one encode out to two destinations without re-encoding", async () => {
        const outA = path.join(tmpDir, "a.flv")
        const outB = path.join(tmpDir, "b.flv")

        await RtmpStreamer.start("test-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264" }, [
            { id: "a", url: outA, key: "", enabled: true },
            { id: "b", url: outB, key: "", enabled: true }
        ])

        // the encoder spawns on the first frame, using its actual dimensions
        const feeding = feed("test-output")
        await new Promise((r) => setTimeout(r, 2400))
        clearInterval(feeding)

        const status = RtmpStreamer.getStatus("test-output")
        expect(status.a?.state).toBe("live")
        expect(status.b?.state).toBe("live")

        RtmpStreamer.stopAll()
        await new Promise((r) => setTimeout(r, 400))

        for (const file of [outA, outB]) {
            expect(fs.existsSync(file), `${file} should exist`).toBe(true)
            const video = probe(file).streams.find((s: any) => s.codec_type === "video")
            expect(video.codec_name).toBe("h264")
            expect(video.width).toBe(WIDTH)
            expect(video.height).toBe(HEIGHT)
        }
    }, 15000)

    it("pushes destination status through the registered listener", async () => {
        const pushes: { outputId: string; states: string[] }[] = []
        setRtmpStatusListener((outputId, destinations) => pushes.push({ outputId, states: Object.values(destinations).map((d) => d.state) }))

        await RtmpStreamer.start("test-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264" }, [{ id: "a", url: path.join(tmpDir, "listener.flv"), key: "", enabled: true }])

        const feeding = feed("test-output")
        await vi.waitFor(() => expect(pushes.some((p) => p.states.includes("live"))).toBe(true), { timeout: 10000, interval: 100 })
        clearInterval(feeding)

        expect(pushes.every((p) => p.outputId === "test-output")).toBe(true)

        setRtmpStatusListener(() => {})
    }, 15000)

    it("recovers to a healthy destination after falling back to software encoding", async () => {
        // vaapi requires Linux and /dev/dri/renderD128 hardware device, which fails on non-Linux / test environments
        // reliably triggering hardware -> software fallback
        mocked.encoder = "vaapi"
        const notices: string[] = []
        setRtmpNoticeListener((message) => notices.push(message))

        const out = path.join(tmpDir, "fallback.flv")
        await RtmpStreamer.start("test-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "vaapi" }, [{ id: "a", url: out, key: "", enabled: true }])

        const feeding = feed("test-output")
        await new Promise((r) => setTimeout(r, 3600))
        clearInterval(feeding)

        expect(notices.some((n) => n.includes("software"))).toBe(true)

        // the destination must end up healthy, not pinned to the informational error
        const status = RtmpStreamer.getStatus("test-output")
        expect(status.a?.state).toBe("live")
        expect(status.a?.error).toBeUndefined()

        RtmpStreamer.stopAll()
        await new Promise((r) => setTimeout(r, 400))

        const video = probe(out).streams.find((s: any) => s.codec_type === "video")
        expect(video.codec_name).toBe("h264")
    }, 20000)

    it("reconnects relays when the encoder respawns, so timestamps do not jump backwards", async () => {
        const out = path.join(tmpDir, "respawn.flv")
        await RtmpStreamer.start("test-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264" }, [{ id: "a", url: out, key: "", enabled: true }])

        let feeding = feed("test-output")
        await new Promise((r) => setTimeout(r, 2300))
        expect(RtmpStreamer.getStatus("test-output").a?.state).toBe("live")
        clearInterval(feeding)

        // a capture size change forces a new encoder, which restarts its mpegts clock at zero
        const bigger = { width: WIDTH * 2, height: HEIGHT * 2 }
        feeding = feed("test-output", bigger)
        await new Promise((r) => setTimeout(r, 300))

        // the relay must be torn down rather than left connected across the timestamp discontinuity
        expect(RtmpStreamer.getStatus("test-output").a?.state).toBe("reconnecting")

        await new Promise((r) => setTimeout(r, 3300))
        clearInterval(feeding)

        // and it must come back on its own
        expect(RtmpStreamer.getStatus("test-output").a?.state).toBe("live")

        RtmpStreamer.stopAll()
        await new Promise((r) => setTimeout(r, 400))

        // the broadcast size is the configured one throughout; the larger capture is scaled down
        const video = probe(out).streams.find((s: any) => s.codec_type === "video")
        expect(video.codec_name).toBe("h264")
        expect(video.width).toBe(WIDTH)
    }, 20000)

    it("drops a frame whose buffer does not match the declared size", async () => {
        await RtmpStreamer.start("test-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264" }, [{ id: "a", url: path.join(tmpDir, "mismatch.flv"), key: "", enabled: true }])

        // a truncated buffer would otherwise desync -f rawvideo and shear the broadcast
        RtmpStreamer.updateFrame("test-output", Buffer.alloc(WIDTH * HEIGHT * 4 - 16), { width: WIDTH, height: HEIGHT })

        expect(RtmpStreamer.getStatus("test-output").a?.state).toBe("idle")
    }, 15000)

    it("does not leave a stream running when stopped mid-startup", async () => {
        const out = path.join(tmpDir, "cancelled.flv")

        const starting = RtmpStreamer.start("test-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264" }, [{ id: "a", url: out, key: "", enabled: true }])
        RtmpStreamer.stop("test-output")
        await starting

        expect(RtmpStreamer.isRunning("test-output")).toBe(false)
    }, 15000)

    it("applies a destination added while start() was still resolving", async () => {
        const destA = { id: "a", url: path.join(tmpDir, "pending-a.flv"), key: "", enabled: true }
        const destB = { id: "b", url: path.join(tmpDir, "pending-b.flv"), key: "", enabled: true }
        const config = { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264" }

        const starting = RtmpStreamer.start("test-output", config, [destA])
        // arrives before start() has registered the streamer, so it would be dropped without the pending queue
        RtmpStreamer.update("test-output", config, [destA, destB])
        await starting
        await new Promise((r) => setTimeout(r, 200))

        const status = RtmpStreamer.getStatus("test-output")
        expect(Object.keys(status).sort()).toEqual(["a", "b"])
    }, 15000)

    it("keeps the other destination live when one is removed", async () => {
        const outA = path.join(tmpDir, "keep.flv")
        const outB = path.join(tmpDir, "drop.flv")
        const destA = { id: "a", url: outA, key: "", enabled: true }
        const destB = { id: "b", url: outB, key: "", enabled: true }

        await RtmpStreamer.start("test-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264" }, [destA, destB])

        const feeding = feed("test-output")
        await new Promise((r) => setTimeout(r, 2300))

        RtmpStreamer.syncDestinations("test-output", [destA])
        await new Promise((r) => setTimeout(r, 400))
        clearInterval(feeding)

        const status = RtmpStreamer.getStatus("test-output")
        expect(status.a?.state).toBe("live")
        expect(status.b).toBeUndefined()
        expect(RtmpStreamer.isRunning("test-output")).toBe(true)
    }, 15000)

    it("restarts the live encoder when the rate control mode changes", async () => {
        const cbrFile = path.join(tmpDir, "cbr.flv")
        const vbrFile = path.join(tmpDir, "vbr.flv")
        const config = { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 500, enableAudio: false, encoder: "x264", rateControl: "cbr" as const }
        const destinations = [{ id: "a", url: cbrFile, key: "", enabled: true }]

        await RtmpStreamer.start("test-output", config, destinations)
        const feeding = feed("test-output")
        await new Promise((r) => setTimeout(r, 2300))

        expect(RtmpStreamer.getStatus("test-output").a?.state).toBe("live")

        RtmpStreamer.update("test-output", { ...config, rateControl: "vbr" }, [{ id: "a", url: vbrFile, key: "", enabled: true }])
        await new Promise((r) => setTimeout(r, 200))

        expect(["reconnecting", "connecting", "live"]).toContain(RtmpStreamer.getStatus("test-output").a?.state)

        await new Promise((r) => setTimeout(r, 2500))
        clearInterval(feeding)

        expect(RtmpStreamer.getStatus("test-output").a?.state).toBe("live")
        RtmpStreamer.stopAll()
        await new Promise((r) => setTimeout(r, 400))
    }, 15000)
})

function hasSrt(): boolean {
    if (!hasFfmpeg()) return false
    try {
        return parseAvailableProtocols(execFileSync("ffmpeg", ["-hide_banner", "-protocols"], { encoding: "utf8" })).includes("srt")
    } catch {
        return false
    }
}

const describeIfSrt = hasSrt() ? describe : describe.skip

describeIfSrt("SRT output (real ffmpeg + libsrt)", () => {
    let tmpDir: string
    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "freeshow-srt-"))
    })

    const activeFeeds = new Set<NodeJS.Timeout>()
    const listeners = new Set<ChildProcess>()
    afterEach(async () => {
        for (const interval of activeFeeds) clearInterval(interval)
        activeFeeds.clear()
        RtmpStreamer.stopAll()
        for (const l of listeners) l.kill("SIGKILL")
        listeners.clear()
        await new Promise((r) => setTimeout(r, 300))
    })

    // a fresh port per test: an SRT socket can linger briefly after its process exits
    let nextPort = 20000 + Math.floor(Math.random() * 20000)
    const port = () => nextPort++

    function feed(id: string, size = { width: WIDTH, height: HEIGHT }, still = false) {
        let i = 0
        const frame = Buffer.alloc(size.width * size.height * 4, 128)
        const interval = setInterval(() => {
            if (!still) frame.fill((i++ * 8) % 256)
            RtmpStreamer.updateFrame(id, frame, size)
        }, 1000 / FPS)
        activeFeeds.add(interval)
    }

    /** what OBS/vMix do: listen on a port and take whatever MPEG-TS arrives */
    function startListener(listenPort: number, out: string): ChildProcess {
        const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", `srt://127.0.0.1:${listenPort}?mode=listener&latency=50000`, "-c", "copy", "-f", "mpegts", out], { stdio: ["ignore", "ignore", "pipe"] })
        listeners.add(child)
        return child
    }

    async function stopListener(child: ChildProcess) {
        const exited = new Promise((r) => child.once("exit", r))
        child.kill("SIGTERM") // a clean close sends SRT shutdown, like closing the OBS source
        await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))])
        listeners.delete(child)
    }

    const srtDest = (listenPort: number, extra: Partial<RtmpDestination> = {}): RtmpDestination => ({ id: "srt", url: `srt://127.0.0.1:${listenPort}`, key: "", enabled: true, srt: { latencyMs: 50 }, ...extra })
    const resolved = { ffmpegPath: "ffmpeg", encoderId: "x264" as EncoderId, srtSupported: true }

    it("delivers the shared encode over SRT next to a file destination, without B-frames", async () => {
        const listenPort = port()
        const received = path.join(tmpDir, "received.ts")
        const recorded = path.join(tmpDir, "recorded.flv")
        const listener = startListener(listenPort, received)

        await RtmpStreamer.start("srt-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 800, enableAudio: false, encoder: "x264" }, [srtDest(listenPort), { id: "file", url: recorded, key: "", enabled: true }], resolved)
        feed("srt-output")

        await vi.waitFor(() => expect(RtmpStreamer.getStatus("srt-output").srt?.state).toBe("live"), { timeout: 12000, interval: 200 })
        expect(RtmpStreamer.getStatus("srt-output").file?.state).toBe("live")
        await new Promise((r) => setTimeout(r, 1500))

        RtmpStreamer.stopAll()
        await stopListener(listener)

        const streams = probe(received).streams
        const video = streams.find((s: any) => s.codec_type === "video")
        expect(video.codec_name).toBe("h264")
        expect(video.width).toBe(WIDTH)
        expect(video.has_b_frames).toBe(0)
        expect(video.pix_fmt).toBe("yuv420p")
        expect(streams.find((s: any) => s.codec_type === "audio")?.codec_name).toBe("aac")
        // the same encode also reached the other destination
        expect(probe(recorded).streams.find((s: any) => s.codec_type === "video").codec_name).toBe("h264")
    }, 30000)

    it("sends 4:4:4 when keying quality is on", async () => {
        const listenPort = port()
        const received = path.join(tmpDir, "received444.ts")
        const listener = startListener(listenPort, received)

        await RtmpStreamer.start("srt-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 800, enableAudio: false, encoder: "x264", chroma: "444" }, [srtDest(listenPort)], resolved)
        feed("srt-output")
        await vi.waitFor(() => expect(RtmpStreamer.getStatus("srt-output").srt?.state).toBe("live"), { timeout: 12000, interval: 200 })
        await new Promise((r) => setTimeout(r, 1000))

        RtmpStreamer.stopAll()
        await stopListener(listener)

        const video = probe(received).streams.find((s: any) => s.codec_type === "video")
        expect(video.pix_fmt).toBe("yuv444p")
        expect(video.profile).toMatch(/4:4:4/)
    }, 30000)

    it("reconnects on its own when the receiver restarts", async () => {
        const listenPort = port()
        let listener = startListener(listenPort, path.join(tmpDir, "first.ts"))

        await RtmpStreamer.start("srt-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 800, enableAudio: false, encoder: "x264" }, [srtDest(listenPort)], resolved)
        feed("srt-output")
        await vi.waitFor(() => expect(RtmpStreamer.getStatus("srt-output").srt?.state).toBe("live"), { timeout: 12000, interval: 200 })

        await stopListener(listener)
        await vi.waitFor(() => expect(RtmpStreamer.getStatus("srt-output").srt?.state).not.toBe("live"), { timeout: 15000, interval: 200 })

        const second = path.join(tmpDir, "second.ts")
        listener = startListener(listenPort, second)
        // backoff is capped at 3 s for SRT, plus the 4 s "live" confirmation
        await vi.waitFor(() => expect(RtmpStreamer.getStatus("srt-output").srt?.state).toBe("live"), { timeout: 15000, interval: 200 })
        await new Promise((r) => setTimeout(r, 1000))

        RtmpStreamer.stopAll()
        await stopListener(listener)
        expect(probe(second).streams.find((s: any) => s.codec_type === "video").codec_name).toBe("h264")
    }, 60000)

    it("spends almost nothing on a still picture in quality mode", async () => {
        const recorded = path.join(tmpDir, "still.flv")
        const size = { width: 640, height: 360 }
        const capKbps = 4000

        await RtmpStreamer.start("srt-output", { width: size.width, height: size.height, fps: FPS, bitrate: capKbps, rateControl: "quality", enableAudio: false, encoder: "x264" }, [{ id: "file", url: recorded, key: "", enabled: true }], resolved)
        feed("srt-output", size, true)
        await new Promise((r) => setTimeout(r, 4000))
        RtmpStreamer.stopAll()
        await new Promise((r) => setTimeout(r, 600))

        const format = probe(recorded).format
        const videoKbps = (Number(format.size) * 8) / Number(format.duration) / 1000
        // includes the 128k silent AAC track and a keyframe every 2 s; still far below the cap
        expect(videoKbps).toBeLessThan(capKbps * 0.15)
    }, 20000)

    it("reports a clear error and does not encode when ffmpeg has no SRT", async () => {
        // stats are only emitted by a running encoder
        const stats: unknown[] = []
        setRtmpStatsListener((_id, s) => s && stats.push(s))

        await RtmpStreamer.start("srt-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 800, enableAudio: false, encoder: "x264" }, [srtDest(port())], { ...resolved, srtSupported: false })
        feed("srt-output")
        await new Promise((r) => setTimeout(r, 2500))
        setRtmpStatsListener(() => {})

        const status = RtmpStreamer.getStatus("srt-output").srt
        expect(status?.state).toBe("error")
        expect(status?.error).toMatch(/SRT support/)
        expect(stats).toEqual([])
    }, 15000)

    it("rejects an SRT address without a port instead of retrying forever", async () => {
        await RtmpStreamer.start("srt-output", { width: WIDTH, height: HEIGHT, fps: FPS, bitrate: 800, enableAudio: false, encoder: "x264" }, [{ ...srtDest(port()), url: "srt://127.0.0.1" }], resolved)
        feed("srt-output")
        await new Promise((r) => setTimeout(r, 1500))

        const status = RtmpStreamer.getStatus("srt-output").srt
        expect(status?.state).toBe("error")
        expect(status?.error).toMatch(/port/)
        expect(status?.restarts || 0).toBe(0)
    }, 15000)
})
