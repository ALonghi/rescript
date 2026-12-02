/**
 * The speech-recognition models: one weightlift registry for every Whisper
 * checkpoint and Parakeet, plus loading, the WebGPU→WASM fallback and release.
 */
import { pipeline, env, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";
import { ModelManager, type ModelDefinition } from "weightlift";
import { fallbackDevicePolicy, transformersModel } from "weightlift/transformers";
import { en } from "@/lib/i18n/messages/en";
import { MODELS, isCrisperModel, type ModelId, type WhisperModel } from "@/lib/models";
import { post } from "./progress";

/**
 * Where {@link MODELS} entries flagged `local` are served from — an export that
 * has not been published to the Hub yet, sitting in public/models/<id>/.
 * Enabled only for the duration of such a load (see `servedLocally`), because
 * `allowLocalModels` is global: left on, every Hub model would probe this path
 * and 404 for each of its files before falling back.
 */
const LOCAL_MODEL_PATH = "/models/";

/** Parakeet.js pins onnxruntime-web@1.24.1 — keep its WASM on a separate path. */
const PARAKEET_ORT_WASM_PATHS = "/vendor/ort-parakeet/";

/** Device the current ASR pipeline is running on. */
let asrDevice: "webgpu" | "wasm" = "wasm";

export function currentAsrDevice(): "webgpu" | "wasm" {
  return asrDevice;
}

/** The part of an onnxruntime InferenceSession we need to free one. */
type OrtSessionLike = { release?: () => Promise<void> };

export type ParakeetInstance = {
  transcribe: (
    audio: Float32Array,
    sampleRate?: number,
    opts?: {
      returnTimestamps?: boolean;
      timeOffset?: number;
    }
  ) => Promise<{
    utterance_text: string;
    words: Array<{ text: string; start_time: number; end_time: number }>;
  }>;
  /**
   * parakeet.js has no dispose() of its own — it disposes per-call tensors but
   * never the sessions — so unloading it means releasing these by hand. Optional
   * because they are internals, not part of its public surface.
   */
  encoderSession?: OrtSessionLike;
  joinerSession?: OrtSessionLike;
  _onnxPreprocessor?: { session?: OrtSessionLike | null } | null;
};

const PARAKEET_CACHE_DB = "parakeet-cache-db";
const PARAKEET_CACHE_STORE = "file-store";

/** Whether Parakeet ONNX weights already sit in parakeet.js IndexedDB. */
async function isParakeetCached(): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  // Avoid opening (and thereby creating) the DB when nothing has been cached.
  try {
    if (typeof indexedDB.databases === "function") {
      const dbs = await indexedDB.databases();
      if (!dbs.some((d) => d.name === PARAKEET_CACHE_DB)) return false;
    }
  } catch {
    // databases() can throw in private mode; fall through to open().
  }

  const repoId = MODELS.parakeet.repoId;
  // Hub keys: `hf-${repoId}-main--${filename}` (empty subfolder).
  const candidates = [
    `hf-${repoId}-main--encoder-model.int8.onnx`,
    `hf-${repoId}-main--encoder-model.fp16.onnx`,
  ];
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(PARAKEET_CACHE_DB);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
      req.onsuccess = () => resolve(req.result);
    });
    if (!db.objectStoreNames.contains(PARAKEET_CACHE_STORE)) {
      db.close();
      return false;
    }
    const hit = await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction([PARAKEET_CACHE_STORE], "readonly");
      const store = tx.objectStore(PARAKEET_CACHE_STORE);
      let pending = candidates.length;
      let found = false;
      for (const key of candidates) {
        const req = store.get(key);
        req.onsuccess = () => {
          const blob = req.result as Blob | undefined;
          if (blob && blob.size > 1_000_000) found = true;
          pending -= 1;
          if (pending === 0) resolve(found);
        };
        req.onerror = () => reject(req.error ?? new Error("IndexedDB get failed"));
      }
    });
    db.close();
    return hit;
  } catch {
    return false;
  }
}

/**
 * Parakeet via parakeet.js — custom weightlift definition (not transformers.js).
 * WebGPU uses fp16 encoder; WASM int8 is the size / compatibility fallback.
 */
