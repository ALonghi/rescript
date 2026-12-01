/**
 * Export targets: the File System Access save picker (with a fake
 * `showSaveFilePicker` / `FileSystemWritableFileStream` that follows the
 * spec's cursor rules), cancelling the picker, falling back to a download when
 * the user gesture has run out, and `open` being idempotent so the UI can open
 * a target inside the click and hand it to the export.
 */

import { BundleError } from "../lib/bundle/errors";
import {
  chooseBundleDestination,
  createDownloadTarget,
  createFileSystemTarget,
  type ShowSaveFilePicker,
} from "../lib/bundle/targets";
import { ZipReader } from "../lib/bundle/zipReader";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** An in-memory "disk" and a picker that saves to it. */
function fakeFileSystem() {
  const files = new Map<string, Uint8Array>();
  const calls: Array<Record<string, unknown>> = [];
  let answer: "save" | "cancel" | "no-gesture" = "save";
  let failWritesAfter = Infinity;
  /** Like Chromium: confirming the dialog creates the file, truncating an existing one. */
  let truncateOnPick = true;

  const picker: ShowSaveFilePicker = async (options = {}) => {
    calls.push(options as Record<string, unknown>);
    if (answer === "cancel") throw new DOMException("The user aborted a request.", "AbortError");
    if (answer === "no-gesture") {
      throw new DOMException("Must be handling a user gesture to show a file picker.", "SecurityError");
    }
    const name = options.suggestedName ?? "untitled";
    if (truncateOnPick || !files.has(name)) files.set(name, new Uint8Array(0));
    return {
      kind: "file",
      name,
      async getFile() {
        return new Blob([(files.get(name) ?? new Uint8Array(0)) as BlobPart]);
      },
      async remove() {
        files.delete(name);
      },
      async createWritable() {
        // Writes go to a swap buffer; close() swaps it in, abort() drops it.
        let swap = new Uint8Array(0);
        let cursor = 0;
        let writes = 0;
        const put = (data: Uint8Array, at: number) => {
          if (++writes > failWritesAfter) {
            throw new DOMException("The disk is full.", "QuotaExceededError");
          }
          if (at + data.length > swap.length) {
            const grown = new Uint8Array(at + data.length);
            grown.set(swap);
            swap = grown;
          }
          swap.set(data, at);
          cursor = at + data.length;
        };
        return {
          async write(chunk: unknown) {
            if (chunk instanceof Uint8Array) return put(chunk, cursor);
            const c = chunk as { type: string; position?: number; data: Uint8Array };
            assert(c.type === "write", "only write commands are used");
            put(c.data, c.position ?? cursor);
          },
          async seek(position: number) {
            cursor = position;
          },
          async close() {
            files.set(name, swap);
          },
          async abort() {
            swap = new Uint8Array(0);
          },
        } as unknown as FileSystemWritableFileStream;
      },
    } as unknown as FileSystemFileHandle;
  };
  return {
    files,
    calls,
    picker,
    answer: (next: typeof answer) => (answer = next),
    failWritesAfter: (n: number) => (failWritesAfter = n),
    truncateOnPick: (value: boolean) => (truncateOnPick = value),
  };
}

