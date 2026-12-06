// Runs the real eclipse_shield binary against a fake gateway, a fake planner and a fake
// launcher, and checks the headline guarantee: every control step receives a command
// before the decision deadline — with a healthy planner, a silent planner, and a dead one.
#include <signal.h>
#include <spawn.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

#include <atomic>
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
#define CHECK(cond)                                                 \
  do {                                                              \
    if (!(cond)) {                                                  \
      std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++failures;                                                   \
    }                                                               \
  } while (0)

struct FakeGateway {
  std::unique_ptr<ipc::Channel> ch;
  ContextMsg ctx{};
  SnapshotReply snap{};
  std::mutex mu;
  std::vector<CmdMsg> cmds;
  std::atomic<bool> stop{false};

  void serve() {
    union {
      IpcHeader hdr;
      CommandIpc cmd;
      EventIpc ev;
      GetSnapshotReq snap;
      char raw[sizeof(ContextMsg)];
    } buf;
    while (!stop) {
      auto r = ch->receive(&buf, sizeof buf, 50 * kMs);
      if (r.kind != ipc::RecvResult::Message) continue;
      IpcAck ack{0};
      switch (static_cast<IpcType>(buf.hdr.type)) {
        case IpcType::GetSnapshot: {
          std::lock_guard<std::mutex> g(mu);
          ch->reply(r.handle, &snap, sizeof snap);
          break;
        }
        case IpcType::GetContext:
          ch->reply(r.handle, &ctx, sizeof ctx);
          break;
        case IpcType::Command: {
          std::lock_guard<std::mutex> g(mu);
          cmds.push_back(buf.cmd.cmd);
          ch->reply(r.handle, &ack, sizeof ack);
          break;
        }
        default:
          ch->reply(r.handle, &ack, sizeof ack);
      }
    }
  }
};

static ContextMsg make_ctx() {
  ContextMsg c;
  std::memset(&c, 0, sizeof c);
  c.version = 1;
  c.period_s = 5739;
  c.control_period_s = 60;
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
  c.eclipses[c.n_eclipses++] = {3606, 5739};
  c.tasks[c.n_tasks++] = {1, 1, 0, 20000, 180, 8, 150, 80};
  return c;
}

int main(int argc, char** argv) {
  if (argc < 2) {
    std::printf("usage: %s path/to/eclipse_shield\n", argv[0]);
    return 2;
  }
  setvbuf(stdout, nullptr, _IOLBF, 0);
  char dir[] = "/tmp/eclipse_test_XXXXXX";
  const char* ipc_dir = mkdtemp(dir);
  if (ipc_dir) setenv("ECLIPSE_IPC_DIR", ipc_dir, 1);

  FakeGateway gw;
  gw.ch = ipc::Channel::attach(kNameGateway);
  auto launcher = ipc::Channel::attach(kNameLauncher);
  gw.ctx = make_ctx();
  gw.snap.context_version = 1;
  gw.snap.mission_id = 1;
  gw.snap.cfg = default_config();
  std::thread server([&] { gw.serve(); });

  pid_t pid;
  char* args[] = {argv[1], nullptr};
  if (posix_spawn(&pid, argv[1], nullptr, nullptr, args, environ) != 0) {
    std::printf("cannot spawn %s\n", argv[1]);
    return 2;
  }
  auto shield = ipc::Connection::open(kNameShield, 5000 * kMs);
  CHECK(shield != nullptr);

  auto run_step = [&](uint32_t step, bool propose, bool heartbeat) {
    {
      std::lock_guard<std::mutex> g(gw.mu);
      MeasMsg& m = gw.snap.meas;
      std::memset(&m, 0, sizeof m);
      m.step = step;
      m.valid = 1;
      m.t = 600.0 + 60.0 * step;
      m.soc_pct = 70;
      m.temp_c = 20;
      m.solar_w = 18;
      m.load_w = 5;
      m.sun_sensor = 1;
      m.storage_used_mb = 2000;
      gw.snap.gw_receive_mono_ns = static_cast<double>(rt::mono_ns());
    }
    size_t before;
    {
      std::lock_guard<std::mutex> g(gw.mu);
      before = gw.cmds.size();
    }
    shield->pulse(kPulseSnapshotReady, static_cast<int32_t>(step));
    if (propose) {  // a prompt, valid planner proposal
      ProposalMsg p{};
      p.hdr.type = static_cast<uint16_t>(IpcType::Proposal);
      p.step = step;
      p.mission_id = 1;
      p.action = static_cast<uint8_t>(Action::Science);
      p.task_id = 1;
      IpcAck ack{};
      shield->send(&p, sizeof p, &ack, sizeof ack, 100 * kMs);
    }
    // keep the heartbeat going (or not) while waiting for the command
    int64_t t0 = rt::mono_ns();
    while (rt::ms_since(t0) < 600) {
      if (heartbeat) shield->pulse(kPulseHeartbeat, static_cast<int32_t>(step));
      {
        std::lock_guard<std::mutex> g(gw.mu);
        if (gw.cmds.size() > before) return gw.cmds.back();
      }
      rt::sleep_ns(20 * kMs);
    }
    return CmdMsg{};
  };

  // Wait until Shield is attached to the gateway (first step may race start-up).
  rt::sleep_ns(300 * kMs);

  std::printf("A: healthy planner -> proposals approved quickly\n");
  for (uint32_t k = 1; k <= 5; ++k) {
    CmdMsg c = run_step(k, true, true);
    CHECK(c.step == k);
    CHECK(c.source == static_cast<uint8_t>(CommandSource::CoreApproved));
    CHECK(c.action == static_cast<uint8_t>(Action::Science));
    CHECK(c.shield_latency_ms < 50);
  }

  std::printf("B: planner alive but silent -> fallback at the 130 ms decision point, before the 150 ms deadline\n");
  for (uint32_t k = 6; k <= 8; ++k) {
    CmdMsg c = run_step(k, false, true);
    CHECK(c.step == k);
    CHECK(c.source == static_cast<uint8_t>(CommandSource::ShieldFallback));
    CHECK(c.reject_reasons & kRejNoProposal);
    CHECK(c.shield_latency_ms >= 125 && c.shield_latency_ms < 150);  // decides 20 ms before the deadline
    std::printf("   step %u fallback after %.1f ms\n", k, c.shield_latency_ms);
  }

  std::printf("C: planner dead (no heartbeat) -> detected, restart requested, still on time\n");
  rt::sleep_ns(1200 * kMs);  // > heartbeat timeout of 1000 ms
  CmdMsg c = run_step(9, false, false);
  CHECK(c.step == 9 && c.planner_alive == 0);
  CHECK(c.reject_reasons & kRejPlannerDown);
  CHECK(c.mode == static_cast<uint8_t>(Mode::Degraded));
  CHECK(c.shield_latency_ms < 300);
  char lbuf[64];
  auto lr = launcher->receive(lbuf, sizeof lbuf, 4000 * kMs);
  CHECK(lr.kind == ipc::RecvResult::Pulse && lr.code == kPulseRestartCore);

  std::printf("D: heartbeat returns -> planner up again, proposals approved\n");
  c = run_step(10, true, true);
  c = run_step(11, true, true);
  CHECK(c.planner_alive == 1 && c.source == static_cast<uint8_t>(CommandSource::CoreApproved));

  kill(pid, SIGTERM);
  waitpid(pid, nullptr, 0);
  gw.stop = true;
  server.join();
  if (failures) {
    std::printf("test_shield_process: %d check(s) FAILED\n", failures);
    return 1;
  }
  std::printf("test_shield_process: all checks passed\n");
  return 0;
}
