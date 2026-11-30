#!/usr/bin/env node
// deadline.test.mjs — every one-shot command has a hard deadline (v1.1.1).
//
// Marketplace review (#16029, on a sibling plugin) blocked a plugin whose
// "recurring probe processes have no hard deadline, output cap, or timeout
// cleanup. A stalled local helper leaves that probe permanently running; the
// refresh guards then prevent recovery." The same shape was here: 24 of the 27
// `Process {}` blocks ran bare, the recurring ones behind `.running` guards
// (session, replay, binds, clips, pads, gear) and the writes behind `busy`
// flags — one hung helper kept its tab refreshing, or its toggle busy, until
// the shell restarted. These tests pin the fix:
//   1. every QML file starts no one-shot command without timeout(1) in front,
//   2. a stalled helper is TERM'd at its deadline and KILL'd a second later,
//      together with every descendant it spawned, and never looks like success,
//   3. a healthy command passes through untouched,
//   4. the real read-only commands finish far inside their deadlines, started
//      the way QML starts them,
//   5. every wrapped Process notes its exit under the key it was wrapped with,
//      the busy flags come down in onExited, and status() carries the probe
//      block.
// Producer caps: none added. Every output is bounded by construction — the clip
// listing is `head -50` in gc-replay, the gear and pad inventories are one row
// per UPower / input device, every status verb is one JSON object.
// Run: node --test tests/deadline.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMEOUT = "/usr/bin/timeout";
const bin = (name) => path.join(root, "bin", name);

// Every *.qml file in the plugin, recursively, as [relative path, text].
const qmlFiles = readdirSync(root, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".qml") && !f.includes(".git"))
  .sort()
  .map((f) => [f, readFileSync(path.join(root, f), "utf8")]);
const qml = (name) => {
  const hit = qmlFiles.find(([f]) => f === name || f.endsWith("/" + name));
  assert.ok(hit, `${name} not found`);
  return hit[1];
};
const serviceQml = qml("Service.qml");

// Probe.js is a QML JS library (`.pragma library`), not an ES module: evaluate
// it the way the QML engine does — one shared, stateless scope.
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

// Probe.js is evaluated in its own realm, so its arrays carry another
// Array.prototype; copy them into this one before a strict deepEqual.
const argv = (a) => [...a];
const run = (argv_, timeout = 30_000, env = process.env) =>
  spawnSync(argv_[0], argv_.slice(1), { encoding: "utf8", timeout, env });

