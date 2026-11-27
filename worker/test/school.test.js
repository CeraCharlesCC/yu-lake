import test from "node:test";
import assert from "node:assert/strict";
import { createSchoolFromFeed } from "../src/index.js";

test("feed text produces only a compact fish-school state", () => {
  const secret = "これは保存も共有もしない餌の文章";
  const school = createSchoolFromFeed(secret, 1_000_000);

  assert.deepEqual(Object.keys(school).sort(), [
    "ancestorId", "bornAt", "count", "expiresAt", "id", "size", "species"
  ]);
  assert.equal(school.ancestorId, "yu-lake-founder");
  assert.equal(school.species, "yu");
  assert.ok(school.count >= 2 && school.count <= 6);
  assert.ok(school.size >= 0.72 && school.size <= 1.42);
  assert.equal(school.bornAt, 1_000_000);
  assert.ok(school.expiresAt > school.bornAt);
  assert.ok(!JSON.stringify(school).includes(secret));
});

test("longer feed is bounded and invalid feed is rejected", () => {
  const school = createSchoolFromFeed("あ".repeat(500), 10_000);
  assert.equal(school.expiresAt - school.bornAt, 48 * 60 * 60_000);
  const short = createSchoolFromFeed("あ", 10_000);
  const medium = createSchoolFromFeed("あ".repeat(250), 10_000);
  assert.equal(short.expiresAt - short.bornAt, 30 * 60_000);
  assert.ok(short.expiresAt < medium.expiresAt && medium.expiresAt < school.expiresAt);
  assert.throws(() => createSchoolFromFeed(" ", 10_000));
  assert.throws(() => createSchoolFromFeed("あ".repeat(501), 10_000));
});

test("every feed creates yu, regardless of its content", () => {
  for (const text of ["ゆ", "しぃし", "paper", "水面", "hello", "123"]) {
    assert.equal(createSchoolFromFeed(text).species, "yu");
  }
});
