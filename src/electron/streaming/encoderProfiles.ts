import type { ChromaMode, RateControl } from "../../types/Output"

export type EncoderId = "x264" | "videotoolbox" | "nvenc" | "qsv" | "amf" | "vaapi"

export const SAMPLE_RATE = 48000
export const AUDIO_CHANNELS = 2
const AUDIO_BITRATE = "128k"

// overridable for machines where the render node is not the default one
const VAAPI_DEVICE = process.env.FREESHOW_VAAPI_DEVICE || "/dev/dri/renderD128"

export interface EncoderProfile {
    id: EncoderId
    codec: string
    label: string
    hardware: boolean
    platforms: NodeJS.Platform[]
    /** pixel format the encoder wants, applied through the filter chain */
    pixelFormat: string
    /** args that must appear before the first -i */
    preInput?: string[]
    /** filter appended after the format conversion */
    filterSuffix?: string
    /** 4:4:4 support (full colour resolution, for chroma keying); absent: 4:2:0 only */
    yuv444?: { pixelFormat: string; profile: string }
    /** encoder specific args, placed after -c:v <codec> */
    args: (o: EncoderArgs) => string[]
}

export interface EncoderArgs {
    /** kbps; in "quality" mode this is the cap */
    bitrate: number
    gop: number
    mode?: RateControl
    /** h264 profile name to request (high, or the profile's 4:4:4 one) */
    profile: string
}

const rateControl = (bitrate: number, mode?: RateControl) => {
    const max = mode === "vbr" ? Math.round(bitrate * 1.5) : bitrate
    return ["-b:v", `${bitrate}k`, "-maxrate", `${max}k`, "-bufsize", `${max}k`]
}
// capped constant quality: a target quality, but never above the bitrate (VBV), so still frames cost almost nothing
const cappedQuality = (bitrate: number) => ["-maxrate", `${bitrate}k`, "-bufsize", `${bitrate}k`]
// encoders whose constant-quality option was not verified in the bundled ffmpeg builds treat "quality" as VBR
const withoutQuality = (mode?: RateControl): "cbr" | "vbr" | undefined => (mode === "quality" ? "vbr" : mode)

// Option names below were checked against `ffmpeg -h encoder=<codec>` (Homebrew ffmpeg 8.0) and the strings of
// the bundled ffmpeg-static b6.1.1 Windows build (nvenc -cq). -bf is a generic codec option, so every encoder accepts it.
export const ENCODER_PROFILES: Record<EncoderId, EncoderProfile> = {
    x264: {
        id: "x264",
        codec: "libx264",
        label: "Software (x264)",
        hardware: false,
        platforms: ["darwin", "win32", "linux"],
        pixelFormat: "yuv420p",
        yuv444: { pixelFormat: "yuv444p", profile: "high444" },
        args: ({ bitrate, gop, mode, profile }) => ["-preset", "veryfast", "-tune", "zerolatency", "-profile:v", profile, "-bf", "0", ...(mode === "quality" ? ["-crf", "20", ...cappedQuality(bitrate)] : rateControl(bitrate, mode)), "-g", `${gop}`]
    },
    videotoolbox: {
        id: "videotoolbox",
        codec: "h264_videotoolbox",
        label: "VideoToolbox (Apple)",
        hardware: true,
        platforms: ["darwin"],
        pixelFormat: "nv12",
        // prio_speed minimizes latency; avoid -realtime 1 to prevent internal frame drops from pipe jitter
        // -bf 0 prevents B-frame buffering latency and DTS/PTS disorder on RTMP streams
        // no 4:4:4: h264_videotoolbox only accepts nv12/yuv420p
        args: ({ bitrate, gop, mode, profile }) => ["-prio_speed", "1", "-allow_sw", "1", "-bf", "0", "-profile:v", profile, ...rateControl(bitrate, withoutQuality(mode)), "-g", `${gop}`]
    },
    nvenc: {
        id: "nvenc",
        codec: "h264_nvenc",
        label: "NVENC (NVIDIA)",
        hardware: true,
        platforms: ["win32", "linux"],
        pixelFormat: "nv12",
        // only used after a 4:4:4 test encode succeeds on this machine (encoderDetection)
        yuv444: { pixelFormat: "yuv444p", profile: "high444p" },
        // -no-scenecut only applies with rc_lookahead > 0 and -forced-idr only with -force_key_frames,
        // neither of which are set here, so both would be silent no-ops
        args: ({ bitrate, gop, mode, profile }) => ["-preset", "p4", "-tune", "ll", ...(mode === "quality" ? ["-rc", "vbr", "-cq", "21", "-b:v", "0", ...cappedQuality(bitrate)] : ["-rc", mode === "vbr" ? "vbr" : "cbr", ...rateControl(bitrate, mode)]), "-profile:v", profile, "-bf", "0", "-g", `${gop}`]
    },
    qsv: {
        id: "qsv",
        codec: "h264_qsv",
        label: "Quick Sync (Intel)",
        hardware: true,
        platforms: ["win32", "linux"],
        pixelFormat: "nv12",
        args: ({ bitrate, gop, mode, profile }) => ["-preset", "veryfast", "-profile:v", profile, "-forced_idr", "1", "-low_delay_brc", "1", "-bf", "0", ...rateControl(bitrate, withoutQuality(mode)), "-g", `${gop}`]
    },
    amf: {
        id: "amf",
        codec: "h264_amf",
        label: "AMF (AMD)",
        hardware: true,
        platforms: ["win32"],
        pixelFormat: "nv12",
        args: ({ bitrate, gop, mode, profile }) => {
            const rc = withoutQuality(mode)
            return ["-usage", "lowlatency", "-quality", "speed", "-rc", rc === "vbr" ? "vbr_peak" : "cbr", "-profile:v", profile, "-bf", "0", ...rateControl(bitrate, rc), "-g", `${gop}`]
        }
    },
    vaapi: {
        id: "vaapi",
        codec: "h264_vaapi",
        label: "VAAPI (Linux)",
        hardware: true,
        platforms: ["linux"],
        pixelFormat: "nv12",
        preInput: ["-init_hw_device", `vaapi=va:${VAAPI_DEVICE}`, "-filter_hw_device", "va"],
        filterSuffix: "hwupload",
        args: ({ bitrate, gop, mode, profile }) => {
            const rc = withoutQuality(mode)
            return ["-rc_mode", rc === "vbr" ? "VBR" : "CBR", "-profile:v", profile, "-bf", "0", ...rateControl(bitrate, rc), "-g", `${gop}`]
        }
    }
}

