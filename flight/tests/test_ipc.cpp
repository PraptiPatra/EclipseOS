// Checks the QNX-style send/receive/reply semantics that the flight software relies on.
#include <cassert>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <thread>

#include "eclipse/ipc.hpp"
#include "eclipse/rt.hpp"

using namespace eclipse;

int main() {
  auto ch = ipc::Channel::attach("eclipse_test");
  assert(ch);

  // 1. A receive with nothing pending must time out (bounded wait, never stuck).
  char buf[64];
  int64_t t0 = rt::mono_ns();
  auto r = ch->receive(buf, sizeof buf, 50'000'000);
  assert(r.kind == ipc::RecvResult::Timeout);
  double waited = rt::ms_since(t0);
  assert(waited >= 45 && waited < 500);

  // 2. Synchronous send/receive/reply, plus a pulse that needs no reply.
  std::thread server([&] {
    char m[64];
    for (int got = 0; got < 2;) {
      auto rr = ch->receive(m, sizeof m, 2'000'000'000);
      if (rr.kind == ipc::RecvResult::Message) {
        int v;
        std::memcpy(&v, m, sizeof v);
        v *= 2;
        ch->reply(rr.handle, &v, sizeof v);
        ++got;
      } else if (rr.kind == ipc::RecvResult::Pulse) {
        assert(rr.code == 7 && rr.value == 42);
        ++got;
      }
    }
  });
  auto conn = ipc::Connection::open("eclipse_test", 1'000'000'000);
  assert(conn);
  assert(conn->pulse(7, 42) == 0);
  int v = 21, out = 0;
  assert(conn->send(&v, sizeof v, &out, sizeof out, 1'000'000'000) == 0);
  assert(out == 42);
  server.join();

  // 3. A send to a server that never replies must fail with ETIMEDOUT, not hang.
  t0 = rt::mono_ns();
  long st = conn->send(&v, sizeof v, &out, sizeof out, 100'000'000);
  assert(st == -1 && errno == ETIMEDOUT);
  assert(rt::ms_since(t0) < 1000);

  // 4. Latency statistics: percentiles and deadline misses.
  rt::LatencyStats s(10.0);
  for (int i = 1; i <= 100; ++i) s.add(i * 0.2);  // 0.2 .. 20 ms
  auto sum = s.summary();
  assert(sum.count == 100 && sum.misses == 50);
  assert(sum.p95_ms > 18.9 && sum.p95_ms < 19.1);

  std::printf("test_ipc: all checks passed (native QNX IPC: %s)\n", ipc::native_qnx() ? "yes" : "no, POSIX fallback");
  return 0;
}
