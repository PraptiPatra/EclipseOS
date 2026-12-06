// Real eclipse_core + real eclipse_shield against a fake gateway and fake launcher:
//   A. the predictive planner's proposals reach Shield and are approved, with a full plan;
//   B. a hang injected into Core stops its heartbeat; Shield detects it, keeps commanding
//      on time, and asks the launcher for a restart;
//   C. a crash injected into a fresh Core kills it with SIGSEGV; Shield carries on.
#include <signal.h>
#include <spawn.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

#include "eclipse/ipc.hpp"
#include "eclipse/protocol.hpp"
#include "eclipse/rt.hpp"

extern char** environ;
using namespace eclipse;
constexpr int64_t kMs = 1'000'000;

static int failures = 0;
static const char* volatile g_phase = "setup";

// Watchdog: a test must never hang the test run. On expiry, say where we were and exit.
static void on_alarm(int) {
  const char* p = g_phase;
  const char pre[] = "test_core_process: TIMEOUT (watchdog) in phase: ";
  (void)!write(2, pre, sizeof pre - 1);
  (void)!write(2, p, std::strlen(p));
  (void)!write(2, "\n", 1);
  _exit(3);
}
#define PHASE(name)                          \
  do {                                       \
    g_phase = name;                          \
    std::printf("   [%s]\n", name);          \
  } while (0)
#define CHECK(cond)                                                 \
  do {                                                              \
    if (!(cond)) {                                                  \
      std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++failures;                                                   \
    }                                                               \
  } while (0)

static ContextMsg make_ctx() {
  ContextMsg c;
  std::memset(&c, 0, sizeof c);
  c.version = 1;
  c.period_s = 5739;
  c.control_period_s = 60;
  c.mission_end_s = 6 * 5739;
  c.battery_capacity_wh = 40;
  c.solar_max_w = 18;
  c.eta_charge = c.eta_discharge = 0.95;
  c.max_charge_w = 20;
  c.load_essential_w = 5;
  c.load_safe_w = 3;
  c.load_camera_w = 8;
  c.load_radio_w = 10;
  c.load_processing_w = 4;
  c.load_heater_w = 3;
  c.storage_capacity_mb = 8000;
  c.downlink_mb_per_min = 50;
  c.processing_mb_per_min = 40;
  c.compression_ratio = 0.4;
  c.heat_capacity_j_k = 6000;
  c.emissivity = 0.8;
  c.radiator_area_m2 = 0.12;
  c.absorptivity = 0.6;
  c.sun_area_m2 = 0.06;
  c.earth_area_m2 = 0.06;
  c.temp_max_c = 45;
  c.heater_on_below_c = 5;
  c.radio_heat_fraction = 0.7;
  c.orbit_radius_m = 6928137;
  for (int k = 0; k < 6; ++k) c.eclipses[c.n_eclipses++] = {3606.0 + k * 5739, 5742.0 + k * 5739};
  c.tasks[c.n_tasks++] = {1, 1, 600, 3000, 180, 8, 150, 90};
  return c;
}

// Gateway stand-in that, like the real one, defers GET_SNAPSHOT(wait=1) replies until a
// newer step exists.
struct FakeGateway {
  std::unique_ptr<ipc::Channel> ch;
  ContextMsg ctx = make_ctx();
  SnapshotReply snap{};
  std::mutex mu;
  std::vector<ipc::ReplyHandle> waiting;
  std::vector<CmdMsg> cmds;
  std::vector<std::string> events;
  std::atomic<bool> stop{false};

  void publish(uint32_t step) {
    std::lock_guard<std::mutex> g(mu);
    MeasMsg& m = snap.meas;
    std::memset(&m, 0, sizeof m);
    m.step = step;
    m.valid = 1;
    m.t = 540.0 + 60.0 * step;
    m.soc_pct = 70;
    m.temp_c = 20;
    m.solar_w = 18;
    m.load_w = 5;
    m.sun_sensor = 1;
    m.storage_used_mb = 2000;
    m.raw_mb = 100;
    snap.gw_receive_mono_ns = static_cast<double>(rt::mono_ns());
    for (auto h : waiting) ch->reply(h, &snap, sizeof snap);
    waiting.clear();
  }

