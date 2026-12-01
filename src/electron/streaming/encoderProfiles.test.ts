import { describe, expect, it } from "vitest"
import { buildDestinationUrl, buildEncoderCommand, buildRelayCommand, buildSrtRelayCommand, buildTestEncodeCommand, buildVideoFilter, ENCODER_IDS, getProfile, isSupportedOnPlatform, parseAvailableEncoders, parseAvailableProtocols, type EncoderId } from "./encoderProfiles"

// real `ffmpeg -hide_banner -encoders` excerpts
const MACOS_SYSTEM_BUILD = `
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D libx264rgb           libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 RGB (codec h264)
 V....D h264_videotoolbox    VideoToolbox H.264 Encoder (codec h264)
 V....D hevc_videotoolbox    VideoToolbox H.265 Encoder (codec hevc)
`

const WINDOWS_GYAN_BUILD = `
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V..... h264_amf             AMD AMF H.264 Encoder (codec h264)
 V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)
 V..... h264_qsv             H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (Intel Quick Sync Video acceleration) (codec h264)
`

const MINIMAL_STATIC_BUILD = `
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D mpeg4                MPEG-4 part 2
`

const baseOptions = {
    encoderId: "x264" as EncoderId,
    inputWidth: 1920,
    inputHeight: 1080,
    outputWidth: 1920,
    outputHeight: 1080,
    fps: 30,
    bitrate: 4000,
    enableAudio: true
}

/** find the value following a flag, e.g. arg(args, "-c:v") */
function arg(args: string[], flag: string): string | undefined {
    const i = args.indexOf(flag)
    return i === -1 ? undefined : args[i + 1]
}

describe("parseAvailableEncoders", () => {
    it("finds videotoolbox in a macOS system build", () => {
        expect(parseAvailableEncoders(MACOS_SYSTEM_BUILD).sort()).toEqual(["videotoolbox", "x264"])
    })

    it("finds all three vendor encoders in a full Windows build", () => {
        expect(parseAvailableEncoders(WINDOWS_GYAN_BUILD).sort()).toEqual(["amf", "nvenc", "qsv", "x264"])
    })

    it("finds only x264 in a minimal static build", () => {
        expect(parseAvailableEncoders(MINIMAL_STATIC_BUILD)).toEqual(["x264"])
    })

    it("does not match libx264rgb as a separate encoder", () => {
        expect(parseAvailableEncoders(" V....D libx264rgb           libx264 RGB (codec h264)")).toEqual([])
    })

    it("ignores decoders", () => {
        expect(parseAvailableEncoders(" A....D aac                  AAC (codec aac)")).toEqual([])
    })
})

describe("buildEncoderCommand", () => {
    it("keeps x264-only tuning off every hardware encoder", () => {
        for (const id of ENCODER_IDS) {
            const args = buildEncoderCommand({ ...baseOptions, encoderId: id })
            if (id === "x264") {
                expect(args).toContain("-tune")
                expect(arg(args, "-tune")).toBe("zerolatency")
            } else if (id === "nvenc") {
                // nvenc has its own -tune vocabulary
                expect(arg(args, "-tune")).toBe("ll")
            } else {
                expect(args, `${id} must not receive -tune`).not.toContain("-tune")
            }
        }
    })

    it("uses each profile's own codec", () => {
        for (const id of ENCODER_IDS) {
            const args = buildEncoderCommand({ ...baseOptions, encoderId: id })
            expect(arg(args, "-c:v")).toBe(getProfile(id).codec)
        }
    })

    it("sets GOP to two seconds", () => {
        expect(arg(buildEncoderCommand({ ...baseOptions, fps: 30 }), "-g")).toBe("60")
        expect(arg(buildEncoderCommand({ ...baseOptions, fps: 60 }), "-g")).toBe("120")
    })

    it("applies the bitrate as CBR-style rate control", () => {
        const args = buildEncoderCommand({ ...baseOptions, bitrate: 6000 })
        expect(arg(args, "-b:v")).toBe("6000k")
        expect(arg(args, "-maxrate")).toBe("6000k")
        expect(arg(args, "-bufsize")).toBe("6000k")
    })

    it("declares the real input size, not the output size", () => {
        const args = buildEncoderCommand({ ...baseOptions, inputWidth: 3840, inputHeight: 2160 })
        expect(arg(args, "-video_size")).toBe("3840x2160")
    })

    it("scales only when input and output differ", () => {
        const retina = buildEncoderCommand({ ...baseOptions, inputWidth: 3840, inputHeight: 2160 })
        expect(arg(retina, "-vf")).toContain("scale=1920:1080")

        const native = buildEncoderCommand(baseOptions)
        expect(arg(native, "-vf")).not.toContain("scale=")
    })

    it("outputs flv on stdout so relays can remux it", () => {
        const args = buildEncoderCommand(baseOptions)
        expect(arg(args, "-f")).toBe("rawvideo") // first -f is the input
        expect(args.slice(-5)).toEqual(["-f", "flv", "-flvflags", "no_sequence_end", "pipe:1"])
    })

    it("reads audio from fd 3 when enabled and synthesises silence otherwise", () => {
        expect(buildEncoderCommand({ ...baseOptions, enableAudio: true })).toContain("pipe:3")

        const muted = buildEncoderCommand({ ...baseOptions, enableAudio: false })
        expect(muted).not.toContain("pipe:3")
        expect(muted.some((a) => a.startsWith("anullsrc"))).toBe(true)
    })

    describe("vaapi", () => {
        const args = buildEncoderCommand({ ...baseOptions, encoderId: "vaapi" })

        it("initialises the hw device before the first input", () => {
            expect(args).toContain("-init_hw_device")
            expect(args.indexOf("-init_hw_device")).toBeLessThan(args.indexOf("-i"))
            expect(arg(args, "-filter_hw_device")).toBe("va")
        })

        it("uploads frames to the GPU instead of converting to yuv420p", () => {
            const filter = arg(args, "-vf")!
            expect(filter).toContain("format=nv12")
            expect(filter).toContain("hwupload")
            expect(filter).not.toContain("yuv420p")
        })
    })
})

