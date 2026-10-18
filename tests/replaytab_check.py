#!/usr/bin/env python3
"""Structural checks on ReplayTab.qml's replay bindings.

The ways this tab goes wrong are not visual: a compound `ready &&
replay.x` binding races during teardown (stale `ready`, fresh-null
`replay` -> TypeError in the journal, ~10/hour), and it looks perfectly
plausible in the file. Bindings must read replay through the atomic
accessors (single read + null-check in one expression); event handlers
(onClicked/onChanged) may touch replay directly — they read current
state at call time.

Run by tests/run.sh; also useful directly while editing ReplayTab.
"""
import re
import sys
import pathlib

TAB = pathlib.Path(__file__).resolve().parent.parent / "replay" / "ReplayTab.qml"
src = TAB.read_text()

failures = []

# 1. The accessor block exists (atomic single-read views).
for accessor in (
    "replaySeconds",
    "replayQuality",
    "replayAudio",
    "replayStorage",
    "replayClipDir",
    "replayError",
):
    if "readonly property string %s: replay ? replay." % accessor not in src and \
       "readonly property int %s: replay ? replay." % accessor not in src:
        failures.append("missing atomic accessor: %s" % accessor)

# 2. No compound binding dereferences replay behind a separate `ready`
#    read. Catches both `ready && replay.x` and `ready ? replay.x`.
#    Handler lines (onClicked:/onChanged:/onTextChanged:) are exempt.
for lineno, line in enumerate(src.splitlines(), 1):
    stripped = line.strip()
    if re.match(r"on(Clicked|Changed|TextChanged)", stripped):
        continue
    if stripped.startswith("//"):
        continue
    if re.search(r"ready\s*(&&|\?)\s*.*replay\.", line):
        failures.append("line %d dereferences replay behind a separate ready read: %s"
                        % (lineno, stripped))

if failures:
    print("replaytab_check: FAIL")
    for f in failures:
        print("  -", f)
    sys.exit(1)

print("replaytab_check: ok")