const withScript = (source, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "readyroom-deadline-"));
  const file = path.join(dir, "probe.sh");
  writeFileSync(file, source);
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Survivors of a stalled run, counted by the stub's own argv[0] (pgrep -f on a
// marker would also match every shell that merely mentions it).
const survivors = (marker) => {
  let left = "";
  for (let i = 0; i < 20; i++) {
    left = spawnSync("/usr/bin/ps", ["-eo", "args"], { encoding: "utf8" }).stdout
      .split("\n").filter((l) => l.startsWith(marker + " ")).join(", ");
    if (left === "") break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return left;
};

// --- the command QML starts ------------------------------------------------------
test("Probe.wrap: timeout(1) with --kill-after goes in front of the argv", () => {
  assert.deepEqual(argv(Probe.wrap(3000, [bin("gc-pad-probe")])),
    [TIMEOUT, "-k", "1", "3", bin("gc-pad-probe")]);
  // whole seconds, rounded up: a 2.5 s deadline must not shorten to 2
  assert.deepEqual(argv(Probe.wrap(2500, ["wl-copy", "--", "/v/clip.mp4"])),
    [TIMEOUT, "-k", "1", "3", "wl-copy", "--", "/v/clip.mp4"]);
});

test("Probe.script: /bin/bash, the script path, then the probe's own arguments", () => {
  assert.deepEqual(argv(Probe.script(10000, bin("gc-session"), ["status"])),
    [TIMEOUT, "-k", "1", "10", "/bin/bash", bin("gc-session"), "status"]);
  assert.deepEqual(argv(Probe.script(3000, bin("gc-binds"))),
    [TIMEOUT, "-k", "1", "3", "/bin/bash", bin("gc-binds")]);
});

test("deadlines: whole seconds, at least 2 s; actions at least 5 s; the ones with a longer bounded wait of their own", () => {
  for (const [which, ms] of Object.entries(Probe.DEADLINE_MS)) {
    assert.ok(Number.isInteger(ms) && ms % 1000 === 0, `${which}: ${ms} is not whole seconds`);
    assert.ok(ms >= 2000, `${which}: ${ms} ms is under the 2 s floor`);
  }
  // Fire-and-forget actions: a deadline here only bounds a wedged run, so it
  // is generous on purpose.
  for (const key of ["notify", "delete", "copy", "led", "pair"]) {
    assert.ok(Probe.DEADLINE_MS[key] >= 5000, `${key}: an action wants at least 5 s, got ${Probe.DEADLINE_MS[key]}`);
  }
  // gc-rumble sleeps for the effect it plays, which it clamps to 5000 ms: a 5 s
  // deadline would cut a legal test short. 10 s.
  assert.ok(Probe.DEADLINE_MS.rumble > 5000 + 500, "rumble: must outlast the script's own 5 s clamp");
  // gc-gear-probe runs `upower --dump` under a 10 s timeout of its own and
  // answers a hung daemon with a clean empty list; the deadline must let it.
  assert.ok(Probe.DEADLINE_MS.gear >= 12000, "gear: must outlast upower's own 10 s bound");
  // gc-replay arm waits up to 10 s for gsr's socket; disarm up to 10 s for it
  // to exit. gc-binds set polls registration for up to 15 s (3 × (1 s + 16 ×
  // 0.25 s)) and then may restore a backup and reload.
  assert.ok(Probe.DEADLINE_MS.replayAction >= 20000, "replayAction: must outlast the script's 10 s wait");
  assert.ok(Probe.DEADLINE_MS.bindSet >= 20000, "bindSet: must outlast the script's 15 s poll");
  // gc-session release reads DND up to 8 rounds of two 5 s IPC calls when the
  // shell is slow; the claim is kept either way, but cutting it mid-restore is
  // the one thing worth avoiding.
  for (const key of ["sessionAction", "recover"]) {
    assert.ok(Probe.DEADLINE_MS[key] >= 60000, `${key}: a session write wants a minute, got ${Probe.DEADLINE_MS[key]}`);
  }
});

// --- the deadline itself ----------------------------------------------------------
test("a stalled helper is terminated at its deadline, with every descendant, and reports failure", () => {
  const marker = `readyroom-deadline-test-${process.pid}`;
  withScript(
    `#!/bin/bash
# a helper that hangs, with a child of its own hanging alongside
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}: a stalled run must not look like a success`);
    assert.ok(ms >= 900 && ms < 5000, `deadline 1 s + 1 s grace, the run took ${ms} ms`);
    assert.equal(survivors(marker), "", `a descendant of the stalled helper survived: ${survivors(marker)}`);
  });
});