describe("buildVideoFilter", () => {
    it("orders scale before format conversion", () => {
        expect(buildVideoFilter(getProfile("x264"), { width: 1280, height: 720 })).toBe("scale=1280:720:flags=bicubic,format=yuv420p")
    })

    it("puts hwupload last so it runs after the format conversion", () => {
        expect(buildVideoFilter(getProfile("vaapi"))).toBe("format=nv12,hwupload")
    })
})

describe("buildRelayCommand", () => {
    it("copies without re-encoding", () => {
        const args = buildRelayCommand("rtmp://a.rtmp.youtube.com/live2/KEY")
        expect(arg(args, "-c")).toBe("copy")
        expect(args).not.toContain("-c:v")
    })

    it("targets the destination as an flv output", () => {
        expect(buildRelayCommand("rtmp://x/y").slice(-5)).toEqual(["-f", "flv", "-flvflags", "no_sequence_end", "rtmp://x/y"])
    })
})

describe("buildTestEncodeCommand", () => {
    it("encodes a few frames to null with no external input", () => {
        const args = buildTestEncodeCommand("videotoolbox")
        expect(arg(args, "-frames:v")).toBe("3")
        expect(args.slice(-3)).toEqual(["-f", "null", "-"])
        expect(args).not.toContain("pipe:0")
    })

    it("exercises the same hw device setup the real encode uses", () => {
        expect(buildTestEncodeCommand("vaapi")).toContain("-init_hw_device")
    })
})

describe("explicit RTMP rate control", () => {
    it.each([
        ["nvenc", "-rc", "cbr"],
        ["amf", "-rc", "cbr"],
        ["vaapi", "-rc_mode", "CBR"]
    ] as const)("requests CBR on %s", (encoderId, flag, value) => {
        const args = buildEncoderCommand({ ...baseOptions, encoderId, rateControl: "cbr" })
        expect(arg(args, flag)).toBe(value)
        expect(arg(args, "-maxrate")).toBe("4000k")
    })

    it.each([
        ["nvenc", "-rc", "vbr"],
        ["amf", "-rc", "vbr_peak"],
        ["vaapi", "-rc_mode", "VBR"]
    ] as const)("requests VBR on %s with auto-calculated peak", (encoderId, flag, value) => {
        const args = buildEncoderCommand({ ...baseOptions, encoderId, rateControl: "vbr" })
        expect(arg(args, flag)).toBe(value)
        expect(arg(args, "-b:v")).toBe("4000k")
        expect(arg(args, "-maxrate")).toBe("6000k")
        expect(arg(args, "-bufsize")).toBe("6000k")
    })
})

describe("no B-frames", () => {
    // a B-frame holds the picture back until a later frame is encoded: latency on a live overlay
    it.each(ENCODER_IDS)("%s is told -bf 0", (encoderId) => {
        for (const rateControl of ["cbr", "vbr", "quality"] as const) {
            expect(arg(buildEncoderCommand({ ...baseOptions, encoderId, rateControl }), "-bf")).toBe("0")
        }
    })
})

describe("capped quality rate control", () => {
    it("uses CRF under a VBV cap on x264", () => {
        const args = buildEncoderCommand({ ...baseOptions, rateControl: "quality", bitrate: 8000 })
        expect(arg(args, "-crf")).toBe("20")
        expect(arg(args, "-maxrate")).toBe("8000k")
        expect(arg(args, "-bufsize")).toBe("8000k")
        expect(args).not.toContain("-b:v")
    })

    it("uses constant quality VBR on nvenc", () => {
        const args = buildEncoderCommand({ ...baseOptions, encoderId: "nvenc", rateControl: "quality", bitrate: 8000 })
        expect(arg(args, "-rc")).toBe("vbr")
        expect(arg(args, "-cq")).toBe("21")
        expect(arg(args, "-b:v")).toBe("0")
        expect(arg(args, "-maxrate")).toBe("8000k")
    })

    it.each([
        ["videotoolbox", null, null],
        ["qsv", null, null],
        ["amf", "-rc", "vbr_peak"],
        ["vaapi", "-rc_mode", "VBR"]
    ] as const)("falls back to VBR on %s, whose quality option is unverified", (encoderId, flag, value) => {
        const args = buildEncoderCommand({ ...baseOptions, encoderId, rateControl: "quality" })
        if (flag) expect(arg(args, flag)).toBe(value)
        expect(arg(args, "-b:v")).toBe("4000k")
        expect(arg(args, "-maxrate")).toBe("6000k")
        expect(args).not.toContain("-crf")
    })
})

