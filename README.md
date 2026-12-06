# EclipseOS

**A fault-tolerant, energy-aware mission computer for small satellites, built on the QNX® 8.0 microkernel.**

EclipseOS flies a simulated satellite (the *Eclipse Twin*) through eclipses, ground-station
passes and injected faults. Two onboard processes share the work:

- **Eclipse Core**, the planner (priority 20). It looks 60 minutes ahead and picks the best
  next action (science, processing, downlink, idle).
- **Eclipse Shield**, the safety supervisor (priority 50). It checks every proposal and
  issues a safe command **every control step, before its deadline, even if the planner has
  crashed, hung or been starved of CPU.**

They talk through QNX native message passing (`MsgSend` / `MsgReceive` / `MsgReply` and
pulses).

> Status: work in progress for the QNX Global Hackathon 2026. This README is a short
> developer guide. The full write-up, the QNX 8.0 build and run guide (target, toolchain,
> QEMU) and the results will be added in later stages.

## Layout

| Path | What it is |
|------|------------|
| `ground/eclipse_twin/` | Physics simulator: orbit (circular, J2, SGP4/TLE), eclipses, power, thermal, storage, ground passes, faults |
| `ground/eclipse_link/` | Link between the twin and the flight software (TCP, byte-exact protocol mirror, mission runner, CLI) |
| `flight/` | C++17 flight software: `eclipse_gateway`, `eclipse_shield`, `eclipse_core`, `eclipse_launcher`, `eclipse_load` |
| `ground/eclipse_lab/` | Experiment runner (parallel flight stacks) and statistics/figures |
| `docs/SAFETY_CONTRACT.md` | What Shield guarantees, and under which assumptions |
| `docs/RESULTS.md` | Experimental results (generated) |
| `docs/TIMING.md` | Deadline benchmark, Linux vs QNX (generated) |
| `docs/ENGINEERING_NOTES.md` | What testing taught us: bugs found by the experiments and how they were fixed |
| `qnx/` | QNX 8.0 build, QEMU target, deploy, on-target tests, kernel traces (`qnx/README.md`) |

## Developer quick start (Linux, POSIX fallback IPC)

The same source code builds for QNX 8.0, where it uses native message passing. On Linux it
uses a small emulation layer so the logic can be developed and tested. **Timing numbers from
Linux are only indicative; the real-time claims are measured on QNX.**

```bash
cd flight && cmake -S . -B build && cmake --build build -j4 && (cd build && ctest)
```

```bash
cd ground && python -m venv ../.venv && . ../.venv/bin/activate && pip install -e ".[test]" && pytest
```

Fly a mission with the real flight software in the loop:

```bash
cd ground && python -m eclipse_link.fly --build ../flight/build --scenario software_faults --controller predictive
```

Scenarios: `nominal`, `solar_degradation`, `power_stress`, `comms_storage`,
`software_faults`, or `all`. Controllers: `static`, `reactive`, `predictive`, or `all`.

Run the experiment grid (all controllers × scenarios × 20 seeds, plus ablations) and
regenerate `docs/RESULTS.md`:

```bash
cd ground && python -m eclipse_lab.experiments --build ../flight/build --out ../results/experiments/stage3 --seeds 1-20
```

```bash
cd ground && python -m eclipse_lab.analysis ../results/experiments/stage3 --report ../docs/RESULTS.md
```

## Running on QNX 8.0

See [`qnx/README.md`](qnx/README.md): from a Windows laptop (WSL2) to the flight software
running on a real QNX 8.0 target in QEMU. After that, one command builds, boots, deploys and
tests:

```bash
qnx/eclipse.sh all
```

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
