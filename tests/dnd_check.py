#!/usr/bin/env python3
"""gc-session reads do-not-disturb through a verb the installed shell has.

The stock notifications plugin exposes `isDnd` (answers on/off); Omarchy
4.5.0-3 has no `dndState`. v1.1.0 asked for `dndState` only, so every read was
"unknown": the Session tab said "can't read do-not-disturb right now", and a
session could never own or restore DND.

Runs the real dnd_state() from bin/gc-session against a fake `omarchy-shell`
placed first on PATH, so the live shell is never touched:

  answers isDnd           -> read on the first call, dndState never asked
  answers dndState only   -> read from the fallback
  answers neither         -> unknown (never owned), two attempts per verb

Prints nothing and exits 0 on success; a failing assertion exits non-zero.
Run standalone too:  python3 tests/dnd_check.py
"""

import os
import re
import subprocess
import sys
import tempfile

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
SCRIPT = os.path.join(PLUGIN_DIR, "bin", "gc-session")


def dnd_state_function():
    """The dnd_state() block as written in bin/gc-session, verbatim."""
    src = open(SCRIPT).read()
    m = re.search(r"^dnd_state\(\) \{\n.*?^\}\n", src, re.S | re.M)
    assert m, "dnd_state() not found in bin/gc-session"
    return m.group(0)


def fake_bin(answer, calls):
    """A temp bin dir, first on PATH: a fake omarchy-shell that records the
    verbs asked and answers with `answer` (a bash case body over "$2"), and a
    no-op sleep so the retry pauses cost nothing."""
    d = tempfile.mkdtemp(prefix="readyroom-dnd-")
    with open(os.path.join(d, "omarchy-shell"), "w") as f:
        f.write(f"""#!/bin/bash
echo "$@" >> "{calls}"
case "$2" in
  {answer}
esac
""")
    with open(os.path.join(d, "sleep"), "w") as f:
        f.write("#!/bin/bash\nexit 0\n")
    for name in ("omarchy-shell", "sleep"):
        os.chmod(os.path.join(d, name), 0o755)
    return d


def read_with(fake_dir, attempts=""):
    """Run the real dnd_state() with the fake shell first on PATH."""
    fn_file = os.path.join(fake_dir, "fn.sh")
    with open(fn_file, "w") as f:
        f.write(dnd_state_function())
    env = {"PATH": fake_dir + ":/usr/bin:/bin",
           "HOME": os.environ.get("HOME", "/root")}
    r = subprocess.run(["/bin/bash", "-c", 'source "$1"; dnd_state $2', "_", fn_file, attempts],
                       env=env, capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, f"dnd_state exited {r.returncode}: {r.stderr}"
    return r.stdout.strip()


def verbs_asked(calls):
    with open(calls) as f:
        return [line.split()[1] for line in f if line.strip()]


def main():
    cases = [
        # (what the fake answers, expected dnd_state output, verbs it expects to be asked)
        ("isDnd) echo on ;;", "on", ["isDnd"]),
        ("isDnd) echo off ;;", "off", ["isDnd"]),
        # A shell that only has the older verb: isDnd refused, dndState answers.
        ("dndState) echo on ;;", "on", ["isDnd", "dndState"]),
        ("dndState) echo off ;;", "off", ["isDnd", "dndState"]),
        # Nothing answers (the real shell prints "Function not found." and
        # exits 1 for both): two attempts per verb, then unknown.
        ("never-) echo x ;;", "unknown", ["isDnd", "dndState", "isDnd", "dndState"]),
    ]
    for answer, want, verbs in cases:
        calls = os.path.join(tempfile.mkdtemp(prefix="readyroom-dnd-calls-"), "calls")
        got = read_with(fake_bin(answer, calls))
        assert got == want, f"fake answers {answer!r}: dnd_state printed {got!r}, want {want!r}"
        asked = verbs_asked(calls)
        assert asked == verbs, f"fake answers {answer!r}: asked {asked}, want {verbs}"
    # The release path reads with more attempts (dnd_state 8): eight rounds,
    # both verbs each round, isDnd always first.
    calls = os.path.join(tempfile.mkdtemp(prefix="readyroom-dnd-calls-"), "calls")
    assert read_with(fake_bin("never-) echo x ;;", calls), "8") == "unknown"
    asked = verbs_asked(calls)
    assert asked == ["isDnd", "dndState"] * 8, f"dnd_state 8 asked {asked}"


if __name__ == "__main__":
    sys.exit(main())
