# What testing taught us

EclipseOS was not right the first time. This page records the bugs that the
experiments found, how each one was traced, and what changed. Each entry follows the
same pattern: **symptom → cause → fix → effect**, with numbers from the experiment
logs. The final results are in [RESULTS.md](RESULTS.md).

The method throughout: every mission is reproducible from its seed, so a bad mission can
be replayed step by step with the planner's internal state printed.

---

## 1. The satellite believed its battery was healthier than it was

**Symptom.** In the *power stress* scenario the battery loses capacity partway through
the mission (it ages suddenly). Even the predictive planner spent **52 minutes** below
the 25 % planning reserve in seed 1.

**Cause.** Fault detection (FDIR) noticed the fade, but its *estimate* of the remaining
capacity averaged evidence from before and after the fault. Long after detection it
still believed the battery held 75 % of its original capacity; the truth was 55 %.
Every prediction of charge was therefore too optimistic.

**Fix.** Once the fade is detected, capacity is estimated **only from evidence gathered
after detection**: the mean of up to four charge/discharge windows. The detector itself
also gained hysteresis (flag below 0.8, clear above 0.9), and the energy balance it uses
was corrected to average solar power over the window rather than sample it once. That
second fix also removed a false alarm in the nominal mission.

**Effect.** Seed 1 time below reserve: **52 → 14 min**. Over 20 seeds, predictive
spends **0.0 min** below reserve in power stress, against 122 min for the reactive
controller.

## 2. Some orbits lost energy even when doing nothing

**Symptom.** With degraded solar panels, the battery drained a little more each orbit,
even when the planner chose *idle* in every step it could.

**Cause.** "Idle" still powers the computer, the radio receiver and the heaters. With
weak panels, an orbit's sunlit half no longer paid for its dark half. The planner had no
cheaper action to choose.

**Fix.** A **power-save** action, the same low-power state Shield uses in SAFE mode, is
now available to the planner. It costs a little in the objective (0.3 per minute) so the
planner uses it only when the energy forecast calls for it.

**Effect.** Solar-degradation and radio-outage missions became energy-positive again.
In the radio test case the planner now sends the whole 10-minute pass, paid for by 26
minutes of power-save beforehand.

## 3. The search threw away every option ("beam death")

**Symptom.** After adding a frugal baseline, some solar-degradation missions got *worse*.
In one, the planner chose a PROCESS step that it had itself predicted would end below
the reserve.

**Cause.** The planner searches a tree of possible futures and keeps only the best
partial plans at each depth (a *beam*). An energy rule prunes plans whose predicted
charge falls under the reserve. At depth 9 of one search, every surviving plan broke
the rule, so the beam was empty. The fallback then picked from a doomed set.

**Fix.** One **safe lineage** is protected: the plan that always follows the frugal rule
("power-save when charge is low, otherwise idle") is never pruned. A guaranteed-safe
option therefore always exists at every depth.

**Effect.** Solar degradation, time below reserve: **47 → 0.2 min** for the
affected seeds, and **0.1 min** on average over 20 seeds (reactive: 208 min).

## 4. A suspect radio was never tested again

**Symptom.** In the radio-outage scenario the radio recovered, but the satellite never
used it again. It delivered half the science value it could have.

**Cause.** FDIR flagged the radio as faulty, so the planner never chose DOWNLINK.
Because it never transmitted, it never saw the evidence needed to clear the flag.

**Fix.** A suspect radio or camera is **probed**: once per ground pass (radio) or every
10 steps (camera), one use is allowed as a test, and a success clears the flag. The
planner's model also had to learn that a probed device is usable.

**Effect.** Science value delivered to the ground in the radio-outage mission: **881 → 1762**.

## 5. The launcher waited forever for a process that could not die

**Symptom.** Under CPU overload, the whole flight stack sometimes stopped restarting the
planner.

**Cause.** To restart Core, the launcher killed it and then waited for it to exit. But a
starved process cannot even run its exit path, so the launcher waited forever and
stopped supervising.

**Fix.** Killing is **non-blocking**: a child that has not exited in time is marked as a
zombie and reaped later. Respawns are scheduled with a back-off.

## 6. Restarting a planner that was not broken

**Symptom.** During CPU overload, Shield reported *planner down* and the launcher kept
restarting Core, which made things worse: each restart threw away its warm state.