describe("4:4:4 chroma", () => {
    it("encodes yuv444p with the high444 profile on x264", () => {
        const args = buildEncoderCommand({ ...baseOptions, chroma: "444" })
        expect(arg(args, "-vf")).toContain("format=yuv444p")
        expect(arg(args, "-profile:v")).toBe("high444")
    })

    it("uses high444p on nvenc", () => {
        const args = buildEncoderCommand({ ...baseOptions, encoderId: "nvenc", chroma: "444" })
        expect(arg(args, "-vf")).toContain("format=yuv444p")
        expect(arg(args, "-profile:v")).toBe("high444p")
    })

    it("stays 4:2:0 on encoders without 4:4:4 (the bridge swaps to x264 before that happens)", () => {
        const args = buildEncoderCommand({ ...baseOptions, encoderId: "videotoolbox", chroma: "444" })
        expect(arg(args, "-vf")).toContain("format=nv12")
        expect(arg(args, "-profile:v")).toBe("high")
    })

    it("keeps 4:2:0 by default", () => {
        const args = buildEncoderCommand(baseOptions)
        expect(arg(args, "-vf")).toContain("format=yuv420p")
        expect(arg(args, "-profile:v")).toBe("high")
    })

    it("test-encodes 4:4:4 for the capability probe", () => {
        expect(buildTestEncodeCommand("nvenc", "444")).toContain("high444p")
    })
})

describe("buildSrtRelayCommand", () => {
    const args = buildSrtRelayCommand("srt://h:1?mode=caller")

    it("stream-copies the shared encode into mpegts", () => {
        expect(arg(args, "-c")).toBe("copy")
        expect(args).not.toContain("-c:v")
        expect(arg(args, "-f")).toBe("flv") // input
        expect(args.slice(args.lastIndexOf("-f"), args.lastIndexOf("-f") + 2)).toEqual(["-f", "mpegts"])
    })

    it("repeats PAT/PMT and does not buffer", () => {
        expect(arg(args, "-mpegts_flags")).toBe("+resend_headers")
        expect(arg(args, "-flush_packets")).toBe("1")
        expect(arg(args, "-muxdelay")).toBe("0")
        expect(args[args.length - 1]).toBe("srt://h:1?mode=caller")
    })
})

describe("buildDestinationUrl", () => {
    it("appends the RTMP stream key", () => {
        expect(buildDestinationUrl({ url: "rtmp://a.rtmp.youtube.com/live2/", key: "KEY" })).toBe("rtmp://a.rtmp.youtube.com/live2/KEY")
    })
})

describe("parseAvailableProtocols", () => {
    // real `ffmpeg -hide_banner -protocols` excerpt (Homebrew ffmpeg 8.0)
    const WITH_SRT = `Supported file protocols:
Input:
  file
  srt
  tcp
Output:
  file
  rtmp
  srt
  tee
`
    it("reads the output section only", () => {
        expect(parseAvailableProtocols(WITH_SRT)).toEqual(["file", "rtmp", "srt", "tee"])
    })

    it("does not see srt when it is input-only or missing", () => {
        expect(parseAvailableProtocols("Input:\n  srt\nOutput:\n  file\n  rtmp\n")).not.toContain("srt")
        expect(parseAvailableProtocols("")).toEqual([])
    })

    it("handles Windows line endings", () => {
        expect(parseAvailableProtocols("Output:\r\n  srt\r\n")).toEqual(["srt"])
    })
})

describe("isSupportedOnPlatform", () => {
    it("gates vendor encoders to the right platforms", () => {
        expect(isSupportedOnPlatform("videotoolbox", "darwin")).toBe(true)
        expect(isSupportedOnPlatform("videotoolbox", "win32")).toBe(false)
        expect(isSupportedOnPlatform("vaapi", "linux")).toBe(true)
        expect(isSupportedOnPlatform("vaapi", "darwin")).toBe(false)
        expect(isSupportedOnPlatform("amf", "win32")).toBe(true)
        expect(isSupportedOnPlatform("amf", "linux")).toBe(false)
    })

    it("allows x264 everywhere", () => {
        for (const platform of ["darwin", "win32", "linux"] as NodeJS.Platform[]) {
            expect(isSupportedOnPlatform("x264", platform)).toBe(true)
        }
    })
})
