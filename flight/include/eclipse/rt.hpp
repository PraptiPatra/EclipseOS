// Real-time helpers: thread priorities, monotonic time, latency statistics.
#pragma once

#include <cstddef>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

#include "eclipse/protocol.hpp"

namespace eclipse::rt {

// Default priorities (QNX: higher number = more urgent; user threads normally 1..63).
constexpr int kPrioShield = 50;     // safety supervisor: must always run on time
constexpr int kPrioGateway = 40;    // I/O with the simulator
constexpr int kPrioLoad = 30;       // fault-injected competing CPU load
constexpr int kPrioCore = 20;       // mission planner: heavy but less critical
constexpr int kPrioCoreHb = 34;     // planner heartbeat thread: tiny, must not be starved itself
                                    // (it only reports progress made by the planning thread)
constexpr int kPrioCoreSporadic = 35;  // Core's guaranteed-budget priority (above load, below I/O)
constexpr int kPrioLauncher = 45;   // process supervisor

// Set the calling thread to SCHED_FIFO at `prio`. Returns false (with a warning on
// stderr) when not permitted, e.g. on Linux without CAP_SYS_NICE.
bool set_self_priority(int prio, const char* who);
int self_priority();

// Sporadic server (POSIX SCHED_SPORADIC): the calling thread runs at `high` priority for
// up to `budget` of CPU time in every `period`, then drops to `low` until its budget is
// replenished. Used for Eclipse Core: it is guaranteed budget/period of the CPU even when
// a runaway task at a priority between `low` and `high` would otherwise starve it, yet it
// can never take more than that share from the tasks below `high`.
//   QNX: native SCHED_SPORADIC (kernel-enforced).
//   Linux (development only): emulated by a small supervisor thread at high+1 that watches
//   the thread's CPU clock and switches its SCHED_FIFO priority.
struct SporadicParams {
  int high = 35;
  int low = 20;
  int64_t budget_ns = 20'000'000;   // 20 ms ...
  int64_t period_ns = 100'000'000;  // ... every 100 ms = 20 % of a CPU guaranteed
};
bool set_self_sporadic(const SporadicParams& p, const char* who);

// CLOCK_MONOTONIC: never jumps when the wall clock is adjusted.
int64_t mono_ns();
inline double ms_since(int64_t t0_ns) { return (mono_ns() - t0_ns) / 1e6; }
void sleep_ns(int64_t ns);

// Stores samples (bounded) and reports mean / percentiles / max / deadline misses.
class LatencyStats {
 public:
  explicit LatencyStats(double deadline_ms = 0, size_t cap = 200000) : deadline_ms_(deadline_ms), cap_(cap) {}
  void add(double ms);
  void set_deadline(double ms);
  LatencySummary summary() const;
  void reset();

 private:
  mutable std::mutex mu_;
  std::vector<double> samples_;
  double deadline_ms_;
  size_t cap_;
  size_t next_ = 0;
  uint64_t count_ = 0, misses_ = 0;
  double sum_ = 0, max_ = 0;
};

void log(const char* who, const char* fmt, ...) __attribute__((format(printf, 2, 3)));

// Kernel-trace markers. On QNX these become user events in the instrumented kernel's
// trace (trace_logi -> TraceEvent), so tracelogger timestamps each decision with the
// kernel clock, independently of the application's own measurement. No-op elsewhere.
constexpr int kTraceStepReady = 100;   // Shield notified of a new step (a = step)
constexpr int kTraceCommand = 101;     // Shield issued the command (a = step, b = latency µs)
void trace_mark(int code, int a, int b);

}  // namespace eclipse::rt