**Cause.** A planner that sends no heartbeat might be **hung** (stuck in a loop: restart
it) or **starved** (healthy but given no CPU: a restart cannot help). The two look the
same from outside.

**Fix.**
- The launcher now samples Core's CPU share and run state before restarting it:
  - above 50 % CPU → **hung**, restart it;
  - below 5 % and waiting to run → **starved**, restart withheld and the event reported;
  - otherwise → blocked, restart it.
- Core also receives a guaranteed CPU budget with QNX's `SCHED_SPORADIC`: priority 35
  for 20 ms of every 100 ms, priority 20 the rest of the time.
- Shield's restart requests back off from 3 s to 48 s.
- The launcher gives a newly started Core a 3 s grace period.

**Effect.** In the software-fault scenario, with protection ON vs OFF:

| | ON | OFF |
|---|---|---|
| Steps where Shield had to step in | 16 | 62 |
| Science value captured | 2147 | 1922 |
| Starvation events | 0 | 1.4 |

## 7. A fallback command 0.9 ms late

**Symptom.** In a process test, Shield's fallback command (no proposal from the
planner) arrived at **150.9 ms**, just past its 150 ms deadline.

**Cause.** Shield started deciding *at* the deadline, so the time to build and send the
command came after it.

**Fix.** A **10 ms decision guard**: Shield decides at 140 ms at the latest.

**Effect.** The fallback now arrives between 135 and 150 ms, and the test enforces that
range.

## 8. The fixes made our own research idea look unnecessary

The adaptive margin was meant to be the main research contribution. The satellite
learns how wrong its own energy forecasts are (hindcasting) and sizes its safety buffer
from that. After fixes 1–3, the plain fixed buffer was already nearly perfect, so the
adaptive margin made **no significant difference** in most scenarios. Its one clear
win: **+77 more science value delivered to the ground in power stress** (p < 0.001).

We report this as it is. The adaptive margin is still the right design when the model
is wrong in ways nobody anticipated, but on these scenarios the bug fixes did most of
the work.

## 9. Linux was the wrong platform to prove a deadline

**Symptom.** In 20 of 420 Shield-ON missions on Linux, at least one decision was late
(worst: 180.6 ms). 15 of those were the run without starvation protection.

**Cause.** Under real-time overload, Linux applies *RT throttling*
(`sched_rt_runtime_us`): it pauses **every** real-time thread, Shield included, for up
to 50 ms per second, to keep the system responsive. A general-purpose kernel is
choosing fairness over deadlines.

**What we did.** Nothing in the code: this is the reason EclipseOS targets QNX. The same
benchmark ([TIMING.md](TIMING.md)) runs on QNX 8.0, where priorities are strict and no
global throttle exists. The real-time claim rests on the QNX measurement.

## 10. On QNX, a crashed process that even SIGKILL could not remove

**Symptom.** The first time the tests ran on real QNX 8.0, every test passed except one:
after a crash was injected into Eclipse Core, Core never exited. It was still there
10 seconds later, and even `SIGKILL` could not remove it within 5 seconds. Shield coped:
it detected the lost heartbeat in about 1 s, kept commanding on time, and asked for a
restart with back-off.

**Cause.** At the moment of the crash, Core was waiting for an answer from the gateway
(QNX state `REPLY`). QNX servers created with `name_attach()` are told when a waiting
client wants to leave, through an *unblock pulse* (`_NTO_CHF_UNBLOCK`). The kernel then
keeps the client blocked **until the server releases it**, so the server never answers a
client that no longer exists. The real gateway released such clients. The **test's fake
gateway** ignored the pulse, so the dying Core could not finish dying. Linux has no such
protocol, so the bug was invisible there.

**Fix.** The fake gateway now releases unblocked clients, as the real one does. Shield
also releases them, as a rule, even though it always answers at once. The rule for every
EclipseOS server is now explicit: **always answer an unblock pulse**.

**Also found on the way.**
- Release builds compile out `assert()`. A test whose message sends were inside asserts
  silently did nothing. All tests now use always-on checks.
- QNX reserves message types up to `0x1FF` for system I/O. A test message that started
  with the number 21 was correctly refused. The refusal is now a test of its own.
- Core caps its crash dump at 1 MB (`RLIMIT_CORE`), so a crash costs milliseconds of
  dumping, not seconds, before a restart.


