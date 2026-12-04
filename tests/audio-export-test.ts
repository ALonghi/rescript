/**
 * Audio tools through the native export engine (electron/audioJob.ts): the
 * checks are in tests/audioExportSuite.ts, shared with the wasm engine's
 * tests/audio-export-wasm-test.ts.
 * Run: bun tests/audio-export-test.ts
 */
import { runAudioExportSuite } from "./audioExportSuite";

runAudioExportSuite("native");
