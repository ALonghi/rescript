/**
 * The export argv is shared by ffmpeg.wasm and the desktop app's native
 * ffmpeg (lib/exportArgs.ts). Pin it against the commands export has always
 * run, so moving it out of lib/ffmpeg.ts can't change what either engine
 * renders — plus the request validation the main process relies on, the
 * `-progress` parser, and where a video's picture ends (lib/pictureEnd.ts):
 * ffmpeg's packet listing read, the frames counted from it.
 */
import {
  buildAudioExport,
  buildVideoExport,
  defaultExportResolution,
  frameRateArgs,
  parseVideoFrameRate,
  scaleFilter,
} from "../lib/exportArgs";
import { captionLayers, captionTracksByLayer } from "../lib/captionReaders";
import { assignReaders, MAX_READERS } from "../lib/exportReaders";
import { parseExportRequest } from "../lib/exportRequest";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { createProgressParser, progressRatio, progressSeconds } from "../lib/ffmpegProgress";
import { mediaFrames, pictureFrames } from "../lib/frameGrid";
import { measurePictureEnd, parsePictureEnd, pictureEndArgs } from "../lib/pictureEnd";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

const ranges = [
  { start: 0, end: 1.5 },
  { start: 2.25, end: 4 },
];

function main() {
  // Video, with audio, original resolution — the default export (lib/videoGraph.ts): the
  // frames routed to their ranges and put on the frame grid (30 fps for an unknown rate),
  // joined by silence each range's frames long; each range's sound exactly its length.
  {
    const plan = buildVideoExport(ranges, {});
    eq(
      plan.filter,
      // Each frame to the range whose window it is in.
      "[0:v]segment=timestamps=1.950000[gr0][gr1];" +
        "[gr0]select='between(t,-0.016667,1.483333)'," +
        "setpts='st(0,0+ceil((2*round((T+0.000)*30/1)-1)/2));(if(lte(ld(0),0),0,ld(0))-45)*1/(30*TB)'[gv0];" +
        // The last range runs on past the edit's end, its last frame cloned where the media ends first.
        "[gr1]trim=start=1.950000:end=4.083333,tpad=stop_mode=clone:stop_duration=2.200000," +
        "setpts='st(0,0+ceil((2*round((T+0.000)*30/1)-135)/2));(if(lte(ld(0),0),0,if(gte(ld(0),53),ld(0)+0,ld(0)))-53)*1/(30*TB)'," +
        "trim=end=0.016667[gv1];" +
        "[gv0]split=2[gv0a][gv0b];[gv0b]trim=end_frame=1,setpts=PTS-10/TB[glead];" +
        // Each range's frames with silence as long as the next one's: the silence sets where each segment starts.
        "anullsrc=r=100000:cl=mono:n=65535:d=1.500000[gs0];anullsrc=r=100000:cl=mono:n=65535:d=1.766670[gs1];" +
        "anullsrc=r=100000:cl=mono:n=65535:d=0.000000[gs2];" +
        "[glead][gs0][gv0a][gs1][gv1][gs2]concat=n=3:v=1:a=1[gvcat][gpace];" +
        "[gvcat]fps=30/1:start_time=0,tpad=stop_mode=clone:stop=98,trim=end_frame=98[outv];" +
        // Each reader's sound shared by its ranges' trims in second-long chunks.
        "[0:a]asetnsamples=n=48000:p=0,asplit=2[seg0][seg1];" +
        // Every cut fades its audio over 5 ms, inside the segment: no clicks, and no change
        // to the segment's length, which is padded to exactly its own.
        "[seg0]atrim=start=0.000:end=1.500,apad=whole_dur=1.5000,asetpts=N/SR/TB," +
        "afade=t=in:d=0.0050,afade=t=out:st=1.4950:d=0.0050[a0];" +
        "[seg1]atrim=start=2.250:end=4.000,apad=whole_dur=1.7500,asetpts=N/SR/TB," +
        "afade=t=in:d=0.0050,afade=t=out:st=1.7450:d=0.0050[a1];" +
        "[a0][a1]concat=n=2:v=0:a=1[outa]",
      "video filtergraph"
    );
    eq(plan.extraOutputs, ["-map", "[gpace]", "-f", "null", "-"], "the joining silence to a null output");
    // The source's own chapters would sit at the wrong times once it's cut.
    eq(plan.streamArgs, ["-map", "[outv]", "-map", "[outa]", "-map_chapters", "-1"], "video maps");
    eq(
      plan.codecArgs,
      [
        "-r", "30/1",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
      ],
      "mp4 codec args (wasm keeps ultrafast), at the grid's rate"
    );
    eq([plan.ext, plan.mime], ["mp4", "video/mp4"], "mp4 container");
  }

  // Native tuning only changes the preset.
  {
    const plan = buildVideoExport(ranges, {}, { x264Preset: "veryfast" });
    assert(plan.codecArgs.join(" ").includes("-preset veryfast"), "native x264 preset");
  }

  // VideoToolbox swaps only the video encoder; filtergraph, maps, audio and
  // muxer flags stay identical, so a software retry renders the same edit.
  {
    const x264 = buildVideoExport(ranges, { resolution: "1080" });
    const vt = buildVideoExport(ranges, { resolution: "1080" }, { h264Encoder: "h264_videotoolbox" });
    eq(vt.filter, x264.filter, "VideoToolbox keeps the filtergraph");
    eq(vt.streamArgs, x264.streamArgs, "VideoToolbox keeps the maps");
    eq(
      vt.codecArgs,
      [
        "-r", "30/1",
        "-c:v", "h264_videotoolbox", "-q:v", "65",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
      ],
      "VideoToolbox codec args"
    );
    // WebM has no hardware VP9 encoder; the option is ignored there.
    const webm = buildVideoExport(ranges, { format: "webm" }, { h264Encoder: "h264_videotoolbox" });
    assert(webm.codecArgs.includes("libvpx-vp9"), "WebM stays on libvpx");
  }

  // Silent source, scaled, WebM: the same frames, no sound, scaled at the end.
  {
    const plan = buildVideoExport(ranges, {
      withAudio: false,
      format: "webm",
      resolution: "1080",
    });
    const video = buildVideoExport(ranges, {}).filter.split(";[0:a]")[0];
    eq(
      plan.filter,
      `${video};[outv]scale=w='trunc(iw*min(1,1080/min(iw,ih))/2)*2':h='trunc(ih*min(1,1080/min(iw,ih))/2)*2'[vout]`,
      "silent scaled filtergraph"
    );
    eq(plan.extraOutputs, ["-map", "[gpace]", "-f", "null", "-"], "the joining silence to a null output");
    eq(plan.streamArgs, ["-map", "[vout]", "-an", "-map_chapters", "-1"], "silent maps");
    eq(
      plan.codecArgs,
      [
        "-r", "30/1",
        "-c:v", "libvpx-vp9", "-crf", "35", "-b:v", "0", "-row-mt", "1",
        "-cpu-used", "8", "-pix_fmt", "yuv420p",
      ],
      "webm codec args without audio"
    );
    eq([plan.ext, plan.mime], ["webm", "video/webm"], "webm container");
  }

  // Source frame rate: the grid's, and an output -r to match (native ffmpeg 6.1+ loses the
  // rate at setpts and falls back to 25 fps). Unknown or implausible: 30 fps.
  {
    eq(buildVideoExport(ranges, { frameRate: null }), buildVideoExport(ranges, {}), "unknown rate: the default");
    eq(buildVideoExport(ranges, { frameRate: { num: 1000, den: 1 } }), buildVideoExport(ranges, {}), "a 1k tbr timebase: the default");
    const plan = buildVideoExport(ranges, { frameRate: { num: 30000, den: 1001 } });
    assert(plan.filter.includes("*30000/1001)") && plan.filter.includes("fps=30000/1001:start_time=0"), `the grid at the source rate:\n${plan.filter}`);
    eq(plan.codecArgs.slice(0, 4), ["-r", "30000/1001", "-c:v", "libx264"], "mp4 keeps the source rate");
    const webm = buildVideoExport(ranges, { format: "webm", frameRate: { num: 25, den: 1 } });
    eq(webm.codecArgs.slice(0, 4), ["-r", "25/1", "-c:v", "libvpx-vp9"], "webm keeps the source rate");
    const vt = buildVideoExport(ranges, { frameRate: { num: 60, den: 1 } }, { h264Encoder: "h264_videotoolbox" });
    eq(vt.codecArgs.slice(0, 3), ["-r", "60/1", "-c:v"], "VideoToolbox keeps the source rate");
    eq(frameRateArgs({ num: 240, den: 1 }), ["-r", "240/1"], "240 fps slow motion is kept");
    eq(frameRateArgs({ num: 1000, den: 1 }), ["-r", "30/1"], "a 1k tbr timebase is not a frame rate: 30");
    eq(frameRateArgs({ num: 0, den: 1 }), ["-r", "30/1"], "zero rate is unknown");
    eq(frameRateArgs({ num: 30, den: 0 }), ["-r", "30/1"], "zero denominator is unknown");
    eq(frameRateArgs({ num: 29.97, den: 1 }), ["-r", "30/1"], "non-integer ratio is unknown");
    eq(frameRateArgs(null), ["-r", "30/1"], "no rate");
    // A still image held for minutes: ffmpeg prints four decimals. Unknown,
    // never a zero rate that parseExportRequest would reject outright.
    const still = "  Stream #0:0: Video: h264, yuv420p, 640x360, 1 kb/s, 0.0033 fps, 0.0033 tbr, 16k tbn";
    eq(parseVideoFrameRate(still), null, "a sub-0.005 fps rate reads as unknown");
    const stillRequest = parseExportRequest({
      kind: "video",
      keepRanges: ranges,
      editedDuration: 3.25,
      options: { withAudio: true, format: "mp4", resolution: "original", frameRate: parseVideoFrameRate(still), duration: 4 },
    });
    assert(stillRequest?.kind === "video", "a still-image video still exports natively");
    eq(stillRequest.options.frameRate, null, "a still-image video exports with an unknown rate");
    const vp8 = buildVideoExport(ranges, { format: "webm", frameRate: { num: 25, den: 1 } }, { webmEncoder: "libvpx" });
    eq(vp8.codecArgs.slice(0, 4), ["-r", "25/1", "-c:v", "libvpx"], "wasm webm keeps the source rate");
  }

  // The wasm engine encodes WebM with VP8 (its libvpx-vp9 crashes); only the
  // video encoder and its rate control change.
  {
    const vp9 = buildVideoExport(ranges, { format: "webm", resolution: "1080" });
    const vp8 = buildVideoExport(ranges, { format: "webm", resolution: "1080" }, WASM_ENCODER_TUNING);
    eq(vp8.filter, vp9.filter, "VP8 keeps the filtergraph");
    eq(vp8.streamArgs, vp9.streamArgs, "VP8 keeps the maps");
    eq([vp8.ext, vp8.mime], [vp9.ext, vp9.mime], "VP8 keeps the container");
    eq(
      vp9.codecArgs,
      [
        "-r", "30/1",
        "-c:v", "libvpx-vp9", "-crf", "35", "-b:v", "0", "-row-mt", "1", "-cpu-used", "8",
        "-pix_fmt", "yuv420p",
        "-c:a", "libopus", "-b:a", "128k",
      ],
      "native webm codec args (VP9)"
    );
    eq(
      vp8.codecArgs,
      [
        "-r", "30/1",
        "-c:v", "libvpx", "-crf", "30", "-qmin", "20", "-b:v", "12M",
        "-deadline", "good", "-cpu-used", "5",
        "-pix_fmt", "yuv420p",
        // Above 4, the wasm core's libopus crashes on stereo.
        "-c:a", "libopus", "-b:a", "128k", "-compression_level", "4",
      ],
      "wasm webm codec args (VP8)"
    );
    const mp4 = buildVideoExport(ranges, {}, { webmEncoder: "libvpx" });
    eq(mp4.codecArgs, buildVideoExport(ranges, {}).codecArgs, "MP4 ignores the WebM encoder");
  }

  eq(scaleFilter("original"), null, "original is not scaled");
  assert(scaleFilter("2160")?.includes("2160/min(iw,ih)"), "4K caps the short side at 2160");
  assert(scaleFilter("720")?.includes("720/min(iw,ih)"), "720p caps the short side at 720");

  // Default export size: 1080p for anything bigger, the source otherwise.
  eq(defaultExportResolution(3840, 2160), "1080", "4K landscape defaults to 1080p");
  eq(defaultExportResolution(2160, 3840), "1080", "4K portrait defaults to 1080p");
  eq(defaultExportResolution(2560, 1440), "1080", "1440p defaults to 1080p");
  eq(defaultExportResolution(1920, 1080), "original", "1080p stays original");
  eq(defaultExportResolution(1080, 1920), "original", "vertical 1080p stays original");
  eq(defaultExportResolution(1280, 720), "original", "720p stays original");
  eq(defaultExportResolution(0, 0), "1080", "unknown size defaults to 1080p (never upscales)");

  // Audio presets.
  {
    const m4a = buildAudioExport(ranges, {});
    eq(
      m4a.filter,
      "[0:a]asetnsamples=n=48000:p=0,asplit=2[seg0][seg1];" +
        "[seg0]atrim=start=0.000:end=1.500,apad=whole_dur=1.5000,asetpts=N/SR/TB," +
        "afade=t=in:d=0.0050,afade=t=out:st=1.4950:d=0.0050[a0];" +
        "[seg1]atrim=start=2.250:end=4.000,apad=whole_dur=1.7500,asetpts=N/SR/TB," +
        "afade=t=in:d=0.0050,afade=t=out:st=1.7450:d=0.0050[a1];" +
        "[a0][a1]concat=n=2:v=0:a=1[outa]",
      "audio filtergraph"
    );
    eq(m4a.streamArgs, ["-map", "[outa]", "-map_chapters", "-1"], "audio maps");
    eq(
      m4a.codecArgs,
      ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      "m4a codec args"
    );
    eq([m4a.ext, m4a.mime], ["m4a", "audio/mp4"], "m4a container");
    const mp3 = buildAudioExport(ranges, { format: "mp3" });
    eq(mp3.codecArgs, ["-c:a", "libmp3lame", "-b:a", "192k"], "mp3 codec args");
    eq(mp3.mime, "audio/mpeg", "mp3 mime");
    const wav = buildAudioExport(ranges, { format: "wav" });
    eq(wav.codecArgs, ["-c:a", "pcm_s16le"], "wav codec args");
    eq(wav.mime, "audio/wav", "wav mime");
  }

  // Request validation: what the main process accepts from the renderer.
  {
    const video = {
      kind: "video",
      keepRanges: ranges,
      editedDuration: 3.25,
      options: {
        withAudio: true,
        format: "mp4",
        resolution: "720",
        frameRate: { num: 30000, den: 1001 },
        duration: 4,
        pictureEnd: 3.97,
      },
    };
    eq(parseExportRequest(video), video, "valid video request round-trips");
    const unknownRate = { ...video, options: { ...video.options, frameRate: null, pictureEnd: null } };
    eq(parseExportRequest(unknownRate), unknownRate, "an unknown frame rate and picture end round-trip");
    const withoutRate = { withAudio: true, format: "mp4", resolution: "720", duration: 4 };
    eq(
      parseExportRequest({ ...video, options: withoutRate })?.options,
      unknownRate.options,
      "a missing frame rate and picture end read as unknown"
    );
    const audio = {
      kind: "audio",
      keepRanges: ranges,
      editedDuration: 3.25,
      options: { format: "wav" },
    };
    eq(parseExportRequest(audio), audio, "valid audio request round-trips");

    const bad: unknown[] = [
      null,
      "video",
      { ...video, kind: "gif" },
      { ...video, keepRanges: [] },
      { ...video, keepRanges: [{ start: 2, end: 1 }] },
      { ...video, keepRanges: [{ start: 0, end: 2, rate: 9 }] },
      { ...video, keepRanges: [{ start: 0, end: 2, rate: 0 }] },
      { ...video, keepRanges: [{ start: 0, end: 2 }], chapters: [{ start: 1, title: "" }] },
      { ...video, keepRanges: [{ start: 0, end: 2 }], chapters: [{ start: 1, title: "B" }, { start: 0.5, title: "A" }] },
      { ...video, keepRanges: [{ start: Number.NaN, end: 1 }] },
      { ...video, keepRanges: [{ start: "0;[0:v]", end: 1 }] },
      { ...video, editedDuration: -1 },
      { ...video, options: { ...video.options, format: "mov" } },
      { ...video, options: { ...video.options, resolution: "480" } },
      { ...video, options: { ...video.options, withAudio: "yes" } },
      { ...video, options: { ...video.options, frameRate: "30" } },
      { ...video, options: { ...video.options, frameRate: { num: 30, den: 0 } } },
      { ...video, options: { ...video.options, frameRate: { num: 29.97, den: 1 } } },
      { ...video, options: { ...video.options, frameRate: { num: "30,scale=1:1", den: 1 } } },
      // The source's duration, which the frame grid holds the last frame at: needed, and sane.
      { ...video, options: { ...video.options, duration: undefined } },
      { ...video, options: { ...video.options, duration: 0 } },
      { ...video, options: { ...video.options, duration: Number.POSITIVE_INFINITY } },
      { ...video, options: { ...video.options, duration: 24 * 3600 + 1 } },
      { ...video, options: { ...video.options, duration: "4" } },
      // Where the picture ends (lib/pictureEnd.ts): a time, when it's there.
      { ...video, options: { ...video.options, pictureEnd: 0 } },
      { ...video, options: { ...video.options, pictureEnd: -1 } },
      { ...video, options: { ...video.options, pictureEnd: Number.NaN } },
      { ...video, options: { ...video.options, pictureEnd: 24 * 3600 + 1 } },
      { ...video, options: { ...video.options, pictureEnd: "3.97" } },
      { ...audio, options: { format: "flac" } },
      { ...video, keepRanges: Array.from({ length: 20_001 }, (_, i) => ({ start: i, end: i + 0.5 })) },
    ];
    bad.forEach((request, i) => {
      eq(parseExportRequest(request), null, `malformed request #${i} is rejected`);
    });

    // Extra fields are dropped rather than passed through to the builder.
    const extra = parseExportRequest({
      ...video,
      options: { ...video.options, args: ["-f", "null"] },
    });
    eq(extra?.options, video.options, "unknown option keys are dropped");
  }

  // -progress parsing: split across chunks, N/A and negative values ignored.
  {
    const times: number[] = [];
    let ended = 0;
    const feed = createProgressParser(
      (s) => times.push(s),
      () => ended++
    );
    feed("frame=0\nout_time_us=N/A\nout_time_ms=N/A\nprogress=continue\n");
    feed("out_time_us=-23220\nprogress=cont");
    feed("inue\nout_time_us=1500");
    feed("000\nout_time_ms=1500000\nprogress=continue\r\n");
    feed("out_time_us=3250000\nprogress=end\n");
    eq(times, [1.5, 1.5, 3.25], "progress timestamps");
    eq(ended, 1, "progress=end reported once");
  }

  eq(progressRatio(1.5, 3), 0.5, "progress ratio");
  eq(progressRatio(10, 3), 1, "progress ratio clamps high");
  eq(progressRatio(-1, 3), 0, "progress ratio clamps low");
  eq(progressRatio(1, 0), 1, "zero duration does not divide by zero");
  eq(progressSeconds(1_500_000), 1.5, "progress microseconds to seconds");
  eq(progressSeconds(0), 0, "progress at the start");
  // ffmpeg.wasm's first progress event of a run: INT64_MAX, "no timestamp yet".
  eq(progressSeconds(9223372036854775807), null, "no-timestamp sentinel ignored, not finished");
  eq(progressSeconds(-23_000), null, "negative while the muxer settles ignored");
  // Strict: JSON.stringify(NaN) is "null" too, so eq() would miss a NaN.
  eq(progressSeconds(Number.NaN) === null, true, "N/A ignored");

  // Burned-in captions past the reader cap. 26 copies, each played before its source, then the
  // whole recording: the readers run out, and the first takes the last copies and the recording,
  // playing the copies' stretches twice. Its frames carry a script per layer of ranges that
  // don't overlap, so the recording never shows the copies' captions, nor a copy its source's.
  {
    const copies = Array.from({ length: 26 }, (_, k) => ({ start: 300 - k * 10, end: 302 - k * 10 }));
    const played = [...copies, { start: 0, end: 400 }];
    const plan = assignReaders(played);
    eq(plan.readers.length, MAX_READERS, "the readers capped");
    eq(plan.of.slice(24), [0, 0, 0], "the rest back on the first reader");
    const layers = captionLayers(played, plan);
    eq(layers.filter((l) => l.reader === 0).map((l) => l.ranges), [[0, 24, 25], [26]], "the first reader: its copies, and the recording apart");
    eq(layers.length, MAX_READERS + 1, "a script per layer");
    for (const { ranges: mine } of layers) {
      const apart = mine.every((i) => mine.every((j) => i === j || played[i].end <= played[j].start || played[j].end <= played[i].start));
      assert(apart, `a layer's ranges never overlap in the source (${mine})`);
    }
    // A caption over each copy (2 s each on the edited timeline), one over the recording's start.
    const cue = (start: number, text: string) => ({ start, end: start + 2, lines: [[{ text, start }]] });
    const track = { frame: { width: 1920, height: 1080 }, cues: [...copies.map((_, k) => cue(k * 2, `copy${k + 1}`)), cue(52, "recording")] };
    const tracks = captionTracksByLayer(track, played, plan);
    const said = (k: number) => tracks[k].cues.map((c) => `${c.lines[0][0].text}@${c.start}`);
    eq(said(0), ["copy26@50", "copy25@60", "copy1@300"], "the copies' layer: their own captions, on the source's clock");
    eq(said(1), ["recording@0"], "the recording's: its own alone");
    const paths = layers.map((_, k) => `/cap${k}.ass`);
    const captions = { assPath: paths[0], layerAssPaths: paths.slice(1), fontsDir: "/fonts", displaySize: { width: 1920, height: 1080 } };
    const filter = buildVideoExport(played, { withAudio: false }, {}, captions, undefined, { sourcePath: "/src" }).filter;
    // The copies' layer's frames go to its three ranges, in the source's order; the recording's through its own script.
    assert(
      filter.includes("[0:v]ass=filename=/cap0.ass:fontsdir=/fonts:original_size=1920x1080[cap0]") &&
        filter.includes("[cap0]segment=timestamps=59.716667|299.716667[gr25][gr24][gr0]"),
      `the copies' layer:\n${filter}`
    );
    assert(
      filter.includes("[0:v]ass=filename=/cap1.ass:fontsdir=/fonts:original_size=1920x1080[cap1]") && filter.includes("[cap1]trim=start=-0.016667:end=400.083333"),
      "the recording through its own"
    );
    // In order (every reader under the cap), a script per reader, as before.
    const dup = [{ start: 0, end: 3 }, { start: 2, end: 3 }, { start: 3, end: 8 }];
    eq(captionLayers(dup, assignReaders(dup)), [{ reader: 0, ranges: [0, 2] }, { reader: 1, ranges: [1] }], "a duplicate: one layer per reader");
  }

  console.log("export args: ok");
}

