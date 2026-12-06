// eclipse_shield — independent safety supervisor (highest application priority).
//
// Per control step:
//   1. eclipse_gateway sends a SNAPSHOT_READY pulse; Shield fetches the measurement.
//   2. Shield waits — bounded by TimerTimeout — for Eclipse Core's PROPOSAL for that step.
//   3. It approves the proposal or substitutes a conservative command, and sends the
//      COMMAND to the gateway before the decision deadline, whatever the planner does.
//
// In parallel it watches Core's heartbeat pulses. When they stop (crash or hang), Shield
// marks the planner down, keeps commanding safe fallbacks, and asks eclipse_launcher to
// restart Core. Shield never sends a blocking message to Core, so a stuck planner can
// never stall it.
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cstdarg>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>

#include "eclipse/fdir.hpp"
#include "eclipse/ipc.hpp"
#include "eclipse/protocol.hpp"
#include "eclipse/rt.hpp"
#include "eclipse/shield.hpp"

using namespace eclipse;

namespace {

constexpr const char* kWho = "shield";
constexpr int64_t kMs = 1'000'000;
// Time between Shield's own decision point and the hard deadline. It must cover the delay
// from "timer due" to "command issued" on the target. Measured on QNX 8.0 (QEMU on a laptop,
// CPU overload): median 1.5 ms, worst 13.9 ms, so 10 ms was too thin (ENGINEERING_NOTES §12).
constexpr double kDecisionGuardMs = 20.0;

struct Shield {
  std::unique_ptr<ipc::Channel> ch;
  std::unique_ptr<ipc::Connection> gw;
  std::unique_ptr<ipc::Connection> launcher;

  ContextMsg ctx_msg{};
  Context ctx;
  uint32_t ctx_version = 0;
  uint32_t mission_id = 0;
  ConfigMsg cfg = default_config();

  ShieldParams params;
  ShieldState state;
  HealthEstimator fdir;

  // current step
  bool pending = false;
  uint32_t step = 0;
  MeasMsg meas{};
  double gw_receive_ns = 0;
  int64_t t_ready = 0, deadline = 0;
  bool have_proposal = false;
  ProposalMsg proposal{};
  ProposalMsg early{};  // proposal that arrived before our snapshot pulse
  bool have_early = false;

  // last executed command (for FDIR)
  Action last_action = Action::Idle;
  int32_t last_task = 0;

  // heartbeat
  int64_t last_hb = 0, prev_hb = 0;
  int64_t last_restart_req = 0;
  int64_t restart_interval_ns = 3000 * kMs;  // doubles while the planner stays down
  double last_hb_interval_ms = 0;

  rt::LatencyStats decide_stats{0};
  rt::LatencyStats hb_stats{0};
  uint32_t decisions = 0;

