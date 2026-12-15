# Evidence from the QNX 8.0 target

Generated on the QNX target by `qnx/eclipse.sh evidence`:

| File | What it shows |
|---|---|
| `target_info.txt` | `uname -a` and CPU count of the QNX 8.0 target, message wire sizes |
| `flight_tests.log` | All flight test suites run on the target, ending in `ALL-QNX-TESTS-PASSED` |
| `planner_restart.txt` | `pidin` before and after `slay -s KILL eclipse_core`: the planner gets a new pid, Shield keeps its pid |
| `dev_eclipse.txt` | The `/dev/eclipse` resource manager: status, events, fault injection from the QNX shell |
| `codelab_counter.txt` | The codelab's `/dev/counter` resource manager on the target |
| `kernel_trace_summary.txt` | Summary of a `tracelogger` kernel event trace during a mission (when a trace was recorded) |

Timing results from the target are in [`../timing/qnx.json`](../timing/qnx.json) and
[`../timing/qnx_guard20.json`](../timing/qnx_guard20.json), summarised in [`docs/TIMING.md`](../../docs/TIMING.md).
