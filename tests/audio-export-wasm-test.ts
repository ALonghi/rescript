/**
 * Audio tools through the ffmpeg.wasm export engine, driven the way
 * lib/ffmpeg.ts drives it: the checks are in tests/audioExportSuite.ts,
 * shared with the native engine's tests/audio-export-test.ts.
 * Run: bun tests/audio-export-wasm-test.ts
 */
import { runAudioExportSuite } from "./audioExportSuite";

runAudioExportSuite("wasm");
