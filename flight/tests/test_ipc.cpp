// Checks the QNX-style send/receive/reply semantics that the flight software relies on.
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <thread>

#include "eclipse/ipc.hpp"
#include "eclipse/rt.hpp"

using namespace eclipse;

// Always-on check: unlike CHECK(), it is not compiled out in Release builds (the QNX build
// is Release), and the expression is always evaluated, so it may have side effects.
#define CHECK(cond)                                                       \
  do {                                                                    \
    if (!(cond)) {                                                        \
      std::fprintf(stderr, "test_ipc: FAILED %s (line %d, errno %d: %s)\n", #cond, __LINE__, errno, \
                   std::strerror(errno));                                 \
      std::exit(1);                                                       \
    }                                                                     \
  } while (0)

int main() {
  auto ch = ipc::Channel::attach("eclipse_test");
  CHECK(ch);

  // 1. A receive with nothing pending must time out (bounded wait, never stuck).
  char buf[64];
  int64_t t0 = rt::mono_ns();
  auto r = ch->receive(buf, sizeof buf, 50'000'000);
  CHECK(r.kind == ipc::RecvResult::Timeout);
  double waited = rt::ms_since(t0);
  CHECK(waited >= 45 && waited < 500);

  // 2. Synchronous send/receive/reply, plus a pulse that needs no reply.
  // Like every EclipseOS message, the test message starts with a 16-bit type above the
  // QNX system range (_IO_MAX = 0x1FF); the flight software uses 0x400 and up.
  struct TestMsg {
    uint16_t type;
    uint16_t pad;
    int32_t v;
  };
  std::thread server([&] {
    char m[64];
    for (int got = 0; got < 2;) {
      auto rr = ch->receive(m, sizeof m, 2'000'000'000);
      if (rr.kind == ipc::RecvResult::Message) {
        TestMsg q;
        std::memcpy(&q, m, sizeof q);
        int32_t v = q.v * 2;
        ch->reply(rr.handle, &v, sizeof v);
        ++got;
      } else if (rr.kind == ipc::RecvResult::Pulse) {
        CHECK(rr.code == 7 && rr.value == 42);
        ++got;
      }
    }
  });
  auto conn = ipc::Connection::open("eclipse_test", 1'000'000'000);
  CHECK(conn);
  CHECK(conn->pulse(7, 42) == 0);
  TestMsg q{0x4F0, 0, 21};
  int32_t out = 0;
  CHECK(conn->send(&q, sizeof q, &out, sizeof out, 1'000'000'000) == 0);
  CHECK(out == 42);
  server.join();

  // 3. A send to a server that never replies must fail with ETIMEDOUT, not hang.
  t0 = rt::mono_ns();
  long st = conn->send(&q, sizeof q, &out, sizeof out, 100'000'000);
  CHECK(st == -1 && errno == ETIMEDOUT);
  CHECK(rt::ms_since(t0) < 1000);

  // 3b. QNX only: a message in the system range is an I/O request (open, read, ...), which our
  //     servers refuse with ENOSYS. A receive must be running for the refusal to come back.
  if (ipc::native_qnx()) {
    std::thread refuser([&] {
      char m[64];
      ch->receive(m, sizeof m, 500'000'000);  // handles (refuses) the system message internally
    });
    uint16_t io_type = 21;
    st = conn->send(&io_type, sizeof io_type, &out, sizeof out, 300'000'000);
    CHECK(st == -1 && errno == ENOSYS);
    refuser.join();
  }

  // 4. Latency statistics: percentiles and deadline misses.
  rt::LatencyStats s(10.0);
  for (int i = 1; i <= 100; ++i) s.add(i * 0.2);  // 0.2 .. 20 ms
  auto sum = s.summary();
  CHECK(sum.count == 100 && sum.misses == 50);
  CHECK(sum.p95_ms > 18.9 && sum.p95_ms < 19.1);

  std::printf("test_ipc: all checks passed (native QNX IPC: %s)\n", ipc::native_qnx() ? "yes" : "no, POSIX fallback");
  return 0;
}
