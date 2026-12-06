// eclipse_gateway — the spacecraft's interface to the (simulated) outside world.
//
//   Eclipse Twin (host) ⇄ TCP ⇄ eclipse_gateway ⇄ QNX message passing ⇄ Core / Shield
//
// TCP thread : receives CONTEXT / CONFIG / MEAS / FAULT / RESET frames from the twin.
//              On each MEAS it stores the snapshot, releases any planner blocked in
//              GET_SNAPSHOT (deferred MsgReply) and pulses Shield (SNAPSHOT_READY).
// IPC thread : serves GET_SNAPSHOT / GET_CONTEXT, receives COMMANDs from Shield and
//              EVENTs from everyone, and forwards them to the twin as CMD / EVENT frames.
//
// The gateway also keeps runtime statistics and sends a RUNTIME frame every few steps.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

#include "eclipse/devfs.hpp"
#include "eclipse/ipc.hpp"
#include "eclipse/protocol.hpp"
#include "eclipse/rt.hpp"

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0  // SIGPIPE is ignored in main() as well
#endif

using namespace eclipse;

namespace {

constexpr const char* kWho = "gateway";
constexpr int64_t kMs = 1'000'000;

bool read_full(int fd, void* p, size_t n) {
  char* c = static_cast<char*>(p);
  while (n) {
    ssize_t r = recv(fd, c, n, 0);
    if (r <= 0) {
      if (r < 0 && errno == EINTR) continue;
      return false;
    }
    c += r;
    n -= static_cast<size_t>(r);
  }
  return true;
}

struct Gateway {
  std::unique_ptr<ipc::Channel> ch;
  int port = 7700;

  std::mutex mu;  // protects everything below
  ContextMsg ctx{};
  SnapshotReply snap{};
  bool have_meas = false;
  std::vector<ipc::ReplyHandle> waiters;  // planners blocked in GET_SNAPSHOT(wait=1)
  int client = -1;
  std::mutex tx_mu;  // serialises writes to the twin

  std::unique_ptr<ipc::Connection> shield, core, launcher;  // pulses only (used under mu)

  // runtime statistics
  rt::LatencyStats plan_stats{0}, shield_stats{0}, e2e_stats{0}, hb_stats{0};
  StatusIpc status{};
  double last_hb_age = 0;
  uint8_t last_planner_alive = 1;
  uint32_t cmds_since_runtime = 0;

  // for /dev/eclipse (QNX resource manager)
  CmdMsg last_cmd{};
  bool have_cmd = false;
  std::deque<EventMsg> events;

  devfs::View view() {
    std::lock_guard<std::mutex> g(mu);
    devfs::View v;
    v.have_cmd = have_cmd;
    v.have_meas = have_meas;
    v.mission_id = snap.mission_id;
    v.cmd = last_cmd;
    v.meas = snap.meas;
    v.status = status;
    v.on_qnx = ipc::native_qnx();
    v.prio_gateway = rt::self_priority();
    v.shield = shield_stats.summary();
    v.plan = plan_stats.summary();
    v.events = events;
    return v;
  }

  // Forward a flight-software fault (from the twin's Fault Lab or from /dev/eclipse/fault).
  void inject(FlightFault kind, double magnitude) {
    std::lock_guard<std::mutex> g(mu);
    switch (kind) {
      case FlightFault::PlannerCrash: pulse(core, kNameCore, kPulseInjectCrash, 0); break;
      case FlightFault::PlannerHang: pulse(core, kNameCore, kPulseInjectHang, 0); break;
      case FlightFault::CpuOverload:
        pulse(launcher, kNameLauncher, kPulseOverloadOn, static_cast<int32_t>(magnitude > 0 ? magnitude : 4));
        break;
      case FlightFault::ClearOverload: pulse(launcher, kNameLauncher, kPulseOverloadOff, 0); break;
    }
    rt::log(kWho, "fault injection %u forwarded", static_cast<unsigned>(kind));
  }

  void send_frame(FrameType type, const void* payload, uint32_t len) {
    std::lock_guard<std::mutex> g(tx_mu);
    if (client < 0) return;
    FrameHeader h{kMagic, static_cast<uint16_t>(type), kProtocolVersion, len};
    if (send(client, &h, sizeof h, MSG_NOSIGNAL) < 0 || (len && send(client, payload, len, MSG_NOSIGNAL) < 0))
      rt::log(kWho, "send to twin failed: %s", std::strerror(errno));
  }

  void pulse(std::unique_ptr<ipc::Connection>& conn, const char* name, int8_t code, int32_t value) {
    if (!conn) conn = ipc::Connection::open(ipc::service_name(name), -1);
    if (conn && conn->pulse(code, value) != 0) {
      conn.reset();  // the process may have restarted: reconnect next time
      conn = ipc::Connection::open(ipc::service_name(name), -1);
      if (conn) conn->pulse(code, value);
    }
  }

