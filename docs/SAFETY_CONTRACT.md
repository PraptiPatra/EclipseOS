# Eclipse Shield — Safety Contract

Eclipse Shield is EclipseOS's **runtime-assurance** layer. It follows the *Simplex
architecture* idea used in safety-critical autonomy: a complex, high-performance controller
(Eclipse Core's planners) is paired with a small, simple, independently running supervisor
that can always take over. The planner may be clever; Shield must be easy to trust.

This document states every promise Shield makes, why it exists, and which automated test
demonstrates it. Source: [`flight/src/shield.cpp`](../flight/src/shield.cpp) (rules and
mode machine) and [`flight/src/apps/eclipse_shield.cpp`](../flight/src/apps/eclipse_shield.cpp)
(the process).

> **Scope.** Shield is a research prototype. It is not formally verified or flight-qualified.
> Its guarantees hold under the stated assumptions; timing guarantees are only meaningful
> when measured on QNX, not on the Linux development fallback.

---

## Part A — Timing and independence guarantees

| # | Guarantee | Why it exists | How it is achieved | Test |
|---|---|---|---|---|
| T1 | **Every control step receives a command before Shield's decision deadline** (default 150 ms after the measurement arrives) — whether the planner is healthy, slow, hung, crashed or starved of CPU. | A late command is as bad as a wrong one in a real-time system. | Every wait in Shield is bounded (`TimerTimeout` + `MsgReceive` on QNX). Shield decides a 20 ms guard interval before the deadline (10 ms until the QNX benchmark showed it too thin, ENGINEERING_NOTES §12); if no valid proposal has arrived by then, it issues the fallback. | `test_shield_process` B, `test_core_process` B/C; on QNX 8.0: 0 late decisions in 5,740 steps under CPU overload, with and without the planner's CPU budget (guard 20 ms) ([TIMING.md](TIMING.md)) |
| T2 | **Shield never blocks on the planner.** | If Shield waited for a crashed planner it would freeze with it. | Core *sends* proposals to Shield; Shield replies instantly and never sends a blocking message to Core. | `test_core_process` B (Core in an infinite loop; Shield still decides on time) |
| T3 | **A planner failure is detected within the heartbeat timeout** (default 1000 ms). | Silent failures must become visible. | Core's heartbeat thread pulses only while the planning loop makes progress, so a *hang* stops the heartbeat even though the process is alive. | `test_shield_process` C, `test_core_process` B |
| T4 | **Shield requests a restart of a failed planner and resumes using it when its heartbeat returns.** | Recovery of operations, not just survival. | `RESTART_CORE` pulse to `eclipse_launcher`; planner marked alive on the next heartbeat. | `test_shield_process` C/D, `test_core_process` C |
| T5 | **A crash of the planner cannot corrupt Shield.** | Fault containment. | Separate processes with separate address spaces (QNX microkernel memory protection). | `test_core_process` C (Core killed by SIGSEGV) |
| T6 | **Shield runs at a higher priority than the planner** (50 vs 20). | Heavy planning or a runaway planner must not delay safety decisions. | `SCHED_FIFO` priorities; on QNX the scheduler preempts lower-priority threads. | QNX 8.0: worst decision 100.2 ms with 4 busy priority-30 threads on every CPU ([TIMING.md](TIMING.md)) |
| T7 | **The planner keeps a guaranteed share of the CPU** (default 20 ms every 100 ms) even when a runaway task runs at a priority above it. | Without it, a CPU overload silences the planner for its whole duration, and Shield can only keep the spacecraft safe, not productive. | Eclipse Core's planning thread is a POSIX sporadic server (`SCHED_SPORADIC`): priority 35 for its budget, then 20. Because its budget is capped, it can never starve anything below priority 35 either. Its heartbeat thread runs at 34. | `experiments` ablation `C2_predictive_nosporadic`; QNX 8.0 timing: with the budget the planner was used on every step under overload (0 of 2,870 fallbacks), without it on almost none (2,849 fallbacks) ([TIMING.md](TIMING.md)) |
| T8 | **A process blocked on Shield can always be killed.** | On QNX a client waiting for a reply (REPLY-blocked) cannot die, not even from `SIGKILL`, until the server answers. A crashed Core stuck that way can never be restarted. | Shield's channel uses `_NTO_CHF_UNBLOCK`; when the kernel reports an unblock (a signal or timeout on the client), Shield answers that client at once with `ETIMEDOUT`. Found on QNX during bring-up (ENGINEERING_NOTES §10). | `test_core_process` C on QNX (Core killed by SIGSEGV, restarted within 10 s) |
| T9 | **A planner crash costs bounded time and disk.** | A full core dump of a crashed process can take seconds of disk I/O and fill the target's small disk. | Core caps its own dump size with `RLIMIT_CORE` (1 MB by default, `ECLIPSE_CORE_DUMP_KB`). | `test_core_process` C |

### Restart policy (eclipse_launcher)

- A Core that **crashes** is detected by the launcher (`waitpid`) and restarted after a 1.5 s
  back-off. During that gap Shield issues fallback commands (T1) and reports the planner
  down (T3), so a crash is always visible in the logs and telemetry.
- A Core that **hangs** is still alive, so only Shield can notice it (heartbeat). Shield
  sends `RESTART_CORE`; the launcher kills Core with `SIGKILL` and starts a new one.
- A request that arrives less than 3 s after Core was started is ignored: Shield cannot know
  that a fresh Core has not yet sent its first heartbeat.
- Restarting cannot help a Core that is merely **starved of CPU** (for example by the
  injected overload at priority 30, if starvation protection is off). Before acting on a
  request, the launcher **diagnoses** Core over 100 ms: CPU time used and run state
  (Linux `/proc/<pid>/task/*/{schedstat,stat}`; QNX `DCMD_PROC_INFO` and
  `DCMD_PROC_TIDSTATUS` on `/proc/<pid>/as`).
  - busy (> 50 % of a CPU) → **hung** in a loop → restart;
  - ready to run but < 5 % CPU → **starved** → restart withheld, event reported;
  - otherwise → blocked/unresponsive → restart.
- Shield also backs off exponentially between requests (3, 6, 12 … 48 s) until the
  heartbeat returns. The launcher never blocks on a child that is slow to die.

### Note on Linux timing

During development the stack also runs on Linux. With the injected overload (4 busy
`SCHED_FIFO` threads on 4 CPUs), Linux's real-time throttling (`sched_rt_runtime_us` =
950 ms per second) periodically pauses **all** real-time threads, Shield included. We
measured 260 late decisions out of 2,870 there when the planner had no CPU budget (worst
160.9 ms). QNX has no such global throttling: the same runs on QNX 8.0 gave 0 late decisions
(worst 142.0 ms, [TIMING.md](TIMING.md)). This is one concrete reason the project targets an RTOS.