test("a helper that ignores TERM is KILL'd a second later, descendants included — the death the engine reports as code 9", () => {
  const marker = `readyroom-deadline-kill-${process.pid}`;
  withScript(
    `#!/bin/bash
# ignores TERM (so does the child: SIG_IGN survives exec)
trap '' TERM
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    // timeout sends the KILL to its whole process group, itself included, so a
    // direct parent sees it die by SIGKILL — Quickshell's Process reports that
    // as exit code 9 with exit status 1 (QProcess::CrashExit); a shell prints 137.
    assert.ok(r.status === 137 || (r.status === null && r.signal === "SIGKILL"),
      `exit ${r.status} signal ${r.signal}`);
    assert.ok(ms >= 1900 && ms < 6000, `deadline 1 s + 1 s kill grace, the run took ${ms} ms`);
    assert.equal(survivors(marker), "", `a descendant survived the KILL: ${survivors(marker)}`);
  });
});

test("a healthy command passes through untouched: same output, exit 0", () => {
  withScript(`#!/bin/bash\necho '{\"ok\":1}'\n`, (file) => {
    const r = run(Probe.script(3000, file));
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, `{"ok":1}\n`);
    assert.equal(r.stderr, "");
  });
  // and a python helper is exec'd by the kernel through its shebang, not bash
  withScript(`#!/usr/bin/env python3\nprint('{"ok":1}')\n`, (file) => {
    chmodSync(file, 0o755);
    const r = run(Probe.wrap(3000, [file]));
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}: ${r.stderr}`);
    assert.equal(r.stdout, `{"ok":1}\n`);
  });
});

// --- the real commands, started the way QML starts them --------------------------
test("every real read-only command finishes well inside its deadline", async (t) => {
  const scratch = mkdtempSync(path.join(tmpdir(), "readyroom-deadline-real-"));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(scratch, "cache") };
  // A throwaway clip for gc-thumb (ffmpeg is the plugin's optional dependency).
  const clip = path.join(scratch, "clip.mp4");
  const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;
  if (hasFfmpeg) {
    spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x180:rate=15",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", clip], { encoding: "utf8" });
  }
  // key, how QML builds it. Only read-only commands run here: engage/release/
  // recover, arm/disarm/save, delete, bind writes, rumble/led/pair (hardware),
  // wl-copy (the clipboard) and notify (a visible notification) are sized by
  // reasoning and pinned above.
  const plan = [
    ["bootId", () => Probe.wrap(Probe.DEADLINE_MS.bootId, ["cat", "/proc/sys/kernel/random/boot_id"])],
    ["mkdir", () => Probe.wrap(Probe.DEADLINE_MS.mkdir, ["mkdir", "-p", path.join(scratch, "rt")])],
    ["which", () => Probe.wrap(Probe.DEADLINE_MS.which, ["sh", "-c", "command -v mangohud >/dev/null && echo yes || echo no"])],
    ["session", () => Probe.script(Probe.DEADLINE_MS.session, bin("gc-session"), ["status"])],
    ["binds", () => Probe.script(Probe.DEADLINE_MS.binds, bin("gc-binds"), ["status"])],
    ["replay", () => Probe.script(Probe.DEADLINE_MS.replay, bin("gc-replay"), ["status"])],
    ["clips", () => Probe.script(Probe.DEADLINE_MS.clips, bin("gc-replay"), ["clips"])],
    ["pads", () => Probe.wrap(Probe.DEADLINE_MS.pads, [bin("gc-pad-probe")])],
    ["gear", () => Probe.wrap(Probe.DEADLINE_MS.gear, [bin("gc-gear-probe")])],
    ["thumb", () => Probe.script(Probe.DEADLINE_MS.thumb, bin("gc-thumb"), [clip])],
  ];
  try {
    for (const [name, build] of plan) {
      await t.test(name, (t) => {
        const deadlineMs = Probe.DEADLINE_MS[name];
        assert.ok(Number.isInteger(deadlineMs) && deadlineMs > 0, `${name}: no deadline`);
        if (name === "thumb" && !hasFfmpeg) { t.skip("thumb: ffmpeg not installed"); return; }
        // The bare command first: a machine that cannot answer it (no
        // omarchy-shell, no upower, no Hyprland) is skipped, with the reason.
        const wrapped = argv(build());
        const bareArgv = wrapped.slice(4);
        const bare = run(bareArgv, 30_000, env);
        if (bare.error || bare.status !== 0) {
          const why = bare.error ? bare.error.code : `exit ${bare.status}: ${String(bare.stderr || bare.stdout || "").trim().slice(0, 160)}`;
          t.skip(`${name}: not runnable here (${why})`);
          return;
        }
        const t0 = Date.now();
        const r = run(wrapped, 30_000, env);
        const ms = Date.now() - t0;
        assert.equal(r.status, 0, `${name}: exit ${r.status} signal ${r.signal}: ${r.stderr}`);
        // Only `mkdir` is silent; everything else answers on stdout.
        if (name !== "mkdir") assert.ok(r.stdout.length > 0, `${name}: the wrapped run printed nothing`);
        assert.ok(ms * 5 < deadlineMs, `${name}: ${ms} ms against a ${deadlineMs} ms deadline (want >= 5x headroom)`);
      });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// --- the QML side -----------------------------------------------------------------
// The QML files that own a Process, with every `property Process <id>: Process {…}` block.
const processOwners = qmlFiles.filter(([, text]) => /\bProcess \{/.test(text));
const processBlocks = (text) => [...text.matchAll(/property Process (\w+): Process \{\n([\s\S]*?)\n {2}\}/g)]
  .map((m) => ({ id: m[1], body: m[2] }));
// The argv a `<x>.command = Probe.wrap(Probe.DEADLINE_MS.<key>, ` or
// `script("<key>", ` site names, and the key every `root.noteExit("<key>"` records.
const wrapKeys = (text) => new Set([
  ...[...text.matchAll(/Probe\.(?:wrap|script)\(Probe\.DEADLINE_MS\.(\w+), /g)].map((m) => m[1]),
  ...[...text.matchAll(/\bscript\("(\w+)", /g)].map((m) => m[1]),
]);
const noteKeys = (text) => new Set([
  ...[...text.matchAll(/\bnote(?:Exit|ProbeExit)\("(\w+)", /g)].map((m) => m[1]),
]);

test("every QML file that starts a process imports Probe.js, and starts no one-shot command without the wrapper", () => {
  assert.deepEqual(processOwners.map(([f]) => f), [
    "Service.qml", "controllers/GearController.qml", "controllers/PadController.qml",
    "overlay/OverlayController.qml", "replay/BindController.qml", "replay/ClipStore.qml",
    "replay/ReplayController.qml", "session/SessionController.qml",
  ], "the files that own a Process block");
  const bare = [];
  let longLived = 0;
  for (const [f, text] of processOwners) {
    // plain `import`, the form every stock plugin uses; Qt 6.12 rejects `.import`
    assert.match(text, f.includes("/") ? /^import "\.\.\/Probe\.js" as Probe$/m : /^import "Probe\.js" as Probe$/m,
      `${f}: starts processes but does not import Probe.js`);
    text.split("\n").forEach((line, i) => {
      if (!/command(?::| =) \[/.test(line)) return;
      if (/\/\/ (long-lived|unwrapped):/.test(line)) { if (/long-lived/.test(line)) longLived++; return; }
      if (/command(?::| =) Probe\.(?:wrap|script)\(/.test(line)) return;
      bare.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bare, [], "build every Process command through Probe.js; bare:\n  " + bare.join("\n  "));
  // Exactly three watchers are meant to stay running: the inotify hotplug
  // watch, the live pad input stream and the overlay's stats stream. Anything
  // else claiming to be long-lived is a probe that lost its deadline.
  assert.equal(longLived, 3, "expected exactly three // long-lived: commands");
  assert.match(qml("PadController.qml"), /command: \["inotifywait", .*\/\/ long-lived:/);
  assert.match(qml("PadController.qml"), /streamProcess\.command = \[.*\/\/ long-lived:/);
  assert.match(qml("OverlayController.qml"), /statsProcess\.command = \[.*\/\/ long-lived:/);
});

test("every wrapped Process notes its exit under the key it was wrapped with, with the formal (code, status) parameters", () => {
  for (const [f, text] of processOwners) {
    const wrapped = wrapKeys(text);
    for (const key of wrapped) {
      assert.ok(key in Probe.DEADLINE_MS, `${f}: wrapped under "${key}", which has no deadline`);
    }
    assert.deepEqual([...noteKeys(text)].sort(), [...wrapped].sort(),
      `${f}: the keys noted on exit do not match the keys wrapped`);
  }
  // Service.qml owns the counters; the controllers hand their exits over.
  for (const [f, text] of processOwners) {
    if (f === "Service.qml") continue;
    assert.match(text, /^import "\.\.\/Probe\.js" as Probe$/m);
    assert.match(text, /signal probeExited\(string which, string label, int code, int status\)/, `${f}: no probeExited signal`);
    assert.match(text, /root\.probeExited\(which, label, code, status\)/, `${f}: noteExit does not hand the exit to the service`);
    // the deadline notice line the tab shows, both ways timeout(1) reports a kill
    const fn = text.match(/function noteExit\(which, label, code, status\) \{\n([\s\S]*?)\n {2}\}/);
    assert.ok(fn, `${f}: noteExit(which, label, code, status) not found`);
    assert.match(fn[1], /code === 124 \|\| code === 137 \|\| \(code === 9 && status === 1\)/, `${f}: the three deadline signatures`);
    assert.match(fn[1], /root\.(error|lastError) = label \+ " hit its " \+ Probe\.DEADLINE_MS\[which\] \/ 1000 \+ " s limit"/, `${f}: the notice line`);
    // and Service.qml listens
    const type = f.split("/").pop().replace(".qml", "");
    const inst = serviceQml.match(new RegExp(`property ${type} \\w+: ${type} \\{\\n([\\s\\S]*?)\\n {2}\\}`));
    assert.ok(inst, `Service.qml: ${type} is not instantiated`);
    assert.match(inst[1], /onProbeExited: function \(which, label, code, status\) \{ root\.noteProbeExit\(which, label, code, status\) \}/,
      `Service.qml: ${type} exits are not counted`);
  }
  // Every Process block with a command of its own has an onExited that names
  // its parameters (a bare `onExited: root.x()` cannot see the code).
  for (const [f, text] of processOwners) {
    for (const b of processBlocks(text)) {
      if (!/onExited/.test(b.body)) continue;
      assert.match(b.body, /onExited: function \(code, status\)/, `${f}:${b.id}: onExited must be function (code, status)`);
    }
  }
  // The two the service starts itself.
  assert.match(serviceQml, /command: Probe\.wrap\(Probe\.DEADLINE_MS\.mkdir, \["mkdir", "-p", root\.runtimeDir\]\)/);
  assert.match(serviceQml, /command: Probe\.wrap\(Probe\.DEADLINE_MS\.bootId, \["cat", "\/proc\/sys\/kernel\/random\/boot_id"\]\)/);
});

test("the busy flags come down in onExited, so a killed run re-arms every guard", () => {
  const body = (name, id) => {
    const b = processBlocks(qml(name)).find((x) => x.id === id);
    assert.ok(b, `${name}: Process block ${id} not found`);
    return b.body;
  };
  // Flags set before the run, cleared on every exit path (a deadline kill included).
  assert.match(body("GearController.qml", "probeProcess"), /root\.probing = false/);
  assert.match(body("PadController.qml", "probeProcess"), /root\.probing = false/);
  assert.match(body("ClipStore.qml", "listProcess"), /root\.loading = false/);
  assert.match(body("BindController.qml", "setProcess"), /root\.busy = false/);
  assert.match(body("BindController.qml", "clearProcess"), /root\.busy = false/);
  assert.match(body("SessionController.qml", "actionProcess"), /root\.busy = false/);
  assert.match(body("ReplayController.qml", "actionProcess"), /root\.busy = false/);
  // `running` clears on process death, so the `.running` guard that skipped a
  // busy probe lets the next tick through.
  for (const [name, id] of [["SessionController.qml", "probeProcess"], ["ReplayController.qml", "statusProcess"],
    ["BindController.qml", "statusProcess"], ["ClipStore.qml", "listProcess"], ["ClipStore.qml", "thumbProcess"],
    ["PadController.qml", "probeProcess"], ["GearController.qml", "probeProcess"]]) {
    assert.match(qml(name), new RegExp(`if \\(${id}\\.running[^)]*\\) return`), `${name}: ${id} has no running guard`);
  }
  // Loading states belong to "no run has finished yet": once a run has died the
  // tab shows the notice line instead of a loading state that never ends.
  assert.match(qml("GearTab.qml"), /title: root\.ready && root\.gear\.probing \? "Reading gear…" : "No battery gear found"/);
  assert.match(qml("GearTab.qml"), /root\.gear\.error !== ""/);
  assert.match(qml("ReplayTab.qml"), /root\.clips\.loading \? "looking…" : "No clips yet\."/);
  assert.match(qml("ReplayTab.qml"), /root\.clips\.error !== ""/);
});

test("status() carries the probe block: exit codes, failures, deadlines, deadlineMs, and the lastError line", () => {
  for (const key of Object.keys(Probe.DEADLINE_MS)) {
    assert.match(serviceQml, new RegExp(`property int ${key}ProbeExit: -1`), `probe block: no ${key}ProbeExit property`);
  }
  assert.match(serviceQml, /property int probeFailures: 0/);
  assert.match(serviceQml, /property int probeDeadlines: 0/);
  assert.match(serviceQml, /property string lastError: ""/);
  const status = serviceQml.match(/function probeStatus\(\) \{\n([\s\S]*?)\n {2}\}/);
  assert.ok(status, "probeStatus() not found");
  assert.match(status[1], /out\[key \+ "Exit"\] = root\[key \+ "ProbeExit"\]/);
  assert.match(status[1], /failures: root\.probeFailures/);
  assert.match(status[1], /deadlines: root\.probeDeadlines/);
  assert.match(status[1], /deadlineMs: Probe\.DEADLINE_MS/);
  assert.match(serviceQml, /probe: root\.probeStatus\(\)/);
  assert.match(serviceQml, /lastError: root\.lastError/);
  // The counter: every key, both deadline signatures, the notice line.
  const note = serviceQml.match(/function noteProbeExit\(which: string, label: string, code: int, status: int\) \{\n([\s\S]*?)\n {2}\}/);
  assert.ok(note, "noteProbeExit(which, label, code, status) not found");
  assert.match(note[1], /root\[which \+ "ProbeExit"\] = code/);
  assert.match(note[1], /if \(code !== 0\) root\.probeFailures\+\+/);
  assert.match(note[1], /code === 124 \|\| code === 137 \|\| \(code === 9 && status === 1\)/);
  assert.match(note[1], /root\.probeDeadlines\+\+/);
  assert.match(note[1], /root\.lastError = label \+ " hit its " \+ Probe\.DEADLINE_MS\[which\] \/ 1000 \+ " s limit"/);
  assert.doesNotMatch(serviceQml, /onExited:\s*\{/, "onExited must declare its parameters");
});
