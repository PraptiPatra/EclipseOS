# EclipseOS

**A fault-tolerant, energy-aware mission computer for small satellites, built on the QNX® 8.0 microkernel.**

**Live site: [eclipseos-five.vercel.app](https://eclipseos-five.vercel.app)**

EclipseOS flies a simulated satellite (the *Eclipse Twin*) through eclipses, ground-station
passes and injected faults. Two onboard processes share the work:

- **Eclipse Core**, the planner (priority 20). It looks 60 minutes ahead and picks the best
  next action (science, processing, downlink, idle).
- **Eclipse Shield**, the safety supervisor (priority 50). It checks every proposal and
  issues a safe command **every control step, before its deadline, even if the planner has
  crashed, hung or been starved of CPU.**

They talk through QNX native message passing (`MsgSend` / `MsgReceive` / `MsgReply` and
pulses).

> Status: QNX Global Hackathon 2026 entry. The flight software builds for QNX 8.0, **all
> five flight test suites pass on a real QNX 8.0 target** (QEMU), and the deadline benchmark
> has been measured on both Linux and QNX ([`docs/TIMING.md`](docs/TIMING.md)).

## Build and run on QNX (at a glance)

| | |
|---|---|
| QNX version | QNX SDP 8.0 (QNX Everywhere, non-commercial licence) |
| Target | x86_64 QNX 8.0 in QEMU (`mkqnximage`), 2 CPUs; aarch64le toolchain file included for Raspberry Pi 5 |
| Toolchain | `qcc` via CMake, [`flight/cmake/qnx-x86_64.cmake`](flight/cmake/qnx-x86_64.cmake) |
| Host | Windows 11 + WSL2 Ubuntu 24.04 (any Linux host works) |
| One command | `qnx/eclipse.sh check`: build, boot, deploy, run all flight tests on the target |
| Proof of run | `qnx/eclipse.sh evidence` saves target info, test logs, `pidin` and the planner-restart demo to [`results/qnx/`](results/qnx/) |

Full guide: [`qnx/README.md`](qnx/README.md).

### Where QNX is used (for reviewers)

| QNX feature | Where |
|---|---|
| Native message passing: `name_attach`, `MsgReceive`, `MsgReply`, `MsgSend`, `MsgSendPulse`, `TimerTimeout` | [`flight/src/ipc_qnx.cpp`](flight/src/ipc_qnx.cpp) |
| Sporadic-server scheduling for the planner (`SCHED_SPORADIC`), FIFO priority 50 for Shield | [`flight/src/rt.cpp`](flight/src/rt.cpp) |
| Resource manager: the flight computer as files under `/dev/eclipse` (`resmgr_attach`, `iofunc_*`) | [`flight/src/devfs_qnx.cpp`](flight/src/devfs_qnx.cpp) |
| Process isolation and restart: a crashed or hung planner is restarted while Shield keeps flying | [`flight/src/apps/eclipse_launcher.cpp`](flight/src/apps/eclipse_launcher.cpp) |
| Kernel event tracing (`tracelogger`, `traceprinter`), io-sock priority tuning (`slay -P`) | [`qnx/eclipse.sh`](qnx/eclipse.sh), [`qnx/trace_summary.py`](qnx/trace_summary.py) |
| Codelab: build a QNX resource manager | [Read it step by step](https://eclipseos-five.vercel.app/codelab/) · [source](codelab/README.md) |

## Results at a glance

**Every step gets a command.** Across 720 simulated missions (413,280 one-minute control
steps, 6 orbits each, 20 seeds), no step went without a command, including while the
planner was crashed, hung or starved of CPU ([RESULTS.md](docs/RESULTS.md) §5).

**Looking ahead pays off when power is short.** The predictive planner against the reactive
one, paired by seed (mean, 95 % CI):

| Scenario | Extra science value captured | Less time below the 25 % battery reserve |
|---|---|---|
| Solar-panel degradation | +443 [+369, +516] | −208 min [−246, −169] |
| Power stress | +475 [+394, +557] | −122 min [−134, −110] |
| Flight-software faults | +128 [+69, +193] | 0 (none below in either) |

**The supervisor is what keeps a simple planner safe.** Without Shield, the static planner
spends 172 min (solar degradation) and 300 min (power stress) below the emergency battery
level; with Shield, under 2 min ([RESULTS.md](docs/RESULTS.md) §3).

**Starvation protection keeps the planner useful under overload.** With Core's sporadic-server
CPU budget, Shield had to fall back on its own command in 16 steps per faulty mission instead
of 62 ([RESULTS.md](docs/RESULTS.md) §4).

**On real QNX 8.0** (QEMU, 2 CPUs), every flight test passes: Shield issues its fallback
about 141 ms after a planner hang (deadline 150 ms), a hung or crashed planner is detected and
restarted, and Core runs under `SCHED_SPORADIC`.

**The deadline, Linux vs QNX** ([TIMING.md](docs/TIMING.md)): 2,870 Shield decisions per
row, deadline 150 ms.

| Condition | Linux: worst / late | QNX 8.0: worst / late | QNX 8.0, 20 ms guard: worst / late |
|---|---|---|---|
| No load | 4.9 ms / 0 | 9.5 ms / 0 | not re-run |
| CPU overload (planner keeps its sporadic budget) | 122.4 ms / 0 | 104.7 ms / 0 | 100.2 ms / 0 |
| CPU overload, planner without CPU budget | 160.9 ms / **260** | 153.9 ms / **4** | 142.0 ms / **0** |

In the last row the planner is starved, so Shield gives up waiting at its decision point and
commands on its own; that is the hardest case. With Shield deciding 10 ms before the deadline,
QNX cut the misses from 260 (Linux) to 4. The QNX data showed why the last 4 remained: the time
from Shield's timer to its command reached 13.9 ms, more than the 10 ms guard. With a 20 ms
guard, sized from that measurement, QNX met every deadline, with 8 ms to spare
([ENGINEERING_NOTES.md](docs/ENGINEERING_NOTES.md) §12). The QNX target is a virtual machine on
a Windows laptop; real flight hardware would size the guard from its own measured jitter.

**What broke on the way, and why**: [ENGINEERING_NOTES.md](docs/ENGINEERING_NOTES.md), 12
lessons from testing; the last three could only show up on QNX.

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
