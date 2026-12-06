# EclipseOS: developer notes

QNX 8.0 flight software, tested in a QEMU VM; the ground side (twin, backend, lab) is Python in `ground/`.

## Environment

- Shell setup (same command as anything that follows):
  `source ~/qnx800/qnxsdp-env.sh && cd ~/EclipseOS && . .venv/bin/activate`
- Python deps: `pip install -e "ground[test]"` (matplotlib is a main dependency, needed by `eclipse_lab.timing compare`).
- QNX VM at `192.168.122.240`, driven by `qnx/eclipse.sh` (`vm-start`, `vm-stop`, `timing`, ...).
  If the VM hangs: `qnx/eclipse.sh vm-stop && qnx/eclipse.sh vm-start`.
- All 5 flight test suites pass on QNX.

## Gotchas

1. **io-sock starves under the overload.** The overload condition runs 4 busy threads at priority 30, while QNX's
   network stack io-sock defaults to 21, so ssh/TCP to the VM dies ("No route to host") and the run freezes.
   `sysctl -w qnx.priority=41` is refused (read-only tunable, set only via an io-sock config file at startup).
   What works on this image is `slay -f -P 41r io-sock` (all 43 threads move from 21 to 41).
   `qnx/eclipse.sh timing` does this automatically (`raise_iosock_priority`) and aborts before the run if io-sock is still below 41.
   Priority order: Shield 50 > io-sock 41 > injected load 30 / Core.
2. `qnx/eclipse.sh timing` takes ~15 min. Run it in the background and don't interrupt it.
   If only the final compare step fails, re-run just that step:
   `cd ground && python -m eclipse_lab.timing compare ../results/timing/linux.json ../results/timing/qnx*.json --out ../results/timing --report ../docs/TIMING.md`
3. Shield's decision guard is 20 ms (decides at 130 ms). The first runs used 10 ms and are kept, labelled
   "guard 10 ms"; `qnx/eclipse.sh timing-guard20` re-runs the overload conditions into `qnx_guard20.json`.

## Deadline benchmark results (6 Dec 2026, commit 0e6c167)

5 seeds per condition, 2,870 decisions each. Full table and CCDF plot: `docs/TIMING.md`, `results/timing/`.

| Platform | Condition | Median (ms) | p99 | p99.9 | Worst | Late (≥ 150 ms) | Planner not used |
|---|---|---|---|---|---|---|---|
| Linux | No load | 1.62 | 3.1 | 4.2 | 4.9 | 0 | 0 |
| Linux | CPU overload | 1.61 | 75.9 | 121.1 | 122.4 | 0 | 0 |
| Linux | Overload, planner without CPU budget | 140.24 | 153.1 | 154.4 | 160.9 | **260** | 2861 |
| QNX | No load | 1.15 | 2.7 | 6.7 | 9.5 | 0 | 0 |
| QNX | CPU overload | 0.81 | 98.1 | 99.9 | 104.7 | 0 | 0 |
| QNX | Overload, planner without CPU budget | 141.50 | 145.0 | 151.3 | 153.9 | **4** | 2848 |

"Steps without a command" was 0 in every condition, on both platforms.

Re-run with the 20 ms guard (QNX, `qnx_guard20.json`): CPU overload worst 100.2 ms, late 0; overload with
planner without CPU budget worst 142.0 ms, late **0** (was 4). See docs/ENGINEERING_NOTES.md §12.
