/**
 * Worker-wide runtime setup for transformers.js and onnxruntime. The entry file
 * imports this first, so it runs before any model module is evaluated.
 */
import { env } from "@huggingface/transformers";
import { fallbackDevicePolicy } from "weightlift/transformers";
import { installFetchRetry } from "@/lib/network";

/**
 * Weight downloads are the longest-running fetches in the app (over a gigabyte
 * for Parakeet on WebGPU), so a momentary drop anywhere in one used to fail the
 * whole transcription with a bare "Failed to fetch". Retry them.
 *
 * parakeet.js and onnxruntime call the global, which the install replaces.
 * transformers.js does not: it binds `globalThis.fetch` into `env.fetch` when its
 * module is first evaluated — which, imports being hoisted, is already done by
 * the time this line runs — so it has to be pointed at the wrapper by hand.
 */
env.fetch = installFetchRetry(self as unknown as { fetch: typeof fetch });

env.allowLocalModels = false;

const ORT_WASM_PATHS = "/vendor/ort/";

// Serve onnxruntime-web WASM from our own origin (offline friendly).
if (env.backends?.onnx?.wasm) {
  env.backends.onnx.wasm.wasmPaths = ORT_WASM_PATHS;
}

/**
 * WebKit — Safari everywhere, plus every browser on iOS — kills the tab for
 * memory far sooner than Chromium ("This webpage was reloaded because it was
 * using significant memory"), and onnxruntime's WebGPU path is what pushes it
 * over. That path loads the JSEP build (26 MB of wasm against 13 MB for the
 * plain threaded one, all compiled up front by JSC) and then uploads every
 * weight into Metal buffers during session creation, which is precisely where
 * the reload lands. Staying on WASM costs throughput but is the difference
 * between finishing a transcript and losing the tab mid-run.
 *
 * Sniffed rather than feature-detected on purpose: there is nothing to detect.
 * WebGPU is present and functional here — it is the memory ceiling around it
 * that differs, and no API reports that. `vendor` is frozen to Apple's string
 * across WebKit, which is the exact set of engines affected.
 */
if (/apple/i.test(navigator.vendor)) {
  fallbackDevicePolicy.preferWasm();
}