async function main() {
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = { isSecureContext: true };
  const { exportBundle } = await import("../lib/projectBundle");

  const mediaBytes = new Uint8Array(20 * 1024 * 1024 + 5); // spans several 8 MiB chunks
  for (let i = 0; i < mediaBytes.length; i++) mediaBytes[i] = (i * 2654435761) >>> 24;
  const source = {
    name: "Talk.mov",
    mediaKind: "video" as const,
    duration: 30,
    source: "base" as const,
    transcriptLanguage: "en" as const,
    createdAt: 1,
    updatedAt: 2,
    showDeleted: false,
    words: [{ id: 1, text: "hi", start: 0, end: 1, speaker: 0, deleted: false }],
    media: new Blob([mediaBytes], { type: "video/quicktime" }),
    mediaType: "video/quicktime",
  };

  // --- Save picker: streams into the chosen file, CRC patched in place ---
  {
    const fs = fakeFileSystem();
    const target = createFileSystemTarget(fs.picker, "Rescript project");
    assert(target.kind === "file-picker", "kind");
    // Opened early (in the click), then the export's own open reuses it.
    assert((await target.open("Talk.rescript"))?.fileName === "Talk.rescript", "opened");
    const progress: number[] = [];
    const result = await exportBundle(source, {
      includeMedia: true,
      target,
      onProgress: (p) => p.ratio !== null && progress.push(p.ratio),
    });
    assert(result.status === "saved" && result.fileName === "Talk.rescript", "saved");
    assert(fs.calls.length === 1, "the picker is shown once");
    const options = fs.calls[0] as { id?: string; types?: Array<{ accept: Record<string, string[]> }> };
    assert(options.id === "rescript-bundles", "remembers its folder");
    assert(
      JSON.stringify(options.types?.[0].accept) === JSON.stringify({ "application/x-rescript-project": [".rescript"] }),
      "offers the .rescript type"
    );
    const written = fs.files.get("Talk.rescript");
    assert(written && written.length === result.size, "file written at the reported size");
    const zip = await ZipReader.open(new Blob([written as BlobPart]));
    const media = zip.get("media/Talk.mov");
    assert(media, "media entry");
    await zip.verify(media!); // fails unless the header CRC was patched correctly
    const back = new Uint8Array(await (await zip.blob(media!)).arrayBuffer());
    assert(back.length === mediaBytes.length && back.every((b, i) => b === mediaBytes[i]), "media bytes");
    assert(progress.at(-1) === 1 && progress.length >= 3, "progress through the chunks");
  }

  // --- Picker dismissed: cancelled, nothing written ---
  {
    const fs = fakeFileSystem();
    fs.answer("cancel");
    assert((await createFileSystemTarget(fs.picker, "x").open("a.rescript")) === null, "dismissed → null");
    const result = await exportBundle(source, {
      includeMedia: false,
      target: createFileSystemTarget(fs.picker, "x"),
    });
    assert(result.status === "cancelled" && fs.files.size === 0, "dismissed export is cancelled");
  }

  // --- Disk full mid-write: reported, and the swap file is dropped ---
  {
    const fs = fakeFileSystem();
    fs.failWritesAfter(2);
    let error: unknown;
    try {
      await exportBundle(source, { includeMedia: true, target: createFileSystemTarget(fs.picker, "x") });
    } catch (err) {
      error = err;
    }
    assert(error instanceof BundleError && error.code === "no-space", `disk full → no-space (${String(error)})`);
    assert(fs.files.size === 0, "nothing committed");
  }

  // --- Abort mid-export: cancelled, nothing committed ---
  {
    const fs = fakeFileSystem();
    const controller = new AbortController();
    const result = await exportBundle(source, {
      includeMedia: true,
      target: createFileSystemTarget(fs.picker, "x"),
      signal: controller.signal,
      onProgress: (p) => {
        if (p.phase === "writing" && (p.ratio ?? 0) > 0) controller.abort();
      },
    });
    assert(result.status === "cancelled" && fs.files.size === 0, "aborted mid-write");
  }

  // --- A cancelled export doesn't leave an empty file behind… ---
  {
    const fs = fakeFileSystem();
    const target = createFileSystemTarget(fs.picker, "x");
    await target.open("New.rescript");
    assert(fs.files.has("New.rescript"), "the picker created the file");
    await target.abort();
    assert(!fs.files.has("New.rescript"), "the empty file is removed");
  }
  // --- …but never deletes content a non-truncating browser left in place ---
  {
    const fs = fakeFileSystem();
    fs.truncateOnPick(false);
    const previous = new Uint8Array([1, 2, 3]);
    fs.files.set("Old.rescript", previous);
    const target = createFileSystemTarget(fs.picker, "x");
    await target.open("Old.rescript");
    await target.sink.write(new Uint8Array([9, 9]));
    await target.abort();
    assert(fs.files.get("Old.rescript") === previous, "existing bundle untouched");
  }

  // --- chooseBundleDestination picks the save picker in a secure top-level page ---
  {
    const fs = fakeFileSystem();
    const w = { isSecureContext: true, showSaveFilePicker: fs.picker } as Record<string, unknown>;
    w.self = w;
    w.top = w;
    g.window = w;
    const labels = { title: "Export project", fileType: "Rescript project" };
    const chosen = await chooseBundleDestination("Talk.rescript", labels);
    assert(chosen?.kind === "file-picker", "save picker preferred");
    await chosen!.abort();

    // The click's user activation ran out: fall back to a download instead of failing.
    fs.answer("no-gesture");
    const fallback = await chooseBundleDestination("Talk.rescript", labels);
    assert(fallback?.kind === "download", "falls back to a download");

    // Dismissed: null.
    fs.answer("cancel");
    assert((await chooseBundleDestination("Talk.rescript", labels)) === null, "dismissed → null");

    // In a cross-origin frame, or an insecure page, or a browser without the API: download.
    w.top = {};
    assert((await chooseBundleDestination("a", labels))?.kind === "download", "framed → download");
    g.window = { isSecureContext: false, showSaveFilePicker: fs.picker };
    assert((await chooseBundleDestination("a", labels))?.kind === "download", "insecure → download");
    g.window = { isSecureContext: true };
    assert((await chooseBundleDestination("a", labels))?.kind === "download", "no API → download");
  }

  // --- open() is idempotent on every target ---
  {
    const target = createDownloadTarget(() => {});
    const a = await target.open("one.rescript");
    const b = await target.open("two.rescript");
    assert(a?.fileName === "one.rescript" && b?.fileName === "one.rescript", "first answer sticks");
  }

  console.log("ALL BUNDLE TARGET TESTS PASSED");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
