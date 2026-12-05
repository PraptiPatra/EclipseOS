// eclipse_launcher — process supervisor for the EclipseOS flight stack.
//
// Starts eclipse_gateway, eclipse_shield and eclipse_core, then watches them:
//   * a child that dies (crash, SIGSEGV...) is restarted. Core is restarted after a short
//     back-off so that the crash is visible to Shield (heartbeat lost -> fallback), which
//     is exactly the situation the safety contract is about;
//   * RESTART_CORE pulse (from Shield, when Core's heartbeat stops because it hangs):
//     Core is killed with SIGKILL and started again;
//   * OVERLOAD_ON / OVERLOAD_OFF pulses (fault injection): start / stop eclipse_load, a
//     competing CPU hog at priority 30 — above the planner, below Shield;
//   * SHUTDOWN pulse or SIGTERM/SIGINT: stop everything.
//
// On QNX this is the job that the system's `slm` or a boot-script supervisor would do; we
// keep it small and explicit so its behaviour is easy to read and to test.
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include "eclipse/ipc.hpp"
#include "eclipse/protocol.hpp"
#include "eclipse/rt.hpp"

extern char** environ;

using namespace eclipse;

namespace {

constexpr const char* kWho = "launcher";
constexpr int64_t kMs = 1'000'000;
volatile std::sig_atomic_t g_term = 0;
void on_term(int) { g_term = 1; }

struct Child {
  std::string name;
  std::vector<std::string> args;
  pid_t pid = -1;
  int64_t restart_at = 0;  // 0 = no restart pending
  uint32_t restarts = 0;
  pid_t zombie = -1;       // killed but not yet exited
  int64_t started_at = 0;
};

struct Launcher {
  std::string bindir;
  int port = 7700;
  int64_t core_backoff_ns = 1500 * kMs;
  std::unique_ptr<ipc::Channel> ch;
  std::unique_ptr<ipc::Connection> gw;
  Child gateway, shield, core, load;
  bool overload = false;

  pid_t spawn(Child& c) {
    std::string path = bindir.empty() ? c.name : bindir + "/" + c.name;
    std::vector<char*> argv;
    argv.push_back(const_cast<char*>(path.c_str()));
    for (auto& a : c.args) argv.push_back(const_cast<char*>(a.c_str()));
    argv.push_back(nullptr);
    pid_t pid = -1;
    int rc = bindir.empty() ? posix_spawnp(&pid, path.c_str(), nullptr, nullptr, argv.data(), environ)
                            : posix_spawn(&pid, path.c_str(), nullptr, nullptr, argv.data(), environ);
    if (rc != 0) {
      rt::log(kWho, "cannot start %s: %s", path.c_str(), std::strerror(rc));
      return -1;
    }
    c.pid = pid;
    c.restart_at = 0;
    c.started_at = rt::mono_ns();
    rt::log(kWho, "started %s (pid %d)", c.name.c_str(), pid);
    return pid;
  }

  // Signal a child and wait (bounded) for it to exit. Never blocks the supervisor: on
  // Linux a process that is starved of CPU cannot even finish dying, so a child that does
  // not exit in time is left to reap() later.
  void kill_child(Child& c, int sig, int64_t wait_ns = 1000 * kMs) {
    if (c.pid <= 0) return;
    kill(c.pid, sig);
    int st;
    for (int64_t waited = 0; waited <= wait_ns; waited += 10 * kMs) {
      if (waitpid(c.pid, &st, WNOHANG) == c.pid) {
        c.pid = -1;
        return;
      }
      rt::sleep_ns(10 * kMs);
    }
    if (sig != SIGKILL) kill(c.pid, SIGKILL);
    c.zombie = c.pid;  // reap() collects it when it finally exits
    c.pid = -1;
  }

  void report_status() {
    if (!gw) gw = ipc::Connection::open(ipc::service_name(kNameGateway), 2000 * kMs);
    if (!gw) return;
    StatusIpc s{};
    s.hdr.type = static_cast<uint16_t>(IpcType::Status);
    s.hdr.sender_pid = static_cast<uint32_t>(getpid());
    s.core_restarts = core.restarts;
    s.core_pid = core.pid > 0 ? static_cast<uint32_t>(core.pid) : 0;
    s.overload_active = overload;
    s.prio_load = rt::kPrioLoad;
    IpcAck ack{};
    if (gw->send(&s, sizeof s, &ack, sizeof ack, 100 * kMs) != 0) gw.reset();
  }

  void restart_core(const char* why) {
    if (core.zombie > 0) {
      rt::log(kWho, "restart of eclipse_core requested (%s), previous instance still exiting", why);
      return;
    }
    if (core.pid > 0 && rt::mono_ns() - core.started_at < 3000 * kMs) {
      // Shield cannot know that Core was just (re)started: give it time to send heartbeats.
      rt::log(kWho, "restart of eclipse_core requested (%s), but it was started < 3 s ago: ignored", why);
      return;
    }
    rt::log(kWho, "restarting eclipse_core (%s)", why);
    kill_child(core, SIGKILL, 200 * kMs);
    core.restarts++;
    if (core.zombie > 0) {
      core.restart_at = 0;  // spawn the replacement once the old instance is gone
      rt::log(kWho, "eclipse_core (pid %d) has not exited yet (CPU starved?); replacement deferred", core.zombie);
    } else {
      spawn(core);
    }
    report_status();
  }

