import { test } from "node:test";
import assert from "node:assert/strict";
import { newGameSeed } from "./rooms.js";

test("a host's new game seed names the host and a 128-bit random id", () => {
  const key = "uhCAkVNjcdnXfoExk87X1hKArKH43bZnAidlsSgqBqeGvFpOPiUCT";
  const seed = newGameSeed(key);
  assert.match(seed, /^g1\.uhCAk[A-Za-z0-9_-]+\.[0-9a-f]{32}$/);
  assert.equal(seed.split(".")[1], key);
});

test("a host's new game seeds don't repeat", () => {
  const seeds = new Set(Array.from({ length: 1000 }, () => newGameSeed("uhCAkhost")));
  assert.equal(seeds.size, 1000);
});
