import assert from 'node:assert/strict';

/** Minimal expect-style assertions backed by node:assert/strict. */
export function expect(actual: unknown) {
  return {
    toBe(expected: unknown): void {
      assert.strictEqual(actual, expected);
    },
    toBeNull(): void {
      assert.strictEqual(actual, null);
    },
    toEqual(expected: unknown): void {
      assert.deepStrictEqual(actual, expected);
    },
    toBeCloseTo(expected: number, decimals = 2): void {
      const tolerance = 10 ** (-decimals) / 2 + 1e-9;
      assert.ok(
        Math.abs(Number(actual) - expected) <= tolerance,
        `Expected ${actual} to be close to ${expected} (${decimals} decimals)`
      );
    },
    toBeGreaterThan(expected: number): void {
      assert.ok(Number(actual) > expected, `Expected ${actual} > ${expected}`);
    },
    toBeLessThan(expected: number): void {
      assert.ok(Number(actual) < expected, `Expected ${actual} < ${expected}`);
    },
    toBeLessThanOrEqual(expected: number): void {
      assert.ok(Number(actual) <= expected, `Expected ${actual} <= ${expected}`);
    },
    toBeGreaterThanOrEqual(expected: number): void {
      assert.ok(Number(actual) >= expected, `Expected ${actual} >= ${expected}`);
    },
    toHaveLength(expected: number): void {
      assert.strictEqual((actual as { length: number }).length, expected);
    },
    toMatch(regex: RegExp): void {
      assert.match(String(actual), regex);
    },
    toThrow(errorClass?: new (...args: never[]) => Error): void {
      if (errorClass) assert.throws(actual as () => unknown, errorClass);
      else assert.throws(actual as () => unknown);
    }
  };
}
