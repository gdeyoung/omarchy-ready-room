import QtQuick
import Quickshell.Io
import "../Probe.js" as Probe

// The save-clip keybind, managed by bin/gc-binds in ~/.config/hypr/bindings.lua.
//
// Same shape as ClipStore: a script does the work, this holds the state the
// panel shows. The script verifies the bind actually registered and rolls the
// config back if Hyprland refuses it, so an ok here means the key works.
//
// v1.1.1: every command runs under a hard deadline (Probe.js) and reports its
// exit to the service (noteExit → probeExited). `status` runs on panel open
// behind statusProcess.running; set/clear are behind `busy`, which now comes
// down in onExited as well — a run killed at its deadline leaves the
// keybind controls usable instead of busy for the rest of the session.
QtObject {
  id: root

  property string pluginDir: ""
  property string combo: "" // "SUPER + ALT + R", or "" when unbound
  property bool busy: false
  property string error: ""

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

  // [timeout -k 1 <s>, /bin/bash, gc-binds, …]: the deadline is per command
  // (Probe.js); every caller below names its key.
  function script(key, args) {
    return Probe.script(Probe.DEADLINE_MS[key], root.pluginDir + "/bin/gc-binds", args)
  }

  function refresh() {
    if (statusProcess.running) return
    statusProcess.command = script("binds", ["status"])
    statusProcess.running = true
  }

  function apply(next) {
    if (root.busy) return
    root.busy = true
    root.error = ""
    setProcess.command = script("bindSet", ["set", next])
    setProcess.running = true
  }

  function clear() {
    if (root.busy) return
    root.busy = true
    root.error = ""
    clearProcess.command = script("bindClear", ["clear"])
    clearProcess.running = true
  }

  property Process statusProcess: Process {
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        try {
          var out = JSON.parse(String(text))
          root.combo = out.bound && out.bound !== "none" ? out.bound : ""
        } catch (e) {
          // Leave whatever was there; the panel shows "not set".
        }
      }
    }
    onExited: function (code, status) {
      root.noteExit("binds", "Keybind status read", code, status)
    }
  }

  property Process setProcess: Process {
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        root.busy = false
        try {
          var out = JSON.parse(String(text))
          if (out.ok) { root.combo = out.bind; root.error = "" }
          else root.error = out.error || "could not set the keybind"
        } catch (e) {
          root.error = "could not set the keybind"
        }
      }
    }
    onExited: function (code, status) {
      // Also here: a run that printed nothing (killed at its deadline) never
      // reached the collector's handler.
      root.busy = false
      root.noteExit("bindSet", "Keybind set", code, status)
    }
  }

  property Process clearProcess: Process {
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        root.busy = false
        try {
          var out = JSON.parse(String(text))
          if (out.ok) { root.combo = ""; root.error = "" }
          else root.error = out.error || "could not clear the keybind"
        } catch (e) {
          root.error = "could not clear the keybind"
        }
      }
    }
    onExited: function (code, status) {
      root.busy = false
      root.noteExit("bindClear", "Keybind clear", code, status)
    }
  }
}