## Part B — Command rules

Shield checks each proposal against these rules ([`check_action`](../flight/src/shield.cpp)).
IDLE and SAFE are always permitted by the resource rules — they cannot endanger anything.

| # | Rule | Why | Test (`test_shield`) |
|---|---|---|---|
| R1 | **Energy:** after executing the action for one step, the battery must still be able to ride out the next eclipse on essential load (plus heater if cold) without dropping below the **emergency reserve (15 %)**. | Running out of energy in eclipse is the most likely way for a small solar-powered spacecraft to be lost. | rules #2 |
| R2 | **Thermal:** the one-step temperature prediction must stay below T<sub>max</sub> − 1 °C (− 5 °C when the temperature sensor is suspect). | Protect electronics; be more cautious when the sensor cannot be trusted. | rules #8 |
| R3 | **Storage:** imaging requires free space for the remaining data of the task. | Data captured without space is lost. | rules #6 |
| R4 | **Hardware health:** no imaging if the camera is believed failed, no downlink if the radio is believed failed — except a periodic **re-test probe** every 10 steps. | Don't waste energy on dead hardware; notice if it recovers. | rules + fdir |
| R5 | **Task validity:** the target must exist, be unfinished, be inside its window, be completable before its deadline, and be in sunlight if it needs it. | Imaging outside the window or in the dark produces nothing. | rules #6 |
| R6 | **Contact:** downlink only during a predicted ground pass. | The radio cannot reach anyone otherwise. | rules #7 |
| R7 | **Fresh measurements:** no discretionary action on invalid (stale) measurements. | Never spend resources based on data you know is old. | fdir dropout |
| R8 | **Freshness of the proposal:** a proposal for a different step is rejected as stale. | An old plan may no longer match the spacecraft's state. | rules #5 |
| R9 | **Mode permissions:** SAFE allows only SAFE; RECOVERY forbids imaging. | Modes concentrate the response to emergencies. | rules #3, #4 |

