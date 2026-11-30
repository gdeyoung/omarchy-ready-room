import QtQuick
import Quickshell.Io
import "../Probe.js" as Probe

// Desk-gear battery inventory (mice, keyboards, headsets, Bluetooth pads).
//
// The probe is a one-shot subprocess over `upower --dump`, run when the Gear
// tab opens and every 60s while someone is looking — battery levels drift,
// they do not event. Nothing runs while the tab is closed (same watching
// contract as PadController).
//
// v1.1.1: the probe runs under a hard deadline (Probe.js) and reports its exit
// to the service (noteExit → probeExited). `refresh` is behind
// probeProcess.running and `probing` comes down on every exit path, so a run
// killed at its deadline re-arms the 60s poll; the tab shows the notice line
// instead of "Reading gear…" forever.
QtObject {
  id: root

  property string pluginDir: ""

  property var gear: []
  property string error: ""
  property bool probing: false
  property bool watching: false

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

  readonly property int count: gear.length

  // Any device at or under 20% (or reporting low) earns a row highlight.
  readonly property bool anyLow: {
    for (var i = 0; i < gear.length; i++) {
      var g = gear[i]
      if (g.level !== null && g.level <= 20) return true
    }
    return false
  }

  function refresh() {
    if (probeProcess.running) return
    root.probing = true
    probeProcess.command = Probe.wrap(Probe.DEADLINE_MS.gear, [root.pluginDir + "/bin/gc-gear-probe"])
    probeProcess.running = true
  }

  function applyProbe(json) {
    root.probing = false
    try {
      var parsed = JSON.parse(json)
      root.gear = parsed.gear || []
      root.error = ""
    } catch (err) {
      root.gear = []
      root.error = "could not read gear state"
    }
  }

  property Process probeProcess: Process {
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.applyProbe(text)
    }
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: if (String(text).trim() !== "") root.error = String(text).trim()
    }
    onExited: function (code, status) {
      root.probing = false
      root.noteExit("gear", "Gear battery read", code, status)
    }
  }

  // Slow poll, alive only while the tab is visible.
  property Timer pollTimer: Timer {
    interval: 60000
    running: root.watching
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }

  property Connections panelLink: Connections {
    target: null
    function onOpenedChanged() {}
  }
}
