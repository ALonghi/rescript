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
        return new Promise<boolean>((resolve) => (finishFlush = () => resolve(true)));
      },
      () => (quits += 1),
      () => {
        throw new Error("nothing unsaved to ask about");
      }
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
        return true;
      },
      () => (quits += 1),
      async () => false
    );
    assert((await quitFlush.flush()) === true, "the install may go ahead");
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
      () => new Promise<boolean>((resolve) => (finishFlush = () => resolve(true))),
      () => (quits += 1),
      async () => false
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
      () => (quits += 1),
      async () => false
    );
    assert(quitFlush.beforeQuit() === false, "held");
    await tick();
    assert(quits === 1, "quits anyway");
  }

  {
    // Edits a window couldn't save: ask first. Staying cancels the quit, and
    // the next quit saves (and asks) again.
    let flushes = 0;
    let quits = 0;
    let asked = 0;
    let answer = false;
    const counts = () => ({ flushes, quits, asked });
    const quitFlush = createQuitFlush(
      async () => {
        flushes += 1;
        return false;
      },
      () => (quits += 1),
      async () => {
        asked += 1;
        return answer;
      }
    );
    assert(quitFlush.beforeQuit() === false, "held");
    await tick();
    assert(counts().asked === 1 && counts().quits === 0, "asked, and staying doesn't quit");
    assert(quitFlush.beforeQuit() === false, "the next quit is held again");
    await tick();
    assert(counts().flushes === 2 && counts().asked === 2, "and saves and asks again");
    assert(counts().quits === 0, "still staying");
    answer = true;
    assert(quitFlush.beforeQuit() === false, "held once more");
    await tick();
    assert(counts().quits === 1, "quitting anyway resumes the quit");
    assert(quitFlush.beforeQuit() === true, "which then goes through");
  }

  {
    // The same for installing an update: staying means no install.
    let answer = false;
    const quitFlush = createQuitFlush(
      async () => false,
      () => {},
      async () => answer
    );
    assert((await quitFlush.flush()) === false, "no install while the user stays");
    assert(quitFlush.beforeQuit() === false, "nor a quit without asking again");
    answer = true;
    await tick();
    assert((await quitFlush.flush()) === true, "installs once they agree");
  }

  {
    // The question doesn't hold up the app (it isn't a modal box): while it's
    // up, another quit, or the updater's install, waits for the same answer.
    let asked = 0;
    let quits = 0;
    let answer: (quit: boolean) => void = () => {};
    const quitFlush = createQuitFlush(
      async () => false,
      () => (quits += 1),
      () => {
        asked += 1;
        return new Promise<boolean>((resolve) => (answer = resolve));
      }
    );
    assert(quitFlush.beforeQuit() === false, "held");
    await tick();
    assert(asked === 1, "asked");
    assert(quitFlush.beforeQuit() === false, "a second quit is held too");
    const install = quitFlush.flush();
    await tick();
    assert(asked === 1, "and nobody is asked twice");
    answer(true);
    assert((await install) === true, "the install has the answer");
    await tick();
    assert(quits === 1, "the quit resumes once");
    assert(quitFlush.beforeQuit() === true, "and goes through");
  }

  {
    // A question that can't be put (the box failed): the edits are kept, and
    // the next quit tries again. Nothing rejects.
    let asked = 0;
    let quits = 0;
    let fails = true;
    const quitFlush = createQuitFlush(
      async () => false,
      () => (quits += 1),
      () => {
        asked += 1;
        if (asked === 1) throw new Error("no box at all");
        return fails ? Promise.reject(new Error("the box failed")) : Promise.resolve(true);
      }
    );
    assert((await quitFlush.flush()) === false, "thrown: staying");
    assert((await quitFlush.flush()) === false, "rejected: staying");
    fails = false;
    assert(quitFlush.beforeQuit() === false, "the next quit is held");
    await tick();
    assert(asked === 3 && quits === 1, "asked again, and quits");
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
    const requests = createFlushRequests(1_000);
    const asked: number[] = [];
    const all = requests.request([(id) => asked.push(id), (id) => asked.push(id)]);
    requests.answer(asked[0], true);
    requests.answer(asked[1], false);
    assert((await all) === false, "one window with unsaved edits makes the answer false");
    const legacy: number[] = [];
    const again = requests.request([(id) => legacy.push(id)]);
    requests.answer(legacy[0]);
    assert((await again) === true, "an answer without a result counts as saved");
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
