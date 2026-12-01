import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { createFileProbeCache } from "./file-probe-cache";

test("a completed probe notifies only subscribers of its own path", () => {
  const cache = createFileProbeCache(8);
  let aRuns = 0;
  let bRuns = 0;
  effect(() => {
    cache.read("/tmp/probe-a");
    aRuns++;
  });
  effect(() => {
    cache.read("/tmp/probe-b");
    bRuns++;
  });
  expect(aRuns).toBe(1);
  expect(bRuns).toBe(1);
  aRuns = 0;
  bRuns = 0;

  cache.complete("/tmp/probe-a", { exists: false });
  expect(aRuns).toBe(1);
  expect(bRuns).toBe(0);

  cache.complete("/tmp/probe-b", { exists: true, size: 12 });
  expect(aRuns).toBe(1);
  expect(bRuns).toBe(1);
});

test("probe cache refreshes reads and evicts the least recently used entry at its limit", () => {
  const cache = createFileProbeCache(3);
  cache.complete("/tmp/probe-a", { exists: false });
  cache.complete("/tmp/probe-b", { exists: false });
  cache.complete("/tmp/probe-c", { exists: false });

  cache.read("/tmp/probe-a");
  cache.complete("/tmp/probe-d", { exists: false });

  expect(cache.size()).toBe(3);
  expect(cache.peek("/tmp/probe-b")).toBeUndefined();
  expect(cache.peek("/tmp/probe-a")?.exists).toBe(false);
  expect(cache.peek("/tmp/probe-c")?.exists).toBe(false);
  expect(cache.peek("/tmp/probe-d")?.exists).toBe(false);
});

test("probe cache keeps in-flight entries while evicting completed ones", () => {
  const pinned = new Set(["/tmp/probe-in-flight"]);
  const cache = createFileProbeCache(2, (path) => pinned.has(path));
  let inFlightRuns = 0;
  effect(() => {
    cache.read("/tmp/probe-in-flight");
    inFlightRuns++;
  });
  inFlightRuns = 0;

  cache.complete("/tmp/probe-a", { exists: false });
  cache.complete("/tmp/probe-b", { exists: false });
  expect(cache.size()).toBe(2);
  expect(cache.peek("/tmp/probe-a")).toBeUndefined();

  pinned.delete("/tmp/probe-in-flight");
  cache.complete("/tmp/probe-in-flight", { exists: true, size: 8 });
  expect(inFlightRuns).toBe(1);
  expect(cache.peek("/tmp/probe-in-flight")?.size).toBe(8);
});

test("probe cache merge preserves stat fields while adding dimensions", () => {
  const cache = createFileProbeCache(4);
  cache.complete("/tmp/probe-video", { exists: true, size: 128 });
  let runs = 0;
  effect(() => {
    cache.read("/tmp/probe-video");
    runs++;
  });
  runs = 0;

  cache.merge("/tmp/probe-video", { width: 1080, height: 1920 });

  expect(runs).toBe(1);
  expect(cache.peek("/tmp/probe-video")).toEqual({ exists: true, size: 128, width: 1080, height: 1920 });
});
