.pragma library
// Probe.js — how this plugin starts a one-shot command. Pure JS so the command
// shape and the deadlines are unit-tested without QML (tests/deadline.test.mjs).
//
// v1.1.1, marketplace review #16029 (on a sibling plugin): probe runs had no
// hard deadline, so a stalled helper kept its probe "running" forever and the
// `.running` guards never let it recover. Every one-shot command now goes
// through timeout(1):
//
//   timeout -k 1 <deadline> /bin/bash <script> [args]         script(ms, path, args)
//   timeout -k 1 <deadline> <python helper | binary> [args]   wrap(ms, argv)
//
// timeout puts itself and the command in one process group; at the deadline the
// whole group gets SIGTERM, a second later SIGKILL — a stalled helper takes its
// children with it. The run then ends one of two ways, both counted by the
// hosts: timeout exits 124 when its TERM took, or dies by the SIGKILL it sent
// its own group when it did not (the engine reports that as exit code 9 with
// exit status 1, QProcess::CrashExit; a shell would print 137). Either way the
// partial output fails the JSON parse, and `running` clears on process death,
// which re-arms every `.running` guard for the next tick. Exit codes and
// deadline hits are recorded per command in Service.qml (noteProbeExit) and
// reported by the `status` IPC verb under `probe`, the notice line under
// `lastError`.
//
// The three long-lived watchers (PadController.hotplug, PadController.streamProcess,
// OverlayController.statsProcess) are subscriptions, not probes: they run until
// the thing they watch goes away, so they carry no deadline and are marked
// `// long-lived:` where they start.
//
// Deadlines are per command, whole seconds, at least 5x the runtime measured on
// the reference machine (gc-session status ~190 ms, gc-thumb ~75 ms cold,
// gc-replay status ~70 ms, gc-gear-probe ~30 ms, gc-pad-probe ~20 ms, the rest
// ~5 ms) and never under 2 s. Fire-and-forget actions get 5 s. The entries that
// go higher say why: a script with a bounded wait of its own must be allowed to
// finish it.

var TIMEOUT = "/usr/bin/timeout"
var KILL_AFTER_S = 1

// Milliseconds a run may take before it is terminated.
var DEADLINE_MS = {
  // Service.qml — once at mount
  mkdir: 2000,          // mkdir -p $XDG_RUNTIME_DIR/gdeyoung-readyroom
  bootId: 2000,         // cat /proc/sys/kernel/random/boot_id

  // session/SessionController.qml — bin/gc-session (bash)
  session: 10000,       // gc-session status: panel open, stay-awake marker change. Up to four
                        // shell/D-Bus reads; the script's own IPC timeout is 5 s per call, and a
                        // deadline under that would cut a read that is correctly waiting out a
                        // busy shell.
  sessionAction: 60000, // gc-session engage / release: writes, then a status read. Release's
                        // deferred path reads DND up to 8 rounds, each up to two 5 s IPC calls.
  recover: 60000,       // gc-session recover: release in the worst case, once at mount
  notify: 5000,         // omarchy-notification-send — "restored …" after a recovery

  // replay/ReplayController.qml — bin/gc-replay (bash)
  replay: 3000,         // gc-replay status: panel open, after arm/disarm
  replayAction: 30000,  // gc-replay arm / disarm: the script itself waits up to 10 s for gsr's
                        // socket (arm) or to exit (disarm), then reads status
  save: 15000,          // gc-replay save — gsr-cli flushing the buffer; no timeout of its own

  // replay/ClipStore.qml
  clips: 3000,          // gc-replay clips — one find, newest 50
  thumb: 10000,         // gc-thumb — ffmpeg seeks one frame; the clip may be on a cold or
                        // network drive
  delete: 5000,         // gc-replay delete
  copy: 5000,           // wl-copy

  // replay/BindController.qml — bin/gc-binds (bash)
  binds: 3000,          // gc-binds status: bindings.lua + hyprctl binds
  bindSet: 30000,       // gc-binds set: reload, then up to 15 s of its own registration polling
                        // (3 × 1 s + 16 × 0.25 s) and a self-healing restore
  bindClear: 10000,     // gc-binds clear: write + reload

  // controllers/PadController.qml
  pads: 3000,           // gc-pad-probe — hotplug (400 ms debounce), panel open, 30/60 s poll
  rumble: 10000,        // gc-rumble — sleeps for the effect, which it clamps to 5 s
  led: 5000,            // echo N > <led>/brightness
  pair: 5000,           // echo 1 > <dongle>/pairing

  // controllers/GearController.qml
  gear: 15000,          // gc-gear-probe — upower --dump under its own 10 s bound, every 60 s
                        // while the tab is visible

  // overlay/OverlayController.qml
  which: 2000           // command -v mangohud — once at mount
}

// [timeout, -k, 1, <seconds>, argv…]. The deadline rounds UP to whole seconds.
function wrap(deadlineMs, argv) {
  var out = [TIMEOUT, "-k", String(KILL_AFTER_S), String(Math.ceil(deadlineMs / 1000))]
  for (var i = 0; i < argv.length; i++) out.push(argv[i])
  return out
}

// A probe script under /bin/bash, its own arguments after the path.
function script(deadlineMs, scriptPath, args) {
  var argv = ["/bin/bash", scriptPath]
  if (args) {
    for (var i = 0; i < args.length; i++) argv.push(args[i])
  }
  return wrap(deadlineMs, argv)
}