  void set_overload(bool on, int threads) {
    if (on && !overload) {
      load.args = {"-t", std::to_string(threads > 0 ? threads : 4), "-p", std::to_string(rt::kPrioLoad)};
      if (spawn(load) > 0) overload = true;
    } else if (!on && overload) {
      kill_child(load, SIGTERM);
      overload = false;
    }
    rt::log(kWho, "CPU overload %s", overload ? "ON" : "OFF");
    report_status();
  }

  void reap(int64_t now) {
    int st;
    pid_t pid;
    while ((pid = waitpid(-1, &st, WNOHANG)) > 0) {
      bool known = false;
      for (Child* c : {&gateway, &shield, &core, &load}) {
        if (c->zombie == pid) {  // a child we had killed has finally exited
          c->zombie = -1;
          known = true;
          if (c == &core && c->pid < 0) spawn(*c), report_status();
          break;
        }
        if (c->pid != pid) continue;
        known = true;
        c->pid = -1;
        const bool sig = WIFSIGNALED(st);
        rt::log(kWho, "%s (pid %d) exited: %s %d", c->name.c_str(), pid, sig ? "signal" : "status",
                sig ? WTERMSIG(st) : WEXITSTATUS(st));
        if (c == &load) {
          overload = false;
        } else if (c == &core) {
          c->restart_at = now + core_backoff_ns;  // back-off: Shield covers the gap
        } else {
          c->restart_at = now + 200 * kMs;
        }
      }
      (void)known;
    }
    for (Child* c : {&gateway, &shield, &core}) {
      if (c->pid < 0 && c->zombie < 0 && c->restart_at > 0 && now >= c->restart_at) {
        if (c == &core) core.restarts++;
        spawn(*c);
        report_status();
      }
    }
  }

  int run() {
    ch = ipc::Channel::attach(ipc::service_name(kNameLauncher));
    if (!ch) {
      rt::log(kWho, "cannot attach %s: %s", kNameLauncher, std::strerror(errno));
      return 1;
    }
    gateway = {"eclipse_gateway", {"--port", std::to_string(port)}};
    shield = {"eclipse_shield", {}};
    core = {"eclipse_core", {}};
    load = {"eclipse_load", {}};
    if (spawn(gateway) < 0) return 1;
    rt::sleep_ns(100 * kMs);  // let the gateway register its name first
    spawn(shield);
    rt::sleep_ns(50 * kMs);
    spawn(core);
    report_status();
    rt::log(kWho, "EclipseOS flight stack running (native QNX IPC: %s)", ipc::native_qnx() ? "yes" : "no");

    char buf[64];
    while (!g_term) {
      ipc::RecvResult r = ch->receive(buf, sizeof buf, 100 * kMs);
      if (r.kind == ipc::RecvResult::Pulse) {
        switch (r.code) {
          case kPulseRestartCore: restart_core("requested by Shield: heartbeat lost"); break;
          case kPulseOverloadOn: set_overload(true, r.value); break;
          case kPulseOverloadOff: set_overload(false, 0); break;
          case kPulseShutdown: g_term = 1; break;
          default: break;
        }
      } else if (r.kind == ipc::RecvResult::Message) {
        ch->reply_error(r.handle, ENOSYS);
      }
      reap(rt::mono_ns());
    }
    rt::log(kWho, "shutting down");
    for (Child* c : {&load, &core, &shield, &gateway}) kill_child(*c, SIGTERM);
    return 0;
  }
};

std::string dir_of(const char* argv0) {
  std::string s = argv0;
  size_t k = s.rfind('/');
  return k == std::string::npos ? std::string() : s.substr(0, k);
}

}  // namespace

int main(int argc, char** argv) {
  Launcher l;
  l.bindir = dir_of(argv[0]);
  int prio = rt::kPrioLauncher;
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--port") == 0 && i + 1 < argc) l.port = std::atoi(argv[++i]);
    else if (std::strcmp(argv[i], "--bindir") == 0 && i + 1 < argc) l.bindir = argv[++i];
    else if (std::strcmp(argv[i], "--core-backoff-ms") == 0 && i + 1 < argc)
      l.core_backoff_ns = std::atoll(argv[++i]) * kMs;
    else if (std::strcmp(argv[i], "-p") == 0 && i + 1 < argc) prio = std::atoi(argv[++i]);
  }
  std::signal(SIGTERM, on_term);
  std::signal(SIGINT, on_term);
  std::signal(SIGPIPE, SIG_IGN);
  rt::set_self_priority(prio, kWho);
  return l.run();
}