export const ENCODER_IDS = Object.keys(ENCODER_PROFILES) as EncoderId[]

export function getProfile(id: EncoderId): EncoderProfile {
    return ENCODER_PROFILES[id] || ENCODER_PROFILES.x264
}

export function isSupportedOnPlatform(id: EncoderId, platform: NodeJS.Platform = process.platform): boolean {
    return getProfile(id).platforms.includes(platform)
}

/** Parse the codec ids out of `ffmpeg -hide_banner -encoders` output. */
export function parseAvailableEncoders(stdout: string): EncoderId[] {
    return ENCODER_IDS.filter((id) => {
        const codec = ENCODER_PROFILES[id].codec
        return new RegExp(`^\\s*V\\S*\\s+${codec}\\s`, "m").test(stdout)
    })
}

/** Parse the output protocol names out of `ffmpeg -hide_banner -protocols` output. */
export function parseAvailableProtocols(stdout: string): string[] {
    const lines = stdout.split(/\r?\n/).map((l) => l.trim())
    const start = lines.findIndex((l) => /^output:$/i.test(l))
    if (start < 0) return []
    return lines.slice(start + 1).filter((l) => /^[a-z0-9_]+$/i.test(l))
}

/** The pixel format and h264 profile actually used for a chroma mode (4:2:0 when the profile has no 4:4:4). */
export function resolveChroma(profile: EncoderProfile, chroma?: ChromaMode): { pixelFormat: string; profile: string } {
    if (chroma === "444" && profile.yuv444) return profile.yuv444
    return { pixelFormat: profile.pixelFormat, profile: "high" }
}

export function buildVideoFilter(profile: EncoderProfile, scaleTo?: { width: number; height: number }, chroma?: ChromaMode): string {
    const parts: string[] = []
    if (scaleTo) parts.push(`scale=${scaleTo.width}:${scaleTo.height}:flags=bicubic`)
    parts.push(`format=${resolveChroma(profile, chroma).pixelFormat}`)
    if (profile.filterSuffix) parts.push(profile.filterSuffix)
    return parts.join(",")
}

export interface EncoderCommandOptions {
    encoderId: EncoderId
    /** dimensions of the raw frames arriving on stdin */
    inputWidth: number
    inputHeight: number
    /** dimensions to broadcast at; a scale filter is added only when it differs from the input */
    outputWidth: number
    outputHeight: number
    fps: number
    /** video bitrate in kbps */
    bitrate: number
    rateControl?: RateControl
    chroma?: ChromaMode
    enableAudio: boolean
    sampleRate?: number
    /** pixel format of the raw frames on stdin (default bgra) */
    inputPixelFormat?: "bgra" | "yuv420p"
}

/** Full arg list for the encoder process: raw video + PCM in, flv out on stdout. */
// Inside buildEncoderCommand in encoderProfiles.ts:

