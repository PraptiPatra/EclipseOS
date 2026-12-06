// eclipse_core — the mission planner (medium priority).
//
// Loop: wait for the next measurement snapshot from eclipse_gateway, update its own fault
// beliefs, run the selected planner (C0 static / C1 reactive / C2 ECLIPSE-R) within the
// runtime budget, and send a PROPOSAL to eclipse_shield. Core never commands the
// spacecraft directly: Shield decides.
//
// A separate heartbeat thread pulses Shield only while the planning loop is making
// progress, so a hung planner (infinite loop) stops the heartbeat even though the process
// is still alive. Fault injection pulses on Core's own channel simulate a crash (SIGSEGV)
// or a hang, for the Fault Lab.
#include <signal.h>
#include <sys/resource.h>
#include <unistd.h>

#include <atomic>
#include <csignal>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <string>
#include <thread>

#include "eclipse/fdir.hpp"
#include "eclipse/ipc.hpp"
#include "eclipse/planner.hpp"
#include "eclipse/protocol.hpp"
#include "eclipse/rt.hpp"

using namespace eclipse;

namespace {

constexpr const char* kWho = "core";
constexpr int64_t kMs = 1'000'000;

std::atomic<int64_t> g_last_progress{0};
std::atomic<bool> g_waiting{true};
std::atomic<bool> g_hang{false};
// Address 0, kept in a volatile global so the compiler cannot see (and optimise away) the
// deliberate null-pointer write used by the crash injection.
void* volatile g_null_target = nullptr;
std::atomic<bool> g_stop{false};
std::atomic<uint32_t> g_loop{0};
std::atomic<int64_t> g_hb_period_ns{200 * kMs};

void mark_progress() { g_last_progress.store(rt::mono_ns(), std::memory_order_relaxed); }

// Heartbeat: pulse Shield while the planner is alive and making progress.
void heartbeat_thread() {
  rt::set_self_priority(rt::kPrioCoreHb, "core-hb");
  std::unique_ptr<ipc::Connection> shield;
  while (!g_stop) {
    rt::sleep_ns(g_hb_period_ns.load());
    if (!shield) shield = ipc::Connection::open(ipc::service_name(kNameShield), -1);
    if (!shield) continue;
    const bool progressing = rt::mono_ns() - g_last_progress.load() < 500 * kMs;
    if (g_waiting.load() || progressing) {
      if (shield->pulse(kPulseHeartbeat, static_cast<int32_t>(g_loop.load())) != 0) shield.reset();
    }
  }
}

// Fault injection: crash or hang on command (from eclipse_gateway / Fault Lab).
void fault_thread(ipc::Channel* ch) {
  char buf[64];
  while (!g_stop) {
    ipc::RecvResult r = ch->receive(buf, sizeof buf, 200 * kMs);
    if (r.kind == ipc::RecvResult::Pulse) {
      if (r.code == kPulseInjectCrash) {
        rt::log(kWho, "FAULT INJECTION: simulated crash (SIGSEGV)");
        std::signal(SIGSEGV, SIG_DFL);
        // A genuine invalid memory access, like a real defect: the MMU faults and the kernel
        // delivers SIGSEGV synchronously. (A software raise() is handled differently by QNX's
        // crash-dump path and is not what a real bug looks like.)
        *static_cast<volatile int*>(g_null_target) = 1;
        raise(SIGSEGV);  // not reached
      } else if (r.code == kPulseInjectHang) {
        rt::log(kWho, "FAULT INJECTION: planner will hang in its next cycle");
        g_hang = true;
      } else if (r.code == kPulseShutdown) {
        g_stop = true;
      }
    } else if (r.kind == ipc::RecvResult::Message) {
      ch->reply_error(r.handle, ENOSYS);
    }
  }
}

struct Core {
  std::unique_ptr<ipc::Connection> gw, shield;
  ContextMsg ctx_msg{};
  Context ctx;
  uint32_t ctx_version = 0, mission_id = 0;
  HealthEstimator fdir;
  MarginCalibrator calib;
  StaticPlanner c0;
  ReactivePlanner c1;
  PredictivePlanner c2;
  std::map<int32_t, std::string> last_note;