function parakeetModel(): ModelDefinition<ParakeetInstance> {
  return {
    isCached: isParakeetCached,
    dispose: async (model) => {
      await Promise.all([
        model.encoderSession?.release?.(),
        model.joinerSession?.release?.(),
        model._onnxPreprocessor?.session?.release?.(),
      ]);
    },
    load: async ({ progress }) => {
      const { fromHub } = await import("parakeet.js");
      const onProgress = (p: { loaded: number; total: number; file: string }) => {
        if (!p.file) return;
        progress.dispatch({
          type: "progress",
          file: p.file,
          loaded: p.loaded,
          ...(p.total > 0 ? { total: p.total } : {}),
        });
      };
      const common = {
        // nemo128.onnx is NeMo's own featurisation graph (0.1 MB). The "js"
        // alternative is a hand-written mel — its own FFT and slaney filterbank —
        // and any drift from NeMo's exact features degrades every prediction in
        // a way that reads as "the model is just worse".
        preprocessorBackend: "onnx" as const,
        progress: onProgress,
        wasmPaths: PARAKEET_ORT_WASM_PATHS,
      };

      /**
       * Encoder quantisation is a size decision; decoder quantisation is not.
       *
       * In a TDT model the decoder/joint network is what emits tokens, so
       * quantising it lands directly on word accuracy — and it is tiny next to
       * the encoder (fp32 72 MB, fp16 36 MB, int8 18 MB, against 1239 MB for
       * the fp16 encoder). parakeet.js defaults both to int8; taking that
       * default for the decoder traded measurable accuracy for ~1% of the
       * download, so it is set explicitly here instead.
       */
      const device = await fallbackDevicePolicy.pickDevice();
      if (device === "webgpu") {
        try {
          // fp16 encoder + fp32 decoder ≈ 1.31 GB. WebGPU cannot run the int8
          // encoder at all, so fp16 is the only practical encoder here.
          const model = await fromHub(MODELS.parakeet.id, {
            ...common,
            backend: "webgpu",
            encoderQuant: "fp16",
            decoderQuant: "fp32",
          });
          asrDevice = "webgpu";
          return model as ParakeetInstance;
        } catch (err) {
          console.warn(
            "Parakeet WebGPU/fp16 load failed; falling back to WASM int8.",
            err
          );
          fallbackDevicePolicy.preferWasm();
        }
      }

      // int8 encoder + fp16 decoder ≈ 690 MB: the compatibility / size fallback,
      // keeping the decoder off int8 for the reason above.
      const model = await fromHub(MODELS.parakeet.id, {
        ...common,
        backend: "wasm",
        encoderQuant: "int8",
        decoderQuant: "fp16",
      });
      asrDevice = "wasm";
      return model as ParakeetInstance;
    },
  };
}

/**
 * Flip `env.allowLocalModels` on for one model's load and back afterwards.
 *
 * transformers.js resolves local-vs-Hub from global state, so a model served
 * from public/models can only be reached by enabling it — but leaving it
 * enabled makes every Hub model try the local path first and 404 once per
 * file. Scoping it to the load keeps both paths clean.
 */
function servedLocally<T>(definition: ModelDefinition<T>): ModelDefinition<T> {
  const withLocalPath = async <R,>(fn: () => Promise<R>): Promise<R> => {
    const previousAllow = env.allowLocalModels;
    const previousPath = env.localModelPath;
    env.allowLocalModels = true;
    env.localModelPath = LOCAL_MODEL_PATH;
    try {
      return await fn();
    } finally {
      env.allowLocalModels = previousAllow;
      env.localModelPath = previousPath;
    }
  };

  return {
    ...definition,
    load: (ctx) => withLocalPath(() => definition.load(ctx)),
    ...(definition.isCached
      ? { isCached: () => withLocalPath(async () => definition.isCached!()) }
      : {}),
  };
}

/**
 * ASR registry keyed by each model's `id` from MODELS. Definitions are
 * registered up front; loaders only take an id. unloadAll() after a WebGPU
 * loss forces a clean reload on WASM.
 */
const models = new ModelManager({
  models: Object.fromEntries(
    (Object.keys(MODELS) as ModelId[]).map((choice) => {
      const info = MODELS[choice];
      if (info.backend === "parakeet") {
        return [info.id, parakeetModel()];
      }
      const definition = transformersModel<AutomaticSpeechRecognitionPipeline>({
        pipeline,
        task: "automatic-speech-recognition",
        modelId: info.id,
        dtype: info.dtype,
        cacheKey: env.cacheKey ?? "transformers-cache",
        onDevice: (device) => {
          asrDevice = device;
        },
        // Without this, unload() drops the JS reference and nothing else: the
        // ORT sessions — the weights, and on WebGPU the GPU buffers holding
        // them — stay alive with no way left to reach them. See releaseAsr().
        dispose: (transcriber) => transcriber.dispose(),
      });
      return [info.id, info.local ? servedLocally(definition) : definition];
    })
  ),
});
models.subscribe((snap) => {
  const id = snap.loading[0];
  if (!id) return;
  const rec = snap.models[id];
  if (!rec) return;
  post({
    type: "progress",
    message:
      rec.fromCache === true
        ? en["progress.loadingSpeechCache"]
        : en["progress.downloadingSpeech"],
    value: rec.indeterminate ? null : rec.percent,
  });
});

