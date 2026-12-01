/**
 * The desktop app's save-before-quit handshake (electron/quitFlush.ts): the
 * first quit is held while windows save, then resumed exactly once; a hung
 * window can't hold it past the timeout; later quits go straight through.
 */

import { createFlushRequests, createQuitFlush } from "../electron/quitFlush";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  // ── Holding and resuming the quit ─────────────────────────────────────────

  {
    let flushes = 0;
    let quits = 0;
    // Read through calls, so assertions don't narrow the counts.
    const counts = () => ({ flushes, quits });
    let finishFlush = () => {};
    const quitFlush = createQuitFlush(
      () => {
        flushes += 1;
        return new Promise<void>((resolve) => (finishFlush = resolve));
      },
      () => (quits += 1)
    );
    assert(quitFlush.beforeQuit() === false, "the first quit is held");
    assert(quitFlush.beforeQuit() === false, "so is a second one while saving");
    assert(counts().flushes === 1, "windows are asked to save once");
    await tick();
    assert(counts().quits === 0, "nothing resumes before they answer");
    finishFlush();
    await tick();
    assert(counts().quits === 1, "the quit resumes once, however many were held");
    assert(quitFlush.beforeQuit() === true, "the resumed quit goes through");
    assert(quitFlush.beforeQuit() === true, "and so does any later one");
    assert(counts().flushes === 1 && counts().quits === 1, "without saving or quitting again");
  }

  {
    // Installing an update flushes first and quits by itself.
    let flushes = 0;
    let quits = 0;
    const quitFlush = createQuitFlush(
      async () => {
        flushes += 1;
      },
      () => (quits += 1)
    );
    await quitFlush.flush();
    await quitFlush.flush();
    assert(flushes === 1, "one save before installing");
    assert(quits === 0, "the installer does the quitting");
    assert(quitFlush.beforeQuit() === true, "its quit isn't held");
  }

  {
    // A quit arriving while the updater's save is under way is resumed too.
    let quits = 0;
    let finishFlush = () => {};
    const quitFlush = createQuitFlush(
      () => new Promise<void>((resolve) => (finishFlush = resolve)),
      () => (quits += 1)
    );
    const saving = quitFlush.flush();
    assert(quitFlush.beforeQuit() === false, "held while saving");
    finishFlush();
    await saving;
    await tick();
    assert(quits === 1, "resumed after");
  }

  {
    // A failed save doesn't keep the app open.
    let quits = 0;
    const quitFlush = createQuitFlush(
      () => Promise.reject(new Error("renderer crashed")),
      () => (quits += 1)
    );
    assert(quitFlush.beforeQuit() === false, "held");
    await tick();
    assert(quits === 1, "quits anyway");
  }

  // ── Collecting answers ────────────────────────────────────────────────────

  {
    const requests = createFlushRequests(1_000);
    const asked: number[] = [];
    let done = false;
    const all = requests
      .request([(id) => asked.push(id), (id) => asked.push(id)])
      .then(() => (done = true));
    assert(asked.length === 2 && asked[0] !== asked[1], "each window gets its own request id");
    requests.answer(asked[0]);
    await tick();
    assert(!done, "one answer isn't enough");
    requests.answer(asked[0]);
    await tick();
    assert(!done, "the same window answering twice doesn't count twice");
    requests.answer("nonsense");
    requests.answer(asked[1]);
    await all;
    assert(done, "done once every window answered");
  }

  {
    const requests = createFlushRequests(50);
    const started = Date.now();
    let late = 0;
    await requests.request([() => {}, (id) => (late = id)]);
    const waited = Date.now() - started;
    assert(waited >= 40 && waited < 1_000, `a window that never answers is waited for ~50ms (${waited}ms)`);
    requests.answer(late); // too late: ignored
  }

  {
    const requests = createFlushRequests(10_000);
    const started = Date.now();
    await requests.request([]);
    await requests.request([
      () => {
        throw new Error("window already gone");
      },
    ]);
    assert(Date.now() - started < 100, "no windows, or unreachable ones, aren't waited for");
  }

  console.log("ALL QUIT FLUSH TESTS PASSED");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