  void send_runtime() {
    RuntimeMsg r{};
    r.on_qnx = ipc::native_qnx();
    r.planner_alive = last_planner_alive;
    r.overload_active = status.overload_active;
    r.core_restarts = status.core_restarts;
    r.core_pid = status.core_pid;
    r.gateway_pid = static_cast<uint32_t>(getpid());
    r.prio_core = rt::kPrioCore;
    r.prio_shield = rt::kPrioShield;
    r.prio_gateway = rt::self_priority();
    r.prio_load = status.prio_load;
    r.heartbeat_age_ms = last_hb_age;
    r.plan = plan_stats.summary();
    r.shield = shield_stats.summary();
    r.e2e = e2e_stats.summary();
    r.heartbeat = hb_stats.summary();
    send_frame(FrameType::Runtime, &r, sizeof r);
  }

  // ------------------------------------------------------------ twin -> gateway
  void handle_frame(FrameType type, const std::vector<char>& p) {
    switch (type) {
      case FrameType::Context: {
        if (p.size() != sizeof(ContextMsg)) break;
        std::lock_guard<std::mutex> g(mu);
        std::memcpy(&ctx, p.data(), sizeof ctx);
        snap.context_version = ctx.version;
        break;
      }
      case FrameType::Config: {
        if (p.size() != sizeof(ConfigMsg)) break;
        std::lock_guard<std::mutex> g(mu);
        std::memcpy(&snap.cfg, p.data(), sizeof(ConfigMsg));
        plan_stats.set_deadline(snap.cfg.plan_budget_ms);
        shield_stats.set_deadline(snap.cfg.shield_deadline_ms);
        break;
      }
      case FrameType::Reset: {
        std::lock_guard<std::mutex> g(mu);
        snap.mission_id++;
        snap.meas = MeasMsg{};
        snap.last_action = 0;
        snap.last_task_id = 0;
        have_meas = false;
        plan_stats.reset();
        shield_stats.reset();
        e2e_stats.reset();
        hb_stats.reset();
        have_cmd = false;
        events.clear();
        rt::log(kWho, "new mission #%u", snap.mission_id);
        break;
      }
      case FrameType::Meas: {
        if (p.size() != sizeof(MeasMsg)) break;
        std::lock_guard<std::mutex> g(mu);
        std::memcpy(&snap.meas, p.data(), sizeof(MeasMsg));
        snap.gw_receive_mono_ns = static_cast<double>(rt::mono_ns());
        have_meas = true;
        for (auto h : waiters) ch->reply(h, &snap, sizeof snap);  // release blocked planners
        waiters.clear();
        pulse(shield, kNameShield, kPulseSnapshotReady, static_cast<int32_t>(snap.meas.step));
        break;
      }
      case FrameType::Fault: {
        if (p.size() != sizeof(FaultMsg)) break;
        FaultMsg f;
        std::memcpy(&f, p.data(), sizeof f);
        inject(static_cast<FlightFault>(f.kind), f.magnitude);
        break;
      }
      default:
        break;
    }
  }

  void tcp_loop() {
    int ls = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(static_cast<uint16_t>(port));
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(ls, reinterpret_cast<sockaddr*>(&a), sizeof a) < 0 || listen(ls, 1) < 0) {
      rt::log(kWho, "cannot listen on port %d: %s", port, std::strerror(errno));
      std::exit(1);
    }
    rt::log(kWho, "listening for Eclipse Twin on TCP port %d", port);
    for (;;) {
      int c = accept(ls, nullptr, nullptr);
      if (c < 0) continue;
      setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
      {
        std::lock_guard<std::mutex> g(tx_mu);
        client = c;
      }
      rt::log(kWho, "Eclipse Twin connected");
      Hello h{};
      std::snprintf(h.software, sizeof h.software, "EclipseOS flight 0.1");
      h.on_qnx = ipc::native_qnx();
      h.pid = static_cast<uint32_t>(getpid());
      send_frame(FrameType::Hello, &h, sizeof h);
      std::vector<char> payload;
      for (;;) {
        FrameHeader fh;
        if (!read_full(c, &fh, sizeof fh)) break;
        if (fh.magic != kMagic || fh.length > (1u << 20)) {
          rt::log(kWho, "bad frame (magic 0x%08x, length %u): dropping connection", fh.magic, fh.length);
          break;
        }
        payload.resize(fh.length);
        if (fh.length && !read_full(c, payload.data(), fh.length)) break;
        handle_frame(static_cast<FrameType>(fh.type), payload);
      }
      {
        std::lock_guard<std::mutex> g(tx_mu);
        close(client);
        client = -1;
      }
      rt::log(kWho, "Eclipse Twin disconnected");
    }
  }

