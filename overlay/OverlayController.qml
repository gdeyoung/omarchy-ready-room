import QtQuick
import Quickshell
import Quickshell.Io
import "../Probe.js" as Probe

// Owns the stats overlay and the process feeding it.
//
// The streamer runs only while the overlay is shown — no overlay, no
// subprocess, no nvidia-smi call every second. Turning the overlay off is
// therefore genuinely free rather than just invisible.
//
// v1.1.1: the one MangoHud detection runs under a hard deadline (Probe.js) and
// reports its exit to the service (noteExit → probeExited). The stats streamer
// is a subscription, not a probe: it runs until the overlay is turned off, so
// it carries no deadline and is marked `// long-lived:`. The two
// execDetached calls (the install terminal and the MangoHud config write) are
// not Process objects and are left as they are.
QtObject {
  id: root

  property string pluginDir: ""

  // ---- Probe lifecycle (v1.1.1) ------------------------------------------------
  // Handed to Service.qml, which counts it into `status.probe` and `lastError`.
  signal probeExited(string which, string label, int code, int status)

  function noteExit(which, label, code, status) {
    // 124: timeout's TERM took. 137: timeout's KILL took. 9 + exit status 1:
    // timeout SIGKILLed its own process group because the helper ignored TERM,
    // and the engine reports that as QProcess::CrashExit — a bare `status` of
    // 1 here is that value, not a boolean.
    root.probeExited(which, label, code, status)
    if (code === 124 || code === 137 || (code === 9 && status === 1)) {
      root.error = label + " hit its " + Probe.DEADLINE_MS[which] / 1000 + " s limit"
    }
  }

  property bool enabled: false
  property string corner: "top-right"
  property bool showCpu: true
  property bool showGpu: true
  property bool showRam: true
  property bool showVram: true
  property bool showTemps: true
  property bool showPower: false
  property real scale: 1.0
  property real interval: 1.0

  property var stats: null
  property string gpuKind: ""       // nvidia | amd | none
  property string error: ""

  // MangoHud is the only way to get real frames per second, because only
  // something inside the game can count them. Detected, not assumed.
  property bool mangohudInstalled: false

  function toggle() { enabled = !enabled }

  function detectMangohud() {
    whichProcess.command = Probe.wrap(Probe.DEADLINE_MS.which, ["sh", "-c", "command -v mangohud >/dev/null && echo yes || echo no"])
    whichProcess.running = true
  }

  function installMangohud() {
    Quickshell.execDetached(["omarchy-launch-floating-terminal-with-presentation",
                             "omarchy pkg add mangohud"])
  }

  // Writes the same metric choices into MangoHud's own config, so the in-game
  // overlay matches this one instead of being a second thing to configure.
  function writeMangohudConfig() {
    Quickshell.execDetached([root.pluginDir + "/bin/gc-mangohud",
                             "--position", root.corner,
                             "--metrics", root.metricList()])
  }

  function metricList() {
    var m = []
    if (showCpu) m.push("cpu")
    if (showGpu) m.push("gpu")
    if (showRam) m.push("ram")
    if (showVram) m.push("vram")
    if (showTemps) m.push("temps")
    if (showPower) m.push("power")
    return m.join(",")
  }

  onEnabledChanged: {
    if (enabled) {
      statsProcess.command = [root.pluginDir + "/bin/gc-stats", // long-lived: stats stream, stopped by turning the overlay off
                              "--interval", String(root.interval)]
      statsProcess.running = true
    } else {
      statsProcess.running = false
      root.stats = null
    }
  }

  property Process statsProcess: Process {
    stdout: SplitParser {
      onRead: function(line) {
        var t = String(line).trim()
        if (t === "") return
        var m
        try { m = JSON.parse(t) } catch (e) { return }
        if (m.v !== 1) return
        if (m.t === "stats") root.stats = m
        else if (m.t === "hello") { root.gpuKind = String(m.gpu || ""); root.error = "" }
      }
    }
    onExited: function (code, status) {
      if (root.enabled && code !== 0) {
        root.error = "the stats helper stopped unexpectedly"
        root.enabled = false
      }
    }
  }

  property Process whichProcess: Process {
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.mangohudInstalled = String(text).trim() === "yes"
    }
    onExited: function (code, status) {
      root.noteExit("which", "MangoHud detection", code, status)
    }
  }

  // One window per screen, so the overlay lands on the monitor being gamed on
  // rather than always the primary.
  property Variants windows: Variants {
    model: root.enabled ? Quickshell.screens : []

    StatsOverlay {
      required property var modelData
      screen: modelData
      visible: root.enabled
      stats: root.stats
      corner: root.corner
      showCpu: root.showCpu
      showGpu: root.showGpu
      showRam: root.showRam
      showVram: root.showVram
      showTemps: root.showTemps
      showPower: root.showPower
      scale: root.scale
    }
  }

  Component.onCompleted: detectMangohud()
}
