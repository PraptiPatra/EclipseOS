// eclipse_load — fault injection: competing CPU load.
//
// Starts N threads that spin forever at a fixed real-time priority (default 30: above the
// planner at 20, below Shield at 50 and the gateway at 40). On QNX's priority-preemptive
// scheduler this starves Eclipse Core but must not disturb Shield — that is the point of
// the experiment. On Linux without real-time privileges the threads just compete
// normally, so the effect there is much weaker.
#include <unistd.h>

#include <cstdlib>
#include <cstring>
#include <thread>
#include <vector>

#include "eclipse/rt.hpp"

int main(int argc, char** argv) {
  int threads = 4, prio = eclipse::rt::kPrioLoad;
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "-t") == 0 && i + 1 < argc) threads = std::atoi(argv[++i]);
    else if (std::strcmp(argv[i], "-p") == 0 && i + 1 < argc) prio = std::atoi(argv[++i]);
  }
  if (threads < 1) threads = 1;
  if (threads > 64) threads = 64;
  eclipse::rt::log("load", "starting %d busy threads at priority %d", threads, prio);
  std::vector<std::thread> pool;
  for (int i = 0; i < threads; ++i)
    pool.emplace_back([prio] {
      eclipse::rt::set_self_priority(prio, "load");
      volatile unsigned long x = 0;
      for (;;) ++x;
    });
  for (auto& t : pool) t.join();
  return 0;
}
