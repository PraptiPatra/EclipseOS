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
constexpr int kPrioCoreHb = 21;     // planner heartbeat thread
constexpr int kPrioLauncher = 45;   // process supervisor

// Set the calling thread to SCHED_FIFO at `prio`. Returns false (with a warning on
// stderr) when not permitted, e.g. on Linux without CAP_SYS_NICE.
bool set_self_priority(int prio, const char* who);
int self_priority();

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

}  // namespace eclipse::rt
