import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { KERNEL_VERSION } from "../src/index.js";
import * as version from "../src/version.js";

test("KERNEL_VERSION is the version in package.json", async () => {
  // dist/test/version.test.js -> the package root.
  const manifest = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  const lock = JSON.parse(
    await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"),
  ) as { version: string };
  assert.equal(KERNEL_VERSION, manifest.version);
  assert.equal(lock.version, manifest.version);
  assert.match(KERNEL_VERSION, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
  assert.equal(version.KERNEL_VERSION, KERNEL_VERSION);
});
