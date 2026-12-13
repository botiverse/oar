/* oxlint-disable max-statements -- Each test compares many versions of one map against a plain Map. */
import { expect, test } from "vitest";
import { hashOf, PersistentMap } from "../packages/oar/src/shared/persistent-map.js";

/** Small deterministic PRNG so a failure names its seed. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D_2B_79_F5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function expectSame(map: PersistentMap<number>, model: ReadonlyMap<string, number>): void {
  expect(map.size).toBe(model.size);
  expect([...map]).toEqual([...model]);
  expect([...map.keys()]).toEqual([...model.keys()]);
  expect([...map.values()]).toEqual([...model.values()]);
  const visited: [string, number][] = [];
  map.forEach((value, key, self) => {
    expect(self).toBe(map);
    visited.push([key, value]);
  });
  expect(visited).toEqual([...model]);
}

test("persistent map: get, has, size and insertion-ordered iteration match Map over random sets and overwrites", () => {
  for (const seed of [1, 2, 3]) {
    const random = rng(seed);
    let map = PersistentMap.empty<number>();
    const model = new Map<string, number>();
    for (let step = 0; step < 4000; step += 1) {
      const key = `toolu_${String(Math.floor(random() * 2500))}`;
      const value = Math.floor(random() * 4);
      map = map.set(key, value);
      model.set(key, value);
      expect(map.get(key), `seed ${String(seed)} step ${String(step)}`).toBe(value);
    }
    expectSame(map, model);
    for (const key of model.keys()) {
      expect(map.has(key)).toBe(true);
      expect(map.get(key)).toBe(model.get(key));
    }
    expect(map.has("toolu_missing")).toBe(false);
    expect(map.get("toolu_missing")).toBeUndefined();
  }
});

test("persistent map: every earlier version keeps its own entries after thousands of later inserts", () => {
  const versions = [PersistentMap.empty<number>()];
  for (let index = 0; index < 5000; index += 1) {
    versions.push((versions.at(-1) ?? PersistentMap.empty<number>()).set(`toolu_${String(index)}`, index));
  }
  // Overwrite early keys too: that copies paths an old version still uses.
  let last = versions.at(-1) ?? PersistentMap.empty<number>();
  for (let index = 0; index < 5000; index += 7) {
    last = last.set(`toolu_${String(index)}`, -index);
  }
  for (const [size, version] of versions.entries()) {
    expect(version.size).toBe(size);
    expect(version.get(`toolu_${String(size)}`)).toBeUndefined();
    expect(version.get(`toolu_${String(size - 1)}`)).toBe(size === 0 ? undefined : size - 1);
  }
  for (const size of [0, 1, 33, 1024, 4999, 5000]) {
    expect([...(versions[size] ?? PersistentMap.empty<number>())]).toEqual(Array.from({ length: size }, (_, index) => [`toolu_${String(index)}`, index]));
  }
  expect(last.size).toBe(5000);
  expect(last.get("toolu_7")).toBe(-7);
  expect(last.get("toolu_8")).toBe(8);
  expect([...last.keys()][7]).toBe("toolu_7");
});

test("persistent map: setting the identical value returns the same map; a new value for a known key keeps its position", () => {
  const path = ["toolu_task"];
  const map = PersistentMap.empty<readonly string[]>().set("toolu_a", path).set("toolu_b", path);
  expect(map.set("toolu_a", path)).toBe(map);
  const moved = map.set("toolu_a", ["toolu_other"]);
  expect(moved).not.toBe(map);
  expect(moved.size).toBe(2);
  expect([...moved]).toEqual([["toolu_a", ["toolu_other"]], ["toolu_b", ["toolu_task"]]]);
  expect(map.get("toolu_a")).toBe(path);
});

test("persistent map: keys with a whole-hash collision, or sharing the low 30 hash bits, stay distinct", () => {
  // Found by search over `toolu_<n>`; the hash assertions say when they need refreshing.
  expect(hashOf("toolu_132789")).toBe(hashOf("toolu_729192"));
  expect(hashOf("toolu_54272") & 0x3F_FF_FF_FF).toBe(hashOf("toolu_76405") & 0x3F_FF_FF_FF);
  expect(hashOf("toolu_54272")).not.toBe(hashOf("toolu_76405"));
  const model = new Map<string, number>();
  let map = PersistentMap.empty<number>();
  for (const [index, key] of ["toolu_132789", "toolu_54272", "toolu_729192", "toolu_76405", "toolu_1"].entries()) {
    map = map.set(key, index);
    model.set(key, index);
  }
  const before = map;
  map = map.set("toolu_729192", 10).set("toolu_76405", 11);
  model.set("toolu_729192", 10).set("toolu_76405", 11);
  expectSame(map, model);
  expect(before.get("toolu_729192")).toBe(2);
  expect(before.get("toolu_76405")).toBe(3);
  expect(before.get("toolu_132789")).toBe(0);
  expect(map.has("toolu_2")).toBe(false);
});

test("persistent map: the shared empty value is never changed", () => {
  const empty = PersistentMap.empty<number>();
  const filled = empty.set("toolu_a", 1);
  expect(empty.size).toBe(0);
  expect([...empty]).toEqual([]);
  expect(PersistentMap.empty<number>().get("toolu_a")).toBeUndefined();
  expect(filled.size).toBe(1);
});