  // ------------------------------------------------------------ onboard IPC
  void ipc_loop() {
    union {
      IpcHeader hdr;
      GetSnapshotReq snapreq;
      CommandIpc cmd;
      EventIpc ev;
      StatusIpc st;
      char raw[sizeof(CommandIpc) + 64];
    } buf;
    for (;;) {
      ipc::RecvResult r = ch->receive(&buf, sizeof buf, 100 * kMs);
      if (r.kind == ipc::RecvResult::Unblock) {
        std::lock_guard<std::mutex> g(mu);
        for (auto it = waiters.begin(); it != waiters.end(); ++it)
          if (*it == r.handle) {
            waiters.erase(it);
            ch->reply_error(r.handle, ETIMEDOUT);
            break;
          }
        continue;
      }
      if (r.kind != ipc::RecvResult::Message) continue;
      IpcAck ack{0};
      switch (static_cast<IpcType>(buf.hdr.type)) {
        case IpcType::GetSnapshot: {
          std::lock_guard<std::mutex> g(mu);
          if (buf.snapreq.wait && (!have_meas || buf.snapreq.last_step >= snap.meas.step) &&
              snap.meas.step != 0xFFFFFFFFu)
          {  // reply later, when a new step arrives. A handle can be reused after its
             // client died (fd / rcvid reuse), so never keep the same handle twice.
            bool dup = false;
            for (auto h : waiters) dup |= (h == r.handle);
            if (!dup) waiters.push_back(r.handle);
          }
          else
            ch->reply(r.handle, &snap, sizeof snap);
          break;
        }
        case IpcType::GetContext: {
          std::lock_guard<std::mutex> g(mu);
          ch->reply(r.handle, &ctx, sizeof ctx);
          break;
        }
        case IpcType::Command: {
          ch->reply(r.handle, &ack, sizeof ack);  // Shield must never wait on the network
          const CmdMsg& c = buf.cmd.cmd;
          {
            std::lock_guard<std::mutex> g(mu);
            snap.last_action = c.action;
            snap.last_task_id = c.task_id;
            last_hb_age = c.heartbeat_age_ms;
            last_planner_alive = c.planner_alive;
            last_cmd = c;
            have_cmd = true;
          }
          if (c.proposed_action != 255) plan_stats.add(c.plan.compute_ms);
          shield_stats.add(c.shield_latency_ms);
          e2e_stats.add(c.e2e_ms);
          if (c.heartbeat_interval_ms > 0) hb_stats.add(c.heartbeat_interval_ms);
          send_frame(FrameType::Cmd, &c, sizeof c);
          if (++cmds_since_runtime >= 5) {
            cmds_since_runtime = 0;
            send_runtime();
          }
          break;
        }
        case IpcType::Event: {
          ch->reply(r.handle, &ack, sizeof ack);
          send_frame(FrameType::Event, &buf.ev.ev, sizeof(EventMsg));
          std::lock_guard<std::mutex> g(mu);
          events.push_back(buf.ev.ev);
          if (events.size() > devfs::kMaxEvents) events.pop_front();
          break;
        }
        case IpcType::Status: {
          ch->reply(r.handle, &ack, sizeof ack);
          std::lock_guard<std::mutex> g(mu);
          status = buf.st;
          core.reset();  // Core may have restarted under a new connection
          break;
        }
        default:
          ch->reply_error(r.handle, ENOSYS);
      }
    }
  }
};

}  // namespace

int main(int argc, char** argv) {
  std::signal(SIGPIPE, SIG_IGN);  // a vanished ground client must not kill the gateway
  Gateway gw;
  int prio = rt::kPrioGateway;
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--port") == 0 && i + 1 < argc) gw.port = std::atoi(argv[++i]);
    else if (std::strcmp(argv[i], "-p") == 0 && i + 1 < argc) prio = std::atoi(argv[++i]);
  }
  rt::set_self_priority(prio, kWho);
  gw.ch = ipc::Channel::attach(ipc::service_name(kNameGateway));
  if (!gw.ch) {
    rt::log(kWho, "cannot attach %s: %s", kNameGateway, std::strerror(errno));
    return 1;
  }
  gw.snap.cfg = default_config();
  gw.snap.mission_id = 1;
  rt::log(kWho, "ready (pid %d, priority %d, native QNX IPC: %s)", getpid(), rt::self_priority(),
          ipc::native_qnx() ? "yes" : "no");
  // /dev/eclipse (or /dev/eclipse_<instance> when several stacks share a machine)
  {
    const char* inst = std::getenv("ECLIPSE_INSTANCE");
    std::string root = std::string("/dev/eclipse") + (inst && *inst ? std::string("_") + inst : "");
    devfs::serve(root, [&gw] { return gw.view(); },
                 [&gw](const devfs::FaultRequest& f) { gw.inject(f.kind, f.magnitude); });
  }
  std::thread ipc_thread([&] {
    rt::set_self_priority(prio, kWho);
    gw.ipc_loop();
  });
  gw.tcp_loop();
  ipc_thread.join();
  return 0;
}
