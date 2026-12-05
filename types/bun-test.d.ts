/**
 * The one part of Bun's `bun:test` the tests use: `mock.module`, which swaps
 * a module (here `node:fs`) for a fake before the code under test imports
 * it, to fail one call on purpose (tests/temp-sessions-faults-test.ts).
 * Bun's own type definitions (@types/bun) aren't a dependency.
 */
declare module "bun:test" {
  export const mock: {
    module(id: string, factory: () => Record<string, unknown>): void;
  };
}