When a rule fails, the rejection reasons are recorded as a bitmask (`RejectReason` in
[`protocol.hpp`](../flight/include/eclipse/protocol.hpp)) and sent to Mission Control, so every
override can be explained to the operator.

## Part C — Mode machine

```
            any fault believed / planner down                 SOC < 15 %, brownout,
  NOMINAL ─────────────────────────────────▶ DEGRADED          or T > Tmax + 2 °C
     ▲   ◀───────────────────────────────────   │   ─────────────────────────────▶ SAFE
     │              all clear                    │                                  │
     └─────────────────── RECOVERY ◀─────────────┴─── SOC ≥ 30 %, sunlit, T OK ◀────┘
                         (no imaging)                 for 3 consecutive steps
                         5 good steps → NOMINAL/DEGRADED
```

The 15 % / 30 % thresholds form a **hysteresis** band, so the spacecraft does not oscillate in
and out of SAFE mode around a single threshold.

## Part D — Fallback policy

With no acceptable proposal Shield commands **IDLE** (essential loads only), or **SAFE** when in
SAFE mode or below the emergency reserve. The fallback is deliberately conservative: it keeps
the spacecraft alive and waits for the planner, rather than trying to be clever itself.

## Part E — Ablation

Setting `shield_enabled = 0` removes the independent supervisor: the planner's proposals are
executed unchecked, the mode machine does not force SAFE, and when no proposal arrives (planner
crashed, hung or starved) nothing new is commanded, so the spacecraft keeps executing its
last command. Comparing missions with and without Shield measures what Shield is worth; see
`docs/RESULTS.md` §3.

## Part F — Operator interface `/dev/eclipse`

On QNX the gateway is also a resource manager: it serves `/dev/eclipse/status`,
`telemetry` and `events` (read-only) and `/dev/eclipse/fault` (write-only), so a QNX shell
can inspect the flight software with `cat` and inject test faults with `echo`.

- The files are served by their own thread. QNX handles each request at the priority of the
  process that sent it (a shell runs at 10), far below Shield (50) and the planner (35/20), so
  reading them cannot delay the flight path.
- A write to `fault` only accepts `crash`, `hang`, `overload [1-16]` or `clear`; anything
  else is refused with `EINVAL`. Injected faults go through the same path as faults from the
  simulator, so Shield sees no difference.
- Shield itself exposes no files and accepts no commands from them: the operator interface
  cannot switch Shield off or bypass its rules.

## Assumptions

- The gateway and the IPC channels between gateway and Shield remain functional.
- Everything on the path to the radio (on QNX: the network stack `io-sock`, priority 41 in
  EclipseOS) runs above any background work that can run away (the injected load runs at 30).
  QNX's default for `io-sock` is 21; see ENGINEERING_NOTES §11.
- The onboard prediction model is approximately right over one control step (one minute).
- Fault detection relies on persistence; faults faster than a few control steps may act before
  they are detected — Shield's per-step rules are the backstop for that window.
