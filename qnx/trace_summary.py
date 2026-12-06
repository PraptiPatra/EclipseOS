"""Summarise EclipseOS decision markers in a QNX kernel trace (traceprinter text output).

Shield writes two user events into the kernel trace for every control step
(see flight/include/eclipse/rt.hpp):
  event 100: Shield was told a new step is ready     (d0 = step)
  event 101: Shield issued the step's command         (d0 = step, d1 = its own latency in µs)

The kernel timestamps both, so the decision time can be checked against the kernel's
clock, independently of Shield's own measurement.

    python qnx/trace_summary.py results/traces/eclipse_trace.txt

The parser is deliberately loose (traceprinter's layout differs slightly between
versions): it needs, on one line, a timestamp ``t:0x...``, the user event number and its
two data words.
"""
from __future__ import annotations

import re
import sys

TS = re.compile(r"t:\s*(0x[0-9a-fA-F]+|\d+)")
CPS = re.compile(r"TRACE_CYCLES_PER_SEC\s*[:=]?\s*(\d+)")
USR = re.compile(r"USREVENT.*?(?:EVENT|event)\s*[:=]?\s*(\d+).*?d0\s*[:=]?\s*(0x[0-9a-fA-F]+|\d+)"
                 r".*?d1\s*[:=]?\s*(0x[0-9a-fA-F]+|\d+)", re.S)


def num(x: str) -> int:
    return int(x, 16) if x.lower().startswith("0x") else int(x)


def main(path: str) -> int:
    cps = None
    ready: dict[int, int] = {}
    pairs = []  # (kernel_ms, shield_ms)
    for line in open(path, errors="replace"):
        if cps is None and (m := CPS.search(line)):
            cps = int(m.group(1))
        m, t = USR.search(line), TS.search(line)
        if not (m and t):
            continue
        ev, d0, d1, ts = int(m.group(1)), num(m.group(2)), num(m.group(3)), num(t.group(1))
        if ev == 100:
            ready[d0] = ts
        elif ev == 101 and d0 in ready:
            pairs.append((ts - ready.pop(d0), d1 / 1000.0))
    if not pairs:
        print("no EclipseOS markers found (was tracelogger running while a mission flew?)")
        return 1
    if not cps:
        print("warning: TRACE_CYCLES_PER_SEC not found; assuming timestamps in ns")
        cps = 1_000_000_000
    k = sorted(c / cps * 1000 for c, _ in pairs)
    diff = max(abs(c / cps * 1000 - s) for c, s in pairs)
    print(f"{len(k)} decisions in the trace")
    print(f"kernel-clock decision time: median {k[len(k) // 2]:.2f} ms, worst {k[-1]:.2f} ms")
    print(f"largest disagreement with Shield's own measurement: {diff:.3f} ms")
    print(f"decisions at or past the 150 ms deadline: {sum(1 for x in k if x >= 150)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1] if len(sys.argv) > 1 else "results/traces/eclipse_trace.txt"))
