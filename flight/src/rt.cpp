#ifdef __QNXNTO__
#include <sys/trace.h>
#endif
#include "eclipse/rt.hpp"
#include "eclipse/ipc.hpp"

#include <cstdlib>

#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <time.h>

#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <thread>

namespace eclipse::ipc {
std::string service_name(const char* base) {
  const char* inst = std::getenv("ECLIPSE_INSTANCE");
  return (inst && *inst) ? std::string(base) + "_" + inst : std::string(base);
}
}  // namespace eclipse::ipc

namespace eclipse::rt {

bool set_self_priority(int prio, const char* who) {
  sched_param sp{};
  sp.sched_priority = prio;
  int rc = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
  if (rc != 0) {
    log(who, "warning: cannot set SCHED_FIFO priority %d (%s); continuing at default priority",
        prio, std::strerror(rc));
    return false;
  }
  return true;
}

bool set_self_sporadic(const SporadicParams& p, const char* who) {
#ifdef __QNXNTO__
  sched_param sp{};
  sp.sched_priority = p.high;
  sp.sched_ss_low_priority = p.low;
  sp.sched_ss_max_repl = 8;
  sp.sched_ss_init_budget.tv_sec = static_cast<time_t>(p.budget_ns / 1'000'000'000);
  sp.sched_ss_init_budget.tv_nsec = static_cast<long>(p.budget_ns % 1'000'000'000);
  sp.sched_ss_repl_period.tv_sec = static_cast<time_t>(p.period_ns / 1'000'000'000);
  sp.sched_ss_repl_period.tv_nsec = static_cast<long>(p.period_ns % 1'000'000'000);
  int rc = pthread_setschedparam(pthread_self(), SCHED_SPORADIC, &sp);
  if (rc != 0) {
    log(who, "warning: SCHED_SPORADIC not set (%s)", std::strerror(rc));
    return false;
  }
  log(who, "SCHED_SPORADIC: priority %d for %.0f ms every %.0f ms, otherwise %d", p.high, p.budget_ns / 1e6,
      p.period_ns / 1e6, p.low);
  return true;
#else
  // Emulation: same policy, enforced from a supervisor thread (approximate, ~1 ms grain).
  const pthread_t target = pthread_self();
  clockid_t cpu;
  if (pthread_getcpuclockid(target, &cpu) != 0) return false;
  auto set = [target](int prio) {
    sched_param sp{};
    sp.sched_priority = prio;
    return pthread_setschedparam(target, SCHED_FIFO, &sp) == 0;
  };
  if (!set(p.high)) {
    log(who, "warning: sporadic emulation needs real-time privileges; not enabled");
    return false;
  }
  std::thread([p, cpu, set] {
    sched_param sp{};
    sp.sched_priority = p.high + 1;
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    auto cpu_ns = [cpu] {
      timespec ts;
      clock_gettime(cpu, &ts);
      return static_cast<int64_t>(ts.tv_sec) * 1'000'000'000 + ts.tv_nsec;
    };
    bool high = true;
    int64_t period_start = mono_ns(), used0 = cpu_ns();
    for (;;) {
      sleep_ns(1'000'000);
      int64_t c = cpu_ns();
      if (c < 0) return;
      if (high && c - used0 >= p.budget_ns) {
        if (!set(p.low)) return;  // target thread gone
        high = false;
      }
      if (mono_ns() - period_start >= p.period_ns) {
        period_start += p.period_ns;
        used0 = c;
        if (!high) {
          if (!set(p.high)) return;
          high = true;
        }
      }
    }
  }).detach();
  log(who, "sporadic server (emulated): priority %d for %.0f ms every %.0f ms, otherwise %d", p.high,
      p.budget_ns / 1e6, p.period_ns / 1e6, p.low);
  return true;
#endif
}

int self_priority() {
  int policy = 0;
  sched_param sp{};
  if (pthread_getschedparam(pthread_self(), &policy, &sp) != 0) return -1;
  return sp.sched_priority;
}

int64_t mono_ns() {
  timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return static_cast<int64_t>(ts.tv_sec) * 1'000'000'000 + ts.tv_nsec;
}

void sleep_ns(int64_t ns) {
  if (ns <= 0) return;
  timespec ts{static_cast<time_t>(ns / 1'000'000'000), static_cast<long>(ns % 1'000'000'000)};
  while (nanosleep(&ts, &ts) == -1 && errno == EINTR) {
  }
}

void LatencyStats::add(double ms) {
  std::lock_guard<std::mutex> g(mu_);
  if (samples_.size() < cap_) {
    samples_.push_back(ms);
  } else {
    samples_[next_] = ms;  // ring buffer: keep the most recent `cap_` samples
    next_ = (next_ + 1) % cap_;
  }
  ++count_;
  sum_ += ms;
  max_ = std::max(max_, ms);
  if (deadline_ms_ > 0 && ms > deadline_ms_) ++misses_;
}

void LatencyStats::set_deadline(double ms) {
  std::lock_guard<std::mutex> g(mu_);
  deadline_ms_ = ms;
}

void LatencyStats::reset() {
  std::lock_guard<std::mutex> g(mu_);
  samples_.clear();
  next_ = 0;
  count_ = misses_ = 0;
  sum_ = max_ = 0;
}

static double percentile(std::vector<double>& v, double p) {
  if (v.empty()) return 0;
  size_t k = static_cast<size_t>(std::ceil(p * v.size())) - 1;
  k = std::min(k, v.size() - 1);
  std::nth_element(v.begin(), v.begin() + static_cast<long>(k), v.end());
  return v[k];
}

LatencySummary LatencyStats::summary() const {
  std::vector<double> v;
  LatencySummary s{};
  {
    std::lock_guard<std::mutex> g(mu_);
    v = samples_;
    s.count = static_cast<uint32_t>(count_);
    s.misses = static_cast<uint32_t>(misses_);
    s.mean_ms = count_ ? sum_ / count_ : 0;
    s.max_ms = max_;
  }
  s.p50_ms = percentile(v, 0.50);
  s.p95_ms = percentile(v, 0.95);
  s.p99_ms = percentile(v, 0.99);
  return s;
}

void log(const char* who, const char* fmt, ...) {
  char buf[512];
  va_list ap;
  va_start(ap, fmt);
  std::vsnprintf(buf, sizeof buf, fmt, ap);
  va_end(ap);
  timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  std::fprintf(stderr, "[%6ld.%03ld] %-8s %s\n", static_cast<long>(ts.tv_sec), ts.tv_nsec / 1'000'000, who, buf);
}

void trace_mark(int code, int a, int b) {
#ifdef __QNXNTO__
  trace_logi(code, a, b);  // silently ignored when no tracelogger is running
#else
  (void)code;
  (void)a;
  (void)b;
#endif
}

}  // namespace eclipse::rt