  void serve() {
    union {
      IpcHeader hdr;
      CommandIpc cmd;
      EventIpc ev;
      GetSnapshotReq snapreq;
      char raw[sizeof(ContextMsg)];
    } buf;
    while (!stop) {
      auto r = ch->receive(&buf, sizeof buf, 50 * kMs);
      if (r.kind != ipc::RecvResult::Message) continue;
      IpcAck ack{0};
      std::lock_guard<std::mutex> g(mu);
      switch (static_cast<IpcType>(buf.hdr.type)) {
        case IpcType::GetSnapshot:
          if (buf.snapreq.wait && buf.snapreq.last_step >= snap.meas.step) waiting.push_back(r.handle);
          else ch->reply(r.handle, &snap, sizeof snap);
          break;
        case IpcType::GetContext:
          ch->reply(r.handle, &ctx, sizeof ctx);
          break;
        case IpcType::Command:
          cmds.push_back(buf.cmd.cmd);
          snap.last_action = buf.cmd.cmd.action;
          snap.last_task_id = buf.cmd.cmd.task_id;
          ch->reply(r.handle, &ack, sizeof ack);
          break;
        case IpcType::Event:
          events.emplace_back(buf.ev.ev.text);
          ch->reply(r.handle, &ack, sizeof ack);
          break;
        default:
          ch->reply(r.handle, &ack, sizeof ack);
      }
    }
  }
};

// waitpid() with a deadline, so a child that never exits is reported, not waited on forever.
static bool wait_child(pid_t pid, int* status, int64_t timeout_ms) {
  int64_t t0 = rt::mono_ns();
  while (rt::ms_since(t0) < timeout_ms) {
    pid_t r = waitpid(pid, status, WNOHANG);
    if (r == pid) return true;
    if (r < 0) return false;
    rt::sleep_ns(10 * kMs);
  }
  std::printf("   child %d did not exit within %lld ms\n", static_cast<int>(pid), static_cast<long long>(timeout_ms));
  return false;
}

static pid_t spawn(const char* path) {
  pid_t pid;
  char* args[] = {const_cast<char*>(path), nullptr};
  if (posix_spawn(&pid, path, nullptr, nullptr, args, environ) != 0) return -1;
  return pid;
}