/**
 * CrisperWhisper's prompt scaffolding: mode tags plus the verbatimize / hotword
 * / continuation markers. All sit at the very top of the vocabulary, above the
 * timestamp block.
 */
const CRISPER_PROMPT_TOKENS = [
  ...[1, 2, 3, 4, 5].map((i) => `[verbatim_${i}]`),
  ...[1, 2, 3, 4, 5].map((i) => `[intended_${i}]`),
  "<vtx>",
  "<evtx>",
  "<ctx>",
  "<ectx>",
  "<htx>",
  "<ehtx>",
];

/**
 * Register CrisperWhisper's prompt scaffolding as special so it can never
 * surface as literal text in a transcript.
 *
 * These are the `[verbatim_N]` / `[intended_N]` mode tags and the
 * verbatimize / hotword / context markers — decoder-prompt machinery, not
 * speech. `_decode_asr` skips anything in `all_special_ids`, which is the only
 * hook for keeping them out of the output.
 *
 * This used to carry a second job: raising `all_special_ids.at(-1)` above the
 * whole vocabulary so `decodeWithTimestamps` would stop mistaking `[UM]` and
 * `[UH]` for timestamps. That was a workaround for an upstream bug, now fixed
 * properly in patches/@huggingface%2Ftransformers@4.2.0.patch — see
 * patches/README.md. Only the narrow purpose above remains.
 *
 * Idempotent, so re-running it after a WebGPU-to-WASM reload is harmless.
 */
function markCrisperPromptTokensSpecial(
  transcriber: AutomaticSpeechRecognitionPipeline
): void {
  try {
    // Tokenizer internals are untyped in transformers.js.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tokenizer = transcriber.tokenizer as any;
    const ids = new Set<number>(tokenizer.all_special_ids ?? []);
    const before = ids.size;
    for (const token of CRISPER_PROMPT_TOKENS) {
      const encoded = tokenizer.encode(token, { add_special_tokens: false });
      // Anything that does not map to exactly one id is not the atomic token we
      // are looking for — skip rather than guess.
      if (encoded?.length === 1) ids.add(encoded[0]);
    }
    if (ids.size === before) return;
    // Sorted because the workaround depends on `.at(-1)` being the maximum.
    tokenizer.all_special_ids = [...ids].sort((a, b) => a - b);
  } catch {
    console.warn(
      "Could not mark CrisperWhisper prompt tokens as special; " +
        "word timestamps may fail on the first filler token."
    );
  }
}

export async function getAsr(choice: WhisperModel) {
  const transcriber = await models.load<AutomaticSpeechRecognitionPipeline>(
    MODELS[choice].id
  );
  // Keyed on the checkpoint, not on the prefix: the repair is required by
  // CrisperWhisper's vocabulary layout, so it applies even without one.
  if (isCrisperModel(choice)) {
    markCrisperPromptTokensSpecial(transcriber);
  }
  return transcriber;
}

export async function getParakeet() {
  return models.load<ParakeetInstance>(MODELS.parakeet.id);
}

/**
 * Drop dead WebGPU pipelines and reload on WASM.
 * A lost GPU device invalidates every WebGPU session, so clear the whole
 * ASR cache — not just the model that was running. The aligner is a separate
 * registry and runs on WASM, so it is deliberately untouched.
 */
export async function fallbackAsrToWasm() {
  fallbackDevicePolicy.preferWasm();
  asrDevice = "wasm";
  await models.unloadAll();
  post({
    type: "progress",
    message: en["progress.gpuFallback"],
    value: null,
  });
}

/**
 * Free the ASR model once the last segment has been decoded.
 *
 * Nothing downstream touches it, but forced alignment and diarization both run
 * their own ONNX sessions after this point — so holding the transcriber through
 * them makes the peak the sum of the two rather than the larger. That peak is
 * what WebKit kills the tab over (see the note above `preferWasm()`), and the
 * transcriber is the heaviest thing in the worker by an order of magnitude:
 * Parakeet's fp16 encoder alone is 1.31 GB, against ~240 MB for the largest
 * aligner. On WebGPU those are GPU buffers and this genuinely hands them back.
 * On WASM the heap cannot shrink, so the win is narrower — the aligner
 * allocates into the freed arena instead of growing the heap past it.
 *
 * Losing the weights costs nothing: every transcription starts a fresh worker
 * (see hooks/useTranscriber.ts), so they were never reused across runs anyway.
 * Best-effort — a failure here is wasted memory, not a failed transcript.
 */
export async function releaseAsr(choice: ModelId): Promise<void> {
  try {
    await models.unload(MODELS[choice].id);
  } catch (err) {
    console.warn("Could not release the speech model after transcription.", err);
  }
}