export function buildEncoderCommand(opts: EncoderCommandOptions): string[] {
    const profile = getProfile(opts.encoderId)
    const needsScale = opts.inputWidth !== opts.outputWidth || opts.inputHeight !== opts.outputHeight
    const scaleTo = needsScale ? { width: opts.outputWidth, height: opts.outputHeight } : undefined

    const args: string[] = ["-hide_banner", "-loglevel", "warning"]

    if (profile.preInput) args.push(...profile.preInput)

    // VIDEO INPUT PIPE
    args.push("-thread_queue_size", "512", "-use_wallclock_as_timestamps", "1", "-fflags", "+nobuffer", "-f", "rawvideo", "-pixel_format", opts.inputPixelFormat || "bgra", "-video_size", `${opts.inputWidth}x${opts.inputHeight}`, "-framerate", `${opts.fps}`, "-i", "pipe:0")

    if (opts.enableAudio) {
        const ar = opts.sampleRate || SAMPLE_RATE
        // AUDIO INPUT PIPE
        args.push("-thread_queue_size", "512", "-fflags", "+nobuffer", "-f", "s16le", "-ar", `${ar}`, "-ac", `${AUDIO_CHANNELS}`, "-channel_layout", "stereo", "-probesize", "32", "-analyzeduration", "0", "-i", "pipe:3")
    } else {
        args.push("-f", "lavfi", "-i", `anullsrc=channel_layout=stereo:sample_rate=${SAMPLE_RATE}`)
    }

    const baseFilter = buildVideoFilter(profile, scaleTo, opts.chroma)
    args.push("-vf", `${baseFilter},fps=${opts.fps}`)
    // prefer passthrough fps mode and generate PTS to avoid ffmpeg inserting extra buffering
    args.push("-fps_mode", "passthrough", "-fflags", "+genpts")
    args.push("-c:v", profile.codec, ...profile.args({ bitrate: opts.bitrate, gop: opts.fps * 2, mode: opts.rateControl, profile: resolveChroma(profile, opts.chroma).profile }))

    if (opts.enableAudio) {
        args.push("-af", "aresample=async=1:max_soft_comp=10000:first_pts=0")
    }

    args.push("-c:a", "aac", "-ar", "48000", "-ac", `${AUDIO_CHANNELS}`, "-b:a", AUDIO_BITRATE)
    // end with the video, or aresample pads the audio with silence after the inputs close
    args.push("-shortest")

    // SWITCH FROM MPEGTS TO FLV FOR RTMP
    // FLV is the native format for RTMP relays and YouTube ingest.
    // Setting flvflags no_sequence_end prevents stream termination artifacts.
    args.push("-flags", "+global_header", "-max_muxing_queue_size", "4096", "-muxdelay", "0", "-muxpreload", "0", "-f", "flv", "-flvflags", "no_sequence_end", "pipe:1")

    return args
}

/** Relay process: forward the encoded FLV stream straight to one RTMP/RTMPS destination without re-encoding. */
export function buildRelayCommand(url: string): string[] {
    return ["-hide_banner", "-loglevel", "warning", "-f", "flv", "-i", "pipe:0", "-c", "copy", "-f", "flv", "-flvflags", "no_sequence_end", url]
}

/**
 * Relay process for SRT: the same encode, stream-copied into MPEG-TS (ffmpeg converts the H.264 to Annex B
 * on its own) and pushed to an SRT listener (vMix SRT input, OBS media source, a decoder or SRT server).
 * resend_headers repeats PAT/PMT so a receiver that restarts mid-stream picks it back up.
 */
export function buildSrtRelayCommand(srtUrl: string): string[] {
    return ["-hide_banner", "-loglevel", "warning", "-f", "flv", "-i", "pipe:0", "-c", "copy", "-f", "mpegts", "-mpegts_flags", "+resend_headers", "-flush_packets", "1", "-muxdelay", "0", "-muxpreload", "0", srtUrl]
}

/** RTMP ingest URL with the stream key appended (SRT and files use their URL as is). */
export function buildDestinationUrl(destination: { url: string; key: string }): string {
    // remove trailing slashes
    const url = destination.url.replace(/\/+$/, "")
    return destination.key ? `${url}/${destination.key}` : url
}

/** copy the encoded stream into a fragmented MP4, so the file stays playable even if ffmpeg is killed before it finalizes */
export function buildFileRelayCommand(filePath: string): string[] {
    return ["-hide_banner", "-loglevel", "warning", "-f", "flv", "-i", "pipe:0", "-c", "copy", "-f", "mp4", "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-y", filePath]
}

/** Short throwaway encode used to prove the encoder actually works on this machine. */
export function buildTestEncodeCommand(id: EncoderId, chroma?: ChromaMode): string[] {
    const profile = getProfile(id)
    const args: string[] = ["-hide_banner", "-loglevel", "error"]
    if (profile.preInput) args.push(...profile.preInput)
    args.push("-f", "lavfi", "-i", "color=black:s=256x144:r=30")
    args.push("-frames:v", "3")
    args.push("-vf", buildVideoFilter(profile, undefined, chroma))
    args.push("-c:v", profile.codec, ...profile.args({ bitrate: 500, gop: 60, profile: resolveChroma(profile, chroma).profile }))
    args.push("-f", "null", "-")
    return args
}
