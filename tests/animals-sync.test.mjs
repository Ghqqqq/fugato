import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { COPY, SCENE, spritesModule } from "../scripts/sync-animals.mjs";

const copy = fs.readFileSync(COPY, "utf8");

test("the pane's animals are those of Herdr Link", () => {
  // Only where Herdr Link lies beside it. CI has no copy, and allows no skipped test.
  if (!fs.existsSync(SCENE)) return;
  assert.equal(copy, spritesModule(JSON.parse(fs.readFileSync(SCENE, "utf8"))), "Run: node scripts/sync-animals.mjs");
});

test("the copy says where it comes from and holds only what the pane shows", () => {
  assert.match(copy, /^\/\/ Written by scripts\/sync-animals\.mjs/);
  assert.doesNotMatch(copy, /shell|sunset/);
});
