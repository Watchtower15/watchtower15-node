import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERSION } from "../src/index.js";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("VERSION is the manifest's version", () => {
  assert.equal(VERSION, manifest.version);
});

test("the version is X.Y.Z", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});
