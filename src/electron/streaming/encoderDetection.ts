import { execFile } from "child_process"
import { app } from "electron"
import fs from "fs"
import path from "path"
import { promisify } from "util"
import { config } from "../data/store"
import type { ChromaMode } from "../../types/Output"
import { buildTestEncodeCommand, ENCODER_PROFILES, getProfile, isSupportedOnPlatform, parseAvailableEncoders, parseAvailableProtocols, type EncoderId } from "./encoderProfiles"
import { resolveFfmpegPath } from "./ffmpegManager"

const execFileAsync = promisify(execFile)

const TEST_ENCODE_TIMEOUT_MS = 5000
// 2: added yuv444
const CACHE_VERSION = 2

export interface EncoderStatus {
    id: EncoderId
    label: string
    hardware: boolean
    available: boolean
    /** why it is unavailable, shown in the settings dropdown */
    reason?: string
    /** a 4:4:4 test encode succeeded (always true for x264, which supports it in every build) */
    yuv444?: boolean
}

export interface EncoderDetection {
    encoders: EncoderStatus[]
    /** best available hardware encoder, or "x264" when there is none */
    recommended: EncoderId
}

interface CacheFile {
    version: number
    key: string
    detection: EncoderDetection
}

function cachePath(): string {
    return path.join(app.getPath("userData"), "encoder-detection.json")
}

function cacheKey(ffmpegPath: string): string {
    let mtime = 0
    try {
        mtime = fs.statSync(ffmpegPath).mtimeMs
    } catch {
        // "ffmpeg" on PATH is not stat-able from here; the path string alone is enough
    }
    return `${CACHE_VERSION}|${ffmpegPath}|${mtime}|${process.platform}|${process.arch}`
}

function readCache(key: string): EncoderDetection | null {
    try {
        const parsed: CacheFile = JSON.parse(fs.readFileSync(cachePath(), "utf8"))
        if (parsed.version !== CACHE_VERSION || parsed.key !== key) return null
        return parsed.detection
    } catch {
        return null
    }
}

function writeCache(key: string, detection: EncoderDetection) {
    try {
        fs.writeFileSync(cachePath(), JSON.stringify({ version: CACHE_VERSION, key, detection } satisfies CacheFile))
    } catch (err) {
        console.warn("[encoderDetection] Could not persist detection cache:", err)
    }
}

function firstErrorLine(err: any): string {
    const stderr: string = err?.stderr || ""
    const line = stderr
        .split("\n")
        .map((l: string) => l.trim())
        .find((l: string) => l.length > 0)
    if (line) return line.slice(0, 200)
    if (err?.killed) return "Timed out"
    return err?.message?.slice(0, 200) || "Test encode failed"
}

/** Stage 2: a listed encoder still fails when the GPU or driver is missing, so actually encode a few frames. */
async function testEncode(ffmpegPath: string, id: EncoderId, chroma?: ChromaMode): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
        await execFileAsync(ffmpegPath, buildTestEncodeCommand(id, chroma), { timeout: TEST_ENCODE_TIMEOUT_MS, windowsHide: true })
        return { ok: true }
    } catch (err) {
        return { ok: false, reason: firstErrorLine(err) }
    }
}

