#!/usr/bin/env node
// status.test.mjs — what `omarchy-shell readyroom status` reports about itself.
//
// v1.1.1: status.version was a hand-copied "1.0.0" while the manifest said
// 1.1.0, so every live check that read it was misled. The manifest is now the
// only source: the service reads manifest.json at mount and reports what it
// says. These tests pin that, and that the manifest, the README and this
// plugin agree on the version.
// Run: node --test tests/status.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const serviceQml = readFileSync(path.join(root, "Service.qml"), "utf8");
const manifestText = readFileSync(path.join(root, "manifest.json"), "utf8");
const manifest = JSON.parse(manifestText);

test("status.version is read from manifest.json, never typed into Service.qml", () => {
  const at = serviceQml.indexOf("function statusJson()");
  assert.ok(at > 0, "statusJson() not found");
  const body = serviceQml.slice(at, serviceQml.indexOf("\n  }\n", at));
  assert.match(body, /version: root\.version/);
  // A literal here is the bug: it lags the manifest and misleads every live check.
  assert.doesNotMatch(serviceQml, /version:\s*"\d+\.\d+\.\d+"/, "Service.qml hardcodes a version string");
  // The manifest is read through the plugin's own pluginDir, the way every
  // other file in the plugin is reached.
  assert.match(serviceQml, /path: root\.pluginDir \+ "\/manifest\.json"/);
  assert.match(serviceQml, /onLoaded: root\.version = root\.manifestVersion\(text\(\)\)/);
});

test("manifestVersion(): the manifest's version, or \"\" when it cannot be read", () => {
  const m = serviceQml.match(/function manifestVersion\(text\) \{\n([\s\S]*?)\n  \}/);
  assert.ok(m, "manifestVersion(text) not found in Service.qml");
  const manifestVersion = vm.runInNewContext(`(function (text) {${m[1]}\n})`);
  assert.equal(manifestVersion(manifestText), manifest.version, "does not return the manifest's own version");
  assert.equal(manifestVersion('{"version":"9.9.9"}'), "9.9.9");
  assert.equal(manifestVersion("not json"), "");
  assert.equal(manifestVersion("{}"), "", "a manifest without a version must not invent one");
  assert.equal(manifestVersion('{"version":3}'), "3", "typed as a string, whatever JSON says");
});

test("the release is v1.1.1 everywhere a human or a script may look", () => {
  assert.equal(manifest.version, "1.1.1", "manifest.json version");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  // The README's changelog entry for this release, in the format the owner's
  // other plugins use (## Changelog / ### vX.Y.Z), and the status line.
  assert.match(readme, /\n## Changelog\n[\s\S]*\n### v1\.1\.1\n/);
  assert.match(readme, /\*\*Status: v1\.1\.1\.\*\*/);
  // Every release the README lists is one the manifest has reached.
  for (const m of readme.matchAll(/\n### v(\d+\.\d+\.\d+)\n/g)) {
    assert.ok(m[1] <= manifest.version, `README lists v${m[1]} but the manifest is at ${manifest.version}`);
  }
});