  void event(EventCode code, int32_t task, const char* fmt, ...) __attribute__((format(printf, 4, 5)));
  bool fetch_snapshot();
  void decide_now(bool timed_out);
  void check_heartbeat(int64_t now);
  void run();
};

void Shield::event(EventCode code, int32_t task, const char* fmt, ...) {
  EventIpc e{};
  e.hdr.type = static_cast<uint16_t>(IpcType::Event);
  e.hdr.sender_pid = static_cast<uint32_t>(getpid());
  e.ev.step = step;
  e.ev.code = static_cast<uint16_t>(code);
  e.ev.source = 1;
  e.ev.task_id = task;
  va_list ap;
  va_start(ap, fmt);
  std::vsnprintf(e.ev.text, sizeof e.ev.text, fmt, ap);
  va_end(ap);
  rt::log(kWho, "step %u: %s", step, e.ev.text);
  IpcAck ack{};
  if (gw) gw->send(&e, sizeof e, &ack, sizeof ack, 20 * kMs);  // best effort, bounded
}

bool Shield::fetch_snapshot() {
  GetSnapshotReq req{};
  req.hdr.type = static_cast<uint16_t>(IpcType::GetSnapshot);
  req.hdr.sender_pid = static_cast<uint32_t>(getpid());
  req.last_step = 0;
  req.wait = 0;  // the gateway already has it: never block here
  SnapshotReply rep{};
  if (gw->send(&req, sizeof req, &rep, sizeof rep, 50 * kMs) != 0) {
    rt::log(kWho, "snapshot fetch failed: %s", std::strerror(errno));
    return false;
  }
  if (rep.mission_id != mission_id) {  // new mission: start from a clean state
    mission_id = rep.mission_id;
    state = ShieldState();
    fdir.reset();
    last_action = Action::Idle;
    last_task = 0;
    have_early = false;
  }
  if (rep.context_version != ctx_version) {
    GetContextReq creq{};
    creq.hdr.type = static_cast<uint16_t>(IpcType::GetContext);
    if (gw->send(&creq, sizeof creq, &ctx_msg, sizeof ctx_msg, 100 * kMs) == 0) {
      ctx = Context(ctx_msg);
      ctx_version = rep.context_version;
      params.control_period_s = ctx_msg.control_period_s;
    }
  }
  cfg = rep.cfg;
  params.emergency_pct = cfg.emergency_pct;
  meas = rep.meas;
  gw_receive_ns = rep.gw_receive_mono_ns;
  return ctx.valid();
}

void Shield::decide_now(bool timed_out) {
  Proposal p;
  p.present = have_proposal;
  if (have_proposal) {
    p.step = proposal.step;
    p.action = static_cast<Action>(proposal.action);
    p.task_id = proposal.task_id;
  }
  Verdict v = decide(state, params, p, step, meas, ctx, fdir, cfg.shield_enabled != 0);

  CommandIpc out{};
  out.hdr.type = static_cast<uint16_t>(IpcType::Command);
  out.hdr.sender_pid = static_cast<uint32_t>(getpid());
  CmdMsg& c = out.cmd;
  c.step = step;
  c.action = static_cast<uint8_t>(v.action);
  c.task_id = v.task_id;
  c.source = static_cast<uint8_t>(v.source);
  c.mode = static_cast<uint8_t>(v.mode);
  c.planner_alive = state.planner_alive;
  c.reject_reasons = v.reasons;
  c.health_flags = fdir.belief().flags;
  c.solar_factor_est = fdir.belief().solar_factor;
  c.battery_factor_est = fdir.belief().battery_factor;
  c.controller = cfg.controller;
  if (have_proposal) {
    c.proposed_action = proposal.action;
    c.proposed_task_id = proposal.task_id;
    c.plan = proposal.plan;
  } else {
    c.proposed_action = 255;  // none
  }
  const int64_t now = rt::mono_ns();
  c.shield_latency_ms = (now - t_ready) / 1e6;
  c.e2e_ms = gw_receive_ns > 0 ? (now - static_cast<int64_t>(gw_receive_ns)) / 1e6 : 0;
  c.heartbeat_age_ms = (now - last_hb) / 1e6;
  c.heartbeat_interval_ms = last_hb_interval_ms;
  decide_stats.add(c.shield_latency_ms);
  rt::trace_mark(rt::kTraceCommand, static_cast<int>(step), static_cast<int>(c.shield_latency_ms * 1000));

  IpcAck ack{};
  if (gw->send(&out, sizeof out, &ack, sizeof ack, 50 * kMs) != 0)
    rt::log(kWho, "command send failed: %s", std::strerror(errno));

  if (v.mode_changed) event(EventCode::ModeChange, 0, "mode -> %s", mode_name(v.mode));
  if (v.source == CommandSource::ShieldOverride)
    event(EventCode::ShieldReject, proposal.task_id, "rejected %s (reasons 0x%x) -> %s",
          action_name(static_cast<Action>(proposal.action)), v.reasons, action_name(v.action));
  else if (v.source == CommandSource::ShieldFallback && timed_out && state.planner_alive)
    event(EventCode::Fallback, 0, "no proposal within %.0f ms -> %s", cfg.shield_deadline_ms - kDecisionGuardMs,
          action_name(v.action));

  last_action = v.action;
  last_task = v.task_id;
  pending = false;
  have_proposal = false;
  ++decisions;
}

void Shield::check_heartbeat(int64_t now) {
  const int64_t timeout = static_cast<int64_t>(cfg.heartbeat_timeout_ms * kMs);
  if (state.planner_alive && now - last_hb > timeout) {
    state.planner_alive = false;
    event(EventCode::PlannerDown, 0, "planner heartbeat lost (%.0f ms) - fallback control", (now - last_hb) / 1e6);
  }
  // Restarting cannot help a planner that is merely starved of CPU, so repeated requests
  // back off exponentially (3 s, 6 s, 12 s ... 48 s) until the heartbeat comes back.
  if (!state.planner_alive && now - last_restart_req > restart_interval_ns) {
    if (last_restart_req > 0) restart_interval_ns = std::min<int64_t>(restart_interval_ns * 2, 48'000 * kMs);
    last_restart_req = now;
    if (!launcher) launcher = ipc::Connection::open(ipc::service_name(kNameLauncher), -1);
    if (launcher && launcher->pulse(kPulseRestartCore, 0) == 0)
      rt::log(kWho, "asked launcher to restart eclipse_core");
  }
}

void Shield::run() {
  ch = ipc::Channel::attach(ipc::service_name(kNameShield));
  if (!ch) {
    rt::log(kWho, "cannot attach %s: %s", kNameShield, std::strerror(errno));
    return;
  }
  gw = ipc::Connection::open(ipc::service_name(kNameGateway), 10'000 * kMs);
  if (!gw) {
    rt::log(kWho, "gateway not reachable");
    return;
  }
  rt::log(kWho, "ready (pid %d, priority %d, native QNX IPC: %s)", getpid(), rt::self_priority(),
          ipc::native_qnx() ? "yes" : "no");
  last_hb = rt::mono_ns() + 2000 * kMs;  // start-up grace period for Core

  union {
    ProposalMsg proposal;
    IpcHeader hdr;
    char raw[sizeof(ProposalMsg) + 64];
  } buf;

  for (;;) {
    const int64_t now = rt::mono_ns();
    int64_t wait = 50 * kMs;  // also the heartbeat-check period
    if (pending) wait = std::min(wait, std::max<int64_t>(0, deadline - now));
    ipc::RecvResult r = ch->receive(&buf, sizeof buf, wait);
    const int64_t t = rt::mono_ns();

    if (r.kind == ipc::RecvResult::Pulse) {
      if (r.code == kPulseHeartbeat) {
        if (prev_hb > 0) {
          last_hb_interval_ms = (t - prev_hb) / 1e6;
          hb_stats.add(last_hb_interval_ms);
        }
        prev_hb = t;
        last_hb = t;
        if (!state.planner_alive) {
          state.planner_alive = true;
          restart_interval_ns = 3000 * kMs;
          last_restart_req = 0;
          event(EventCode::PlannerUp, 0, "planner heartbeat restored");
        }
      } else if (r.code == kPulseSnapshotReady) {
        if (pending) decide_now(true);  // never leave a step undecided
        step = static_cast<uint32_t>(r.value);
        t_ready = t;
        rt::trace_mark(rt::kTraceStepReady, static_cast<int>(step), 0);
        // Decide a guard interval before the hard deadline, so that even a fallback command
        // (decided when the timer fires) is out before the deadline itself.
        deadline = t + static_cast<int64_t>(std::max(1.0, cfg.shield_deadline_ms - kDecisionGuardMs) * kMs);
        if (fetch_snapshot()) {
          for (const std::string& s : fdir.update(meas, ctx, last_action, last_task))
            event(EventCode::FaultDetected, 0, "%s", s.c_str());
          pending = true;
          if (have_early && early.step == step && early.mission_id == mission_id) {
            proposal = early;
            have_proposal = true;
          }
          have_early = false;
          if (have_proposal) decide_now(false);
        }
      } else if (r.code == kPulseShutdown) {
        break;
      }
    } else if (r.kind == ipc::RecvResult::Message) {
      IpcAck ack{0};
      if (buf.hdr.type == static_cast<uint16_t>(IpcType::Proposal) && r.len >= sizeof(ProposalMsg)) {
        ch->reply(r.handle, &ack, sizeof ack);  // reply first: Core is never held up by Shield
        if (pending && buf.proposal.step == step) {
          proposal = buf.proposal;
          have_proposal = true;
          decide_now(false);
        } else if (buf.proposal.step > step || !pending) {
          early = buf.proposal;
          have_early = true;
        }
      } else {
        ch->reply_error(r.handle, ENOSYS);
      }
    } else if (r.kind == ipc::RecvResult::Unblock) {
      // Shield answers every request at once, so this is normally a request already answered;
      // releasing it anyway guarantees no client can ever be left blocked on Shield (QNX holds
      // an unblocking client until its server replies). A stale handle just returns an error.
      ch->reply_error(r.handle, ETIMEDOUT);
    } else if (r.kind == ipc::RecvResult::Error) {
      rt::log(kWho, "receive error: %s", std::strerror(r.err));
      rt::sleep_ns(10 * kMs);
    }

    const int64_t after = rt::mono_ns();
    if (pending && after >= deadline) decide_now(true);
    check_heartbeat(after);
  }
}

}  // namespace

int main(int argc, char** argv) {
  int prio = rt::kPrioShield;
  for (int i = 1; i < argc; ++i)
    if (std::strcmp(argv[i], "-p") == 0 && i + 1 < argc) prio = std::atoi(argv[++i]);
  rt::set_self_priority(prio, kWho);
  Shield s;
  s.run();
  return 0;
}