async function probe(ffmpegPath: string): Promise<EncoderDetection> {
    let listed: EncoderId[] = []
    try {
        const { stdout } = await execFileAsync(ffmpegPath, ["-hide_banner", "-encoders"], { timeout: TEST_ENCODE_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
        listed = parseAvailableEncoders(stdout)
    } catch (err) {
        console.warn("[encoderDetection] Could not list encoders:", err)
    }

    const encoders: EncoderStatus[] = []
    for (const profile of Object.values(ENCODER_PROFILES)) {
        const base = { id: profile.id, label: profile.label, hardware: profile.hardware }

        if (!isSupportedOnPlatform(profile.id)) {
            // no need to add unsupported encoders to the list
            // encoders.push({ ...base, available: false, reason: "Not available on this platform" })
            continue
        }
        if (!listed.includes(profile.id)) {
            encoders.push({ ...base, available: false, reason: "Not included in this FFmpeg build" })
            continue
        }

        const result = await testEncode(ffmpegPath, profile.id)
        if (!result.ok) {
            encoders.push({ ...base, available: false, reason: result.reason })
            continue
        }

        // 4:4:4 depends on the GPU generation and driver, so a hardware encoder has to prove it
        const yuv444 = !!profile.yuv444 && (await testEncode(ffmpegPath, profile.id, "444")).ok
        encoders.push({ ...base, available: true, yuv444 })
    }

    const recommended = encoders.find((e) => e.hardware && e.available)?.id || "x264"
    return { encoders, recommended }
}

const UNAVAILABLE: EncoderDetection = {
    encoders: Object.values(ENCODER_PROFILES).map((p) => ({ id: p.id, label: p.label, hardware: p.hardware, available: false, reason: "FFmpeg not installed" })),
    recommended: "x264"
}

let inFlight: Promise<EncoderDetection> | null = null

export async function detectEncoders(force = false): Promise<EncoderDetection> {
    // a forced re-detect must not be satisfied by a probe that is already running against the cache
    if (inFlight && !force) return inFlight

    inFlight = (async () => {
        const ffmpegPath = await resolveFfmpegPath()
        if (!ffmpegPath) return UNAVAILABLE

        const key = cacheKey(ffmpegPath)
        if (!force) {
            const cached = readCache(key)
            if (cached) return cached
        }

        const detection = await probe(ffmpegPath)
        writeCache(key, detection)
        console.info(
            "[encoderDetection] Available encoders:",
            detection.encoders
                .filter((e) => e.available)
                .map((e) => e.id)
                .join(", ") || "none"
        )
        return detection
    })()

    try {
        return await inFlight
    } finally {
        inFlight = null
    }
}

// pushed from the renderer on startup and whenever it changes
const rtmpEncoderSetting: Record<string, string> = {}
export function setRtmpEncoderSetting(outputId: string, encoder: string) {
    rtmpEncoderSetting[outputId] = encoder || "auto"
}
export function getRtmpEncoderSetting(outputId: string): string {
    return rtmpEncoderSetting[outputId] || "auto"
}

/** Resolve the configured setting ("auto" or an explicit id) to an encoder that actually works. */
export async function resolveEncoder(setting: string | undefined): Promise<EncoderId> {
    // respect the app's "disable hardware acceleration" setting (Settings > Other) when resolving "auto":
    // use software x264 instead of a hardware encoder. An explicitly chosen encoder still wins.
    if (!setting || setting === "auto") {
        try {
            if (config.get("disableHardwareAcceleration") === true) {
                console.info("[encoderDetection] hardware acceleration disabled in settings; using software x264")
                return "x264"
            }
        } catch {
            // ignore
        }
    }

    const detection = await detectEncoders()
    if (!setting || setting === "auto") return detection.recommended

    const match = detection.encoders.find((e) => e.id === setting)
    if (match?.available) return match.id

    console.warn(`[encoderDetection] Encoder "${setting}" is unavailable (${match?.reason || "unknown"}), falling back to x264`)
    return "x264"
}

/**
 * The encoder to use for a chroma mode. 4:4:4 keeps the resolved encoder only when it passed a 4:4:4 test
 * encode; otherwise it is software x264 (higher CPU, but correct keying) instead of silently sending 4:2:0.
 */
export async function resolveEncoderForChroma(encoderId: EncoderId, chroma: ChromaMode | undefined): Promise<EncoderId> {
    if (chroma !== "444" || encoderId === "x264") return encoderId
    if (!getProfile(encoderId).yuv444) return "x264"

    const detection = await detectEncoders()
    if (detection.encoders.find((e) => e.id === encoderId)?.yuv444) return encoderId
    console.info(`[encoderDetection] ${getProfile(encoderId).label} cannot encode 4:4:4 here, using software x264 for keying quality`)
    return "x264"
}

// `ffmpeg -protocols` per ffmpeg path; the bundled macOS ffmpeg-static build has no libsrt (Windows/Linux do)
const srtSupportCache = new Map<string, Promise<boolean>>()

export function ffmpegSupportsSrt(ffmpegPath: string): Promise<boolean> {
    let cached = srtSupportCache.get(ffmpegPath)
    if (!cached) {
        cached = execFileAsync(ffmpegPath, ["-hide_banner", "-protocols"], { timeout: TEST_ENCODE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 })
            .then(({ stdout }) => parseAvailableProtocols(stdout).includes("srt"))
            .catch((err) => {
                console.warn("[encoderDetection] Could not list ffmpeg protocols:", err)
                srtSupportCache.delete(ffmpegPath) // retry next time instead of caching a transient failure
                return true // unknown: let the relay try and report its own error
            })
        srtSupportCache.set(ffmpegPath, cached)
    }
    return cached
}