int main(int argc, char** argv) {
  if (argc < 3) {
    std::printf("usage: %s eclipse_core eclipse_shield\n", argv[0]);
    return 2;
  }
  setvbuf(stdout, nullptr, _IOLBF, 0);  // progress appears live even through a pipe
  signal(SIGALRM, on_alarm);
  alarm(120);
  char dir[] = "/tmp/eclipse_test_XXXXXX";
  const char* ipc_dir = mkdtemp(dir);
  if (ipc_dir) setenv("ECLIPSE_IPC_DIR", ipc_dir, 1);

  PHASE("attach fake gateway + launcher names");
  FakeGateway gw;
  gw.ch = ipc::Channel::attach(kNameGateway);
  auto launcher = ipc::Channel::attach(kNameLauncher);
  if (!gw.ch || !launcher) {
    std::printf("test_core_process: cannot register service names (%s); is an old test or flight stack "
                "still running?\n", std::strerror(errno));
    return 2;
  }
  gw.snap.context_version = 1;
  gw.snap.mission_id = 1;
  gw.snap.cfg = default_config();
  std::thread server([&] { gw.serve(); });

  PHASE("spawn Shield and Core");
  pid_t shield_pid = spawn(argv[2]);
  auto shield = ipc::Connection::open(kNameShield, 5000 * kMs);
  pid_t core_pid = spawn(argv[1]);
  auto core = ipc::Connection::open(kNameCore, 5000 * kMs);
  CHECK(shield && core && shield_pid > 0 && core_pid > 0);
  if (!shield || !core) {
    std::printf("test_core_process: Shield or Core did not come up\n");
    if (shield_pid > 0) kill(shield_pid, SIGKILL);
    if (core_pid > 0) kill(core_pid, SIGKILL);
    return 1;
  }
  rt::sleep_ns(500 * kMs);

  auto step = [&](uint32_t k) {
    size_t before;
    {
      std::lock_guard<std::mutex> g(gw.mu);
      before = gw.cmds.size();
    }
    gw.publish(k);
    shield->pulse(kPulseSnapshotReady, static_cast<int32_t>(k));
    int64_t t0 = rt::mono_ns();
    while (rt::ms_since(t0) < 1000) {
      {
        std::lock_guard<std::mutex> g(gw.mu);
        if (gw.cmds.size() > before) return gw.cmds.back();
      }
      rt::sleep_ns(5 * kMs);
    }
    return CmdMsg{};
  };

  PHASE("A");
  std::printf("A: predictive plans approved by Shield\n");
  int approved = 0;
  CmdMsg c{};
  for (uint32_t k = 1; k <= 8; ++k) {
    c = step(k);
    CHECK(c.step == k);
    if (c.source == static_cast<uint8_t>(CommandSource::CoreApproved)) ++approved;
    rt::sleep_ns(100 * kMs);
  }
  std::printf("   %d/8 approved; last: %s task %d, plan depth %u, %.2f ms, latency %.1f ms\n", approved,
              action_name(static_cast<Action>(c.action)), c.task_id, c.plan.depth, c.plan.compute_ms, c.shield_latency_ms);
  CHECK(approved >= 7);
  CHECK(c.action == static_cast<uint8_t>(Action::Science) && c.task_id == 1);
  CHECK(c.plan.depth == 60 && c.plan.n_pred == 60);

  PHASE("B: inject hang");
  std::printf("B: hang injected -> heartbeat lost -> fallback on time + restart request\n");
  core->pulse(kPulseInjectHang, 0);
  rt::sleep_ns(100 * kMs);
  c = step(9);  // Core hangs during this cycle: Shield falls back at the deadline
  CHECK(c.step == 9 && c.source == static_cast<uint8_t>(CommandSource::ShieldFallback));
  CHECK(c.shield_latency_ms < 300);
  rt::sleep_ns(1500 * kMs);
  c = step(10);
  CHECK(c.step == 10 && c.planner_alive == 0 && (c.reject_reasons & kRejPlannerDown));
  PHASE("B: wait for restart request");
  char lb[64];
  auto lr = launcher->receive(lb, sizeof lb, 4000 * kMs);
  CHECK(lr.kind == ipc::RecvResult::Pulse && lr.code == kPulseRestartCore);
  PHASE("B: kill hung Core");
  kill(core_pid, SIGKILL);  // what the launcher would do
  CHECK(wait_child(core_pid, nullptr, 5000));

  PHASE("C: restart Core");
  std::printf("C: restarted Core resumes; then a crash is injected\n");
  core_pid = spawn(argv[1]);
  core = ipc::Connection::open(kNameCore, 5000 * kMs);
  rt::sleep_ns(600 * kMs);
  for (uint32_t k = 11; k <= 13; ++k) {
    c = step(k);
    rt::sleep_ns(150 * kMs);
  }
  CHECK(c.planner_alive == 1 && c.source == static_cast<uint8_t>(CommandSource::CoreApproved));
  PHASE("C: inject crash, wait for Core to die");
  if (core) core->pulse(kPulseInjectCrash, 0);
  int status = 0;
  bool died = wait_child(core_pid, &status, 3000);
  if (died) {
    CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGSEGV);
    std::printf("   Core died of SIGSEGV\n");
  } else {
    // On a QNX image running the crash dumper, a faulted process can be held by the dump path
    // instead of exiting. What matters for the spacecraft: Shield notices (heartbeat lost),
    // asks for a restart, and the remains can be cleared so a fresh Core starts.
    PHASE("C: crashed Core held by the dump path; expect restart request");
    std::printf("   Core faulted but is held (QNX crash-dump path); checking recovery instead\n");
    char rb[64];
    bool asked = false;
    for (int i = 0; i < 3 && !asked; ++i) {
      auto rr = launcher->receive(rb, sizeof rb, 3000 * kMs);
      asked = rr.kind == ipc::RecvResult::Pulse && rr.code == kPulseRestartCore;
    }
    CHECK(asked);
    kill(core_pid, SIGKILL);  // what the launcher does on a restart request
    CHECK(wait_child(core_pid, &status, 5000));
    std::printf("   restart requested by Shield; held Core removed with SIGKILL\n");
  }
  c = step(14);
  CHECK(c.step == 14 && c.shield_latency_ms < 300);  // Shield unaffected by the crash

  {
    std::lock_guard<std::mutex> g(gw.mu);
    std::printf("   events logged: %zu, e.g. \"%s\"\n", gw.events.size(), gw.events.empty() ? "" : gw.events.front().c_str());
  }
  PHASE("stop Shield");
  kill(shield_pid, SIGTERM);
  if (!wait_child(shield_pid, nullptr, 3000)) kill(shield_pid, SIGKILL);
  gw.stop = true;
  server.join();
  if (failures) {
    std::printf("test_core_process: %d check(s) FAILED\n", failures);
    return 1;
  }
  std::printf("test_core_process: all checks passed\n");
  return 0;
}