  void send_event(uint32_t step, EventCode code, int32_t task, const std::string& text) {
    EventIpc e{};
    e.hdr.type = static_cast<uint16_t>(IpcType::Event);
    e.hdr.sender_pid = static_cast<uint32_t>(getpid());
    e.ev.step = step;
    e.ev.code = static_cast<uint16_t>(code);
    e.ev.source = 0;
    e.ev.task_id = task;
    std::snprintf(e.ev.text, sizeof e.ev.text, "%s", text.c_str());
    IpcAck ack{};
    gw->send(&e, sizeof e, &ack, sizeof ack, 50 * kMs);
  }

  bool connect() {
    gw = ipc::Connection::open(ipc::service_name(kNameGateway), 10'000 * kMs);
    shield = ipc::Connection::open(ipc::service_name(kNameShield), 10'000 * kMs);
    return gw && shield;
  }

  void run() {
    for (auto* p : {static_cast<Planner*>(&c0), static_cast<Planner*>(&c1), static_cast<Planner*>(&c2)})
      p->progress_hook = mark_progress;
    uint32_t last_step = 0;
    for (;;) {
      // ---- wait for a new snapshot (the gateway defers its reply until one exists)
      g_waiting = true;
      mark_progress();
      GetSnapshotReq req{};
      req.hdr.type = static_cast<uint16_t>(IpcType::GetSnapshot);
      req.hdr.sender_pid = static_cast<uint32_t>(getpid());
      req.last_step = last_step;
      req.wait = 1;
      SnapshotReply rep{};
      if (gw->send(&req, sizeof req, &rep, sizeof rep, -1) != 0) {
        rt::log(kWho, "gateway lost (%s); reconnecting", std::strerror(errno));
        rt::sleep_ns(200 * kMs);
        gw = ipc::Connection::open(ipc::service_name(kNameGateway), 10'000 * kMs);
        if (!gw) return;
        continue;
      }
      g_waiting = false;
      mark_progress();
      ++g_loop;
      g_hb_period_ns = static_cast<int64_t>(rep.cfg.heartbeat_period_ms * kMs);

      if (rep.mission_id != mission_id) {  // new mission
        mission_id = rep.mission_id;
        fdir.reset();
        calib.reset();
        c0.reset();
        c2.reset();
        last_note.clear();
        last_step = 0;
      }
      if (rep.context_version != ctx_version) {
        GetContextReq creq{};
        creq.hdr.type = static_cast<uint16_t>(IpcType::GetContext);
        if (gw->send(&creq, sizeof creq, &ctx_msg, sizeof ctx_msg, 200 * kMs) == 0) {
          ctx = Context(ctx_msg);
          ctx_version = rep.context_version;
          c0.reset();
          rt::log(kWho, "context v%u: %u tasks, %u eclipses, %u contacts", ctx_version, ctx_msg.n_tasks,
                  ctx_msg.n_eclipses, ctx_msg.n_contacts);
        }
      }
      if (!ctx.valid()) continue;
      const uint32_t step = rep.meas.step;
      last_step = step;

      for (const std::string& s : fdir.update(rep.meas, ctx, static_cast<Action>(rep.last_action), rep.last_task_id))
        send_event(step, EventCode::FaultDetected, 0, "core FDIR " + s + " -> replanning with revised model");

      // Model-error calibration always runs (also in fixed mode, for telemetry/comparison).
      calib.update(rep.meas, fdir.believed_temp_c(), static_cast<Action>(rep.last_action), rep.last_task_id, ctx,
                   fdir.belief());

      if (g_hang) {  // simulated software defect: an infinite loop at Core's priority
        rt::log(kWho, "hanging (infinite loop)");
        volatile uint64_t spin = 0;
        for (;;) ++spin;
      }

      PlannerInput in;
      in.meas = rep.meas;
      in.ctx = &ctx;
      in.cfg = rep.cfg;
      in.health = fdir.belief();
      in.believed_temp_c = fdir.believed_temp_c();
      in.calib = &calib;
      Planner* planner = &c2;
      switch (static_cast<Controller>(rep.cfg.controller)) {
        case Controller::Static: planner = &c0; break;
        case Controller::Reactive: planner = &c1; break;
        default: planner = &c2; break;
      }
      PlanOutput out = planner->plan(in);

      ProposalMsg p{};
      p.hdr.type = static_cast<uint16_t>(IpcType::Proposal);
      p.hdr.sender_pid = static_cast<uint32_t>(getpid());
      p.step = step;
      p.mission_id = mission_id;
      p.action = static_cast<uint8_t>(out.action);
      p.controller = rep.cfg.controller;
      p.task_id = out.task_id;
      p.health_flags = fdir.belief().flags;
      p.solar_factor_est = fdir.belief().solar_factor;
      p.battery_factor_est = fdir.belief().battery_factor;
      p.plan = out.summary;
      IpcAck ack{};
      if (shield->send(&p, sizeof p, &ack, sizeof ack, 100 * kMs) != 0) {
        rt::log(kWho, "proposal for step %u not delivered: %s", step, std::strerror(errno));
        shield = ipc::Connection::open(ipc::service_name(kNameShield), 1000 * kMs);
        if (!shield) return;
      }

      int sent = 0;
      for (const PlanNote& n : out.notes) {  // explain decisions, without repeating ourselves
        auto it = last_note.find(n.task_id);
        if (it != last_note.end() && it->second == n.text) continue;
        last_note[n.task_id] = n.text;
        send_event(step, n.code, n.task_id, n.text);
        if (++sent >= 4) break;
      }
    }
  }
};

}  // namespace

int main(int argc, char** argv) {
  int prio = rt::kPrioCore;
  for (int i = 1; i < argc; ++i)
    if (std::strcmp(argv[i], "-p") == 0 && i + 1 < argc) prio = std::atoi(argv[++i]);
  rt::set_self_priority(prio, kWho);

  // Recovery beats forensics: if Core crashes, the QNX dumper freezes it while writing its
  // memory to disk, and the launcher cannot restart it until that finishes. Cap the dump
  // (default 1 MB: registers and stacks, enough for a backtrace) so a crash costs
  // milliseconds, not seconds. ECLIPSE_CORE_DUMP_KB overrides it (0 = no memory dumped).
  {
    const char* kb = std::getenv("ECLIPSE_CORE_DUMP_KB");
    rlimit lim{};
    lim.rlim_cur = lim.rlim_max = static_cast<rlim_t>(kb ? std::atol(kb) : 1024) * 1024;
    setrlimit(RLIMIT_CORE, &lim);
  }

  auto ch = ipc::Channel::attach(ipc::service_name(kNameCore));
  if (!ch) {
    rt::log(kWho, "cannot attach %s: %s", kNameCore, std::strerror(errno));
    return 1;
  }
  Core core;
  if (!core.connect()) {
    rt::log(kWho, "gateway/shield not reachable");
    return 1;
  }
  rt::log(kWho, "ready (pid %d, priority %d, native QNX IPC: %s)", getpid(), rt::self_priority(),
          ipc::native_qnx() ? "yes" : "no");
  mark_progress();
  std::thread hb(heartbeat_thread);
  std::thread ft(fault_thread, ch.get());
  // Starvation protection: guaranteed CPU budget for the planning thread (sporadic server).
  // ECLIPSE_CORE_SPORADIC = "budget_ms/period_ms" (default 20/100) or "off" (ablation).
  {
    const char* env = std::getenv("ECLIPSE_CORE_SPORADIC");
    std::string spec = env ? env : "20/100";
    if (spec != "off") {
      rt::SporadicParams sp;
      sp.high = rt::kPrioCoreSporadic;
      sp.low = prio;
      double b = 20, per = 100;
      if (std::sscanf(spec.c_str(), "%lf/%lf", &b, &per) == 2 && b > 0 && per > b) {
        sp.budget_ns = static_cast<int64_t>(b * 1e6);
        sp.period_ns = static_cast<int64_t>(per * 1e6);
      }
      rt::set_self_sporadic(sp, kWho);
    } else {
      rt::log(kWho, "starvation protection OFF (ablation)");
    }
  }
  core.run();
  g_stop = true;
  hb.join();
  ft.join();
  return 0;
}
