/**
 * Just enough IndexedDB, in memory, to run lib/projects.ts under Node: object
 * stores keyed by `keyPath`, and transactions that commit once their requests
 * are done — or abort, undoing their writes. Requests settle on a later task,
 * as in a browser, so code that awaits one request before making the next
 * keeps its transaction open.
 *
 * Transactions aren't isolated from one another; tests that need an ordering
 * between a write and a delete arrange it themselves.
 */

type Row = Record<string, unknown>;
type Handler = ((event?: { target: unknown }) => void) | null;

export interface FakeIndexedDb {
  /** Install as `globalThis.indexedDB`. */
  factory: { open(name: string, version: number): FakeRequest };
  /** Committed rows of a store, by key (empty if the store doesn't exist yet). */
  rows(store: string): Map<string, Row>;
  /** Abort the next transaction that writes, with this error (e.g. a full disk). */
  failNextWrite(error: Error): void;
  /**
   * Fail the next `put` request itself with this error. As in a browser, the
   * error reaches the transaction's onerror (event.target = the request)
   * before the transaction aborts, so `tx.error` is still null there.
   */
  failNextPut(error: Error): void;
  /** How many transactions have been started, to tell whether anything was attempted. */
  transactions(): number;
}

class FakeRequest<T = unknown> {
  result: T | undefined = undefined;
  error: Error | null = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
  transaction: FakeTransaction | null = null;
}

class FakeTransaction {
  error: Error | null = null;
  oncomplete: Handler = null;
  onerror: Handler = null;
  onabort: Handler = null;
  private pending = 0;
  private finished = false;
  private wrote = false;
  private readonly undo: Array<() => void> = [];

  constructor(
    private readonly db: FakeDatabase,
    private readonly names: readonly string[]
  ) {
    this.settleLater();
  }

  objectStore(name: string) {
    if (!this.names.includes(name)) throw new Error(`"${name}" is not in this transaction`);
    const rows = this.db.store(name).rows;
    const keyPath = this.db.store(name).keyPath;
    const request = <T>(run: () => T) => this.request(run);
    const write = (key: string, next: Row | undefined) => {
      this.wrote = true;
      const before = rows.get(key);
      this.undo.push(() => (before === undefined ? rows.delete(key) : rows.set(key, before)));
      if (next === undefined) rows.delete(key);
      else rows.set(key, next);
    };
    return {
      get: (key: string) => request(() => copy(rows.get(key))),
      getAll: () => request(() => [...rows.values()].map(copy)),
      getAllKeys: () => request(() => [...rows.keys()]),
      count: (key?: string) => request(() => (key === undefined ? rows.size : rows.has(key) ? 1 : 0)),
      put: (value: Row) =>
        request(() => {
          const failure = this.db.takePutFailure();
          if (failure) throw failure;
          const key = String(value[keyPath]);
          write(key, { ...value });
          return key;
        }),
      delete: (key: string) => request(() => write(key, undefined)),
      openCursor: () =>
        request(() => {
          // Only the upgrade's backfill asks, and only of a fresh, empty store.
          if (rows.size > 0) throw new Error("fake cursors only walk empty stores");
          return null;
        }),
      createIndex: () => undefined,
    };
  }

  private request<T>(run: () => T): FakeRequest<T> {
    if (this.finished) throw new Error("TransactionInactiveError");
    const req = new FakeRequest<T>();
    req.transaction = this;
    this.pending += 1;
    setTimeout(() => {
      this.pending -= 1;
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (err) {
        req.error = err as Error;
        req.onerror?.({ target: req });
        // The request's error event bubbles to the transaction first, while
        // the transaction's own error is still unset; then it aborts.
        if (!this.finished) this.onerror?.({ target: req });
        this.abort(err as Error, { bubbled: true });
      }
      this.settleLater();
    }, 0);
    return req;
  }

  /** Commit once nothing is in flight and the caller has had its turn to ask for more. */
  private settleLater() {
    setTimeout(() => {
      if (this.finished || this.pending > 0) return;
      const failure = this.wrote ? this.db.takeWriteFailure() : null;
      if (failure) {
        this.abort(failure);
        return;
      }
      this.finished = true;
      this.oncomplete?.();
    }, 0);
  }

  private abort(error: Error, { bubbled = false } = {}) {
    if (this.finished) return;
    this.finished = true;
    for (const undo of this.undo.reverse()) undo();
    this.error = error;
    if (!bubbled) this.onerror?.({ target: this });
    this.onabort?.({ target: this });
  }
}

class FakeDatabase {
  version = 0;
  onversionchange: Handler = null;
  onclose: Handler = null;
  transactionCount = 0;
  private readonly stores = new Map<string, { keyPath: string; rows: Map<string, Row> }>();
  private writeFailure: Error | null = null;
  private putFailure: Error | null = null;

  readonly objectStoreNames = {
    contains: (name: string) => this.stores.has(name),
  };

  store(name: string) {
    const store = this.stores.get(name);
    if (!store) throw new Error(`no store "${name}"`);
    return store;
  }

  rows(name: string): Map<string, Row> {
    return this.stores.get(name)?.rows ?? new Map();
  }

  createObjectStore(name: string, { keyPath }: { keyPath: string }) {
    this.stores.set(name, { keyPath, rows: new Map() });
    return { createIndex: () => undefined };
  }

  transaction(names: string | string[]) {
    this.transactionCount += 1;
    return new FakeTransaction(this, typeof names === "string" ? [names] : names);
  }

  close() {}

  failNextWrite(error: Error) {
    this.writeFailure = error;
  }

  failNextPut(error: Error) {
    this.putFailure = error;
  }

  takePutFailure(): Error | null {
    const failure = this.putFailure;
    this.putFailure = null;
    return failure;
  }

  takeWriteFailure(): Error | null {
    const failure = this.writeFailure;
    this.writeFailure = null;
    return failure;
  }
}

function copy<T>(row: T): T {
  return row && typeof row === "object" ? ({ ...row } as T) : row;
}

export function createFakeIndexedDb(): FakeIndexedDb {
  const db = new FakeDatabase();
  return {
    factory: {
      open(_name: string, version: number) {
        const req = new FakeRequest<FakeDatabase>();
        setTimeout(() => {
          req.result = db;
          if (version > db.version) {
            db.version = version;
            req.transaction = new FakeTransaction(db, ["projects", "meta"]);
            req.onupgradeneeded?.();
          }
          req.onsuccess?.();
        }, 0);
        return req;
      },
    },
    rows: (store) => db.rows(store),
    failNextWrite: (error) => db.failNextWrite(error),
    failNextPut: (error) => db.failNextPut(error),
    transactions: () => db.transactionCount,
  };
}