/** A framecrc listing (as ffmpeg writes it) of packets [dts, pts, duration, flags?] in time base `tb`. */
function listing(tb: string, packets: Array<[number | string, number | string, number, string?]>): string {
  const head = ["#software: Lavf61.1.100", `#tb 0: ${tb}`, "#media_type 0: video", "#codec_id 0: h264", "#dimensions 0: 320x48", "#sar 0: 1/1"];
  return [...head, ...packets.map(([dts, pts, d, flags]) => `0, ${String(dts).padStart(10)}, ${String(pts).padStart(10)}, ${String(d).padStart(8)}, 57, 0x05101c2f${flags ? `, ${flags}` : ""}`)].join("\n") + "\n";
}

/** Where a picture ends (lib/pictureEnd.ts), from listings of each kind ffmpeg writes, and the frames it has. */
async function pictureEnds() {
  // MOV, B-frames: shown out of decode order; the last shown ends at 122880/15360 = 8 s (240 frames at 30 fps).
  // A keyframe's flags go unprinted.
  const mov = listing("1/15360", [[119808, 120832, 512, "F=0x0"], [120320, 121344, 512, "F=0x0"], [120832, 122368, 512], [121344, 121856, 512, "F=0x0"]]);
  eq(parsePictureEnd(mov), 8, "MOV: the latest end of a frame, whatever the decode order");
  // An edit list: the frames ahead of its start, and any after its end, flagged discard (0x4) — never shown.
  const edited = listing("1/15360", [[-8704, -7680, 512, "F=0x5"], [-8192, -6656, 512, "F=0x4"], [97792, 98816, 512, "F=0x0"], [98304, 99328, 512, "F=0x0"], [98816, 99840, 512, "F=0x4"]]);
  eq(parsePictureEnd(edited), 99840 / 15360, "an edit list: its last shown frame's end (6.5 s), not a discarded one's");
  // Matroska without block durations: a frame lasts as long as the steps between them.
  eq(parsePictureEnd(listing("1/1000", [[7900, 7900, 0], [7933, 7933, 0], [7967, 7967, 0]])), 8.001, "Matroska: the last frame a step (34 ms here: their median) long");
  eq(parsePictureEnd(listing("1/1000", [[7967, 7967, 0]]), { num: 30, den: 1 }), 7.967 + 1 / 30, "one frame with no duration: a frame of the rate");
  // No timestamp (AV_NOPTS_VALUE), no packet, no listing.
  eq(parsePictureEnd(listing("1/1000", [["-9223372036854775808", "-9223372036854775808", 33], [100, 100, 33]])), 0.133, "a packet with no timestamp is passed over");
  eq([parsePictureEnd(listing("1/1000", [])), parsePictureEnd(""), parsePictureEnd(edited.replace(/F=0x0/g, "F=0x4"))], [null, null, null], "nothing shown: unknown");

  eq(pictureEndArgs("/in.mov", "/out.crc"), ["-sseof", "-3", "-copyts", "-start_at_zero", "-i", "/in.mov", "-map", "0:V:0", "-c", "copy", "-f", "framecrc", "-y", "/out.crc"], "its last 3 s' video packets, timestamps kept on the media's clock");
  eq(pictureEndArgs("/in.mov", "/out.crc", null).slice(0, 4), ["-copyts", "-start_at_zero", "-i", "/in.mov"], "or all of them");
  // Its last seconds first; with nothing shown there, the whole file; a failure (no video stream) is final.
  const runs: string[][] = [];
  const scan = (results: Array<string | null>) => async (args: string[]) => {
    runs.push(args);
    return results[runs.length - 1];
  };
  eq(await measurePictureEnd(scan([mov]), "/in", "/out"), 8, "from its tail");
  eq(runs.length, 1, "one read when the tail shows a frame");
  runs.length = 0;
  eq(await measurePictureEnd(scan([listing("1/15360", []), mov]), "/in", "/out"), 8, "else the whole file");
  eq(runs.map((r) => r.includes("-sseof")), [true, false], "tail, then all");
  runs.length = 0;
  eq(await measurePictureEnd(scan([null, mov]), "/in", "/out"), null, "no video stream: none");
  eq(runs.length, 1, "and not read again");

  // Its frames: those whose middle it reaches. 239 NTSC frames are 239 (in MOV's exact 1/30000 or Matroska's 7.975 s);
  // 240 at 30 fps under 8.01 s of sound are 240 — where the duration's frames (mediaFrames) were 241.
  const ntsc = { num: 30000, den: 1001 };
  eq([pictureFrames((239 * 1001) / 30000, ntsc), pictureFrames(7.975, ntsc), pictureFrames(7.974, ntsc)], [239, 239, 239], "NTSC: 239 frames, whatever the rounding");
  eq([pictureFrames(8, { num: 30, den: 1 }), mediaFrames(8.01, { num: 30, den: 1 }), pictureFrames(8.01, { num: 30, den: 1 })], [240, 241, 240], "240 frames under 8.01 s of sound");
  eq([pictureFrames(7.6667, { num: 30, den: 1 }), pictureFrames(0.001, { num: 30, den: 1 })], [230, 1], "a variable rate's last frame early; at least one");

  // The render's grid ends at the picture's last frame: as if the media ended there.
  const atEnd = [{ start: 5, end: 8 }];
  const picture = (239 * 1001) / 30000;
  const graph = (options: { duration: number; pictureEnd?: number }) => buildVideoExport(atEnd, { withAudio: true, frameRate: ntsc, ...options }).filter;
  eq(graph({ duration: 8, pictureEnd: picture }), graph({ duration: picture }), "the grid on the picture's frames");
  assert(graph({ duration: 8, pictureEnd: picture }) !== graph({ duration: 8 }), "not the duration's");
  console.log("picture end: ok");
}

main();
pictureEnds()
  .then(() => console.log("ALL EXPORT ARGS TESTS PASSED"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
