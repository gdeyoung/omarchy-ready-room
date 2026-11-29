import QtQuick
import Quickshell
import Quickshell.Io
import "../Probe.js" as Probe

// The list of saved clips.
//
// Kept deliberately cheap: one `find` when the panel opens and one more
// whenever a clip is actually saved (the -sc hook writes a file we already
// watch). No directory watcher on the video folder — that can sit on a network
// mount, and a FileView on it would stall the shell's event loop.
//
// v1.1.1: the list, thumbnail, delete and copy commands run under a hard
// deadline (Probe.js) and report their exit to the service (noteExit →
// probeExited). `clips` runs behind listProcess.running, thumbnails one at a
// time behind thumbProcess.running; `loading` comes down on every exit path.
// The two that launch a program for the user (xdg-open on the clip, nautilus
// on its folder) stay unwrapped: xdg-open runs the app in the foreground as
// its own child, so a deadline would kill the player it just opened.
QtObject {
  id: root

  property string pluginDir: ""
  property var clips: []
  property bool loading: false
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

  // path → thumbnail path. Populated lazily, only for rows the panel asks for.
  // Always replaced with a fresh object rather than mutated: QML only emits
  // thumbsChanged when the reference changes, and the bindings in the clip
  // rows are what draw the picture.
  property var thumbs: ({})

  function setThumb(path, value) {
    var next = {}
    for (var k in root.thumbs) next[k] = root.thumbs[k]
    next[path] = value
    root.thumbs = next
  }

  // [timeout -k 1 <s>, /bin/bash, gc-replay, …]: the deadline is per command
  // (Probe.js); every caller below names its key.
  function script(key, args) {
    return Probe.script(Probe.DEADLINE_MS[key], root.pluginDir + "/bin/gc-replay", args)
  }

  function refresh() {
    if (listProcess.running) return
    root.loading = true
    listProcess.command = script("clips", ["clips"])
    listProcess.running = true
  }

  function remove(path) {
    deleteProcess.command = script("delete", ["delete", path])
    deleteProcess.running = true
  }

  function open(path) {
    // xdg-open runs the player it picks in the foreground as its own child
    // (env "$command" "$@" in search_desktop_file), so a deadline here would
    // kill the player N seconds in.
    openProcess.command = ["xdg-open", path] // unwrapped: launches the player, see above
    openProcess.running = true
  }

  function reveal(path) {
    // Most file managers understand --select; xdg-open on the folder is the
    // fallback that always works. Same reason as open(): nautilus --select is
    // the file manager's own foreground process when none is running.
    revealProcess.command = ["sh", "-c", // unwrapped: launches the file manager, see above
      "nautilus --select " + shellQuote(path) + " 2>/dev/null || " +
      "xdg-open " + shellQuote(dirOf(path))]
    revealProcess.running = true
  }

  function copyPath(path) {
    copyProcess.command = Probe.wrap(Probe.DEADLINE_MS.copy, ["wl-copy", "--", path])
    copyProcess.running = true
  }

  function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'" }
  function dirOf(p) { var i = String(p).lastIndexOf("/"); return i > 0 ? String(p).substring(0, i) : "/" }

  // Thumbnails are generated one at a time. Fifty clips on screen would
  // otherwise mean fifty concurrent ffmpeg processes competing with the game
  // the user is playing.
  property var _thumbQueue: []
  property string _thumbRunning: ""
  function requestThumb(path) {
    if (!path || root.thumbs[path] !== undefined) return
    if (root._thumbQueue.indexOf(path) >= 0 || path === root._thumbRunning) return
    root._thumbQueue.push(path)
    pumpThumbs()
  }

  function pumpThumbs() {
    if (thumbProcess.running || root._thumbQueue.length === 0) return
    var next = root._thumbQueue[0]
    root._thumbRunning = next
    thumbProcess.command = Probe.script(Probe.DEADLINE_MS.thumb, root.pluginDir + "/bin/gc-thumb", [next])
    thumbProcess.running = true
  }

  property Process listProcess: Process {
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        try {
          root.clips = JSON.parse(String(text))
          root.error = ""
        } catch (e) {
          root.clips = []
          root.error = "could not list clips"
        }
        root.loading = false
      }
    }
    onExited: function (code, status) {
      root.noteExit("clips", "Clip list", code, status)
      // A run that died before printing anything never reached the
      // collector's handler; the loading state must not outlive it.
      root.loading = false
    }
  }

  property Process thumbProcess: Process {
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var done = root._thumbQueue.shift()
        var out = String(text).trim()
        if (done && out !== "") root.setThumb(done, out)
        Qt.callLater(root.pumpThumbs)
      }
    }
    onExited: function (code, status) {
      root.noteExit("thumb", "Thumbnail", code, status)
      // ffmpeg missing, a clip we cannot read, or one that hung until its
      // deadline: mark the clip that was running, so one bad file neither
      // stalls the thumbnails behind it nor gets asked for again.
      if (code !== 0) {
        var bad = root._thumbRunning
        if (root._thumbQueue.length > 0 && root._thumbQueue[0] === bad) root._thumbQueue.shift()
        if (bad !== "" && root.thumbs[bad] === undefined) root.setThumb(bad, "")
      }
      Qt.callLater(root.pumpThumbs)
    }
  }

  property Process deleteProcess: Process {
    onExited: function (code, status) {
      root.noteExit("delete", "Clip delete", code, status)
      root.refresh()
    }
  }
  property Process openProcess: Process {}
  property Process revealProcess: Process {}
  property Process copyProcess: Process {
    onExited: function (code, status) {
      root.noteExit("copy", "Copy clip path", code, status)
    }
  }
}