## 11. The overload cut the radio link, not the planner

**Symptom.** The first QNX deadline benchmark ran cleanly with no load: 2,870 Shield
decisions, worst 9.5 ms against the 150 ms deadline. The moment the CPU overload started
(4 busy threads at priority 30 on the VM's 2 CPUs), the simulator lost the flight computer
(`No route to host`). The VM stayed unreachable, even for ssh, until it was restarted.

**Cause.** On QNX, networking is not part of the kernel. The TCP/IP stack, `io-sock`, is an
ordinary process whose threads run at priority **21** by default. The injected load runs at
30, so `io-sock` got no CPU at all: no packets in, no packets out. The flight software itself
was fine; its link to the outside world was starved. Linux runs networking inside the kernel
(soft interrupts), so the same overload never touched the link there.

This is a priority-assignment bug, not an OS bug, and a spacecraft has the same one in
waiting: the path to the radio must sit above any background work that can run away.

**Fix.** Before the benchmark, the run script raises `io-sock` to priority **41**: above the
load (30) and the planner's sporadic budget (35), below Shield (50). It checks the result with
`pidin` on the target and refuses to start the overload if the change did not take, rather
than freeze the VM again. QNX documents the `io-sock` priority (`qnx.priority`) as a startup
tunable, and the live change was indeed refused ("read only tunable … set by a config
file"). The script then re-prioritises the running process with `slay -P 41r io-sock`: all 43
`io-sock` threads went from 21 to 41, and the link stayed up through every overload mission.
The overload also ends before the mission does, so a run can always finish.

**Rule.** Every EclipseOS priority is now chosen with the whole system in view, not only the
flight processes: Shield 50 > gateway 40 / network stack 41 > planner budget 35 > background
load 30 > planner 20.

## 12. Four decisions late on QNX: the 10 ms guard was too thin

**Symptom.** In the hardest benchmark condition (CPU overload, planner without CPU budget),
QNX 8.0 missed the 150 ms deadline in **4 of 2,870** decisions (152.5, 151.1, 152.9 and
153.9 ms; seeds 2, 2, 3 and 4). Linux missed it in 260. In the other two conditions QNX
missed none.

**What the data shows.** In this condition the planner is starved, so 2,848 of the 2,870
decisions are fallbacks: Shield's 140 ms timer fires and Shield commands on its own. The
guard (150 − 140 = 10 ms) must therefore cover the time from "timer due" to "command issued".
On QNX that time was:

| After the 140 ms timer was due | 0–1 ms | 1–2 ms | 2–3 ms | 3–5 ms | 5–10 ms | 10–15 ms |
|---|---|---|---|---|---|---|
| Decisions | 878 | 965 | 717 | 260 | 24 | 4 |

The median is 1.5 ms, and the 4 decisions in the last bin are exactly the 4 late ones. Shield
(priority 50) outranks everything else on the target, so the delay is not another QNX thread
taking its CPU. The likely sources are timer granularity (QNX timers expire on clock ticks)
and the test platform itself: the QNX target is a QEMU virtual machine inside WSL2 on a
Windows laptop, whose host can pause a virtual CPU while the load keeps both of them busy.
A kernel trace of this condition (`qnx/eclipse.sh trace`) would tell the two apart; that
trace has not been recorded yet.

**Fix.** The guard is now 20 ms: Shield decides at 130 ms. Planning normally takes about
1.6 ms, so the planner loses nothing in practice. The overload conditions were re-run on QNX
with the new guard (the 10 ms runs are kept in the report, labelled):

| Condition (QNX 8.0, 2,870 decisions) | Guard 10 ms: worst / late | Guard 20 ms: worst / late |
|---|---|---|
| CPU overload | 104.7 ms / 0 | 100.2 ms / 0 |
| CPU overload, planner without CPU budget | 153.9 ms / 4 | 142.0 ms / **0** |

All five flight test suites still pass on QNX; the silent-planner fallback now comes at about
131 ms.

**What it means.** The scheduling claim held in both runs: no thread below Shield delayed it.
The guard is a platform property, not a constant: it must cover the target's own delay from
"timer due" to "command out". This one is sized from a virtual machine on a laptop; a real
flight computer would measure that jitter on its own hardware and size the guard from it.
