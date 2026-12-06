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
#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include "eclipse/ipc.hpp"
#include "eclipse/protocol.hpp"
#include "eclipse/rt.hpp"

#ifdef __QNXNTO__
#include <devctl.h>
#include <sys/procfs.h>
#include <sys/states.h>
#endif

extern char** environ;

using namespace eclipse;

namespace {

constexpr const char* kWho = "launcher";
constexpr int64_t kMs = 1'000'000;
volatile std::sig_atomic_t g_term = 0;
void on_term(int) { g_term = 1; }

// CPU time used by a process and whether any of its threads is ready to run but not
// running (i.e. waiting for the CPU).
struct ProcSample {
  bool ok = false;
  int64_t cpu_ns = 0;
  bool runnable = false;
};

ProcSample sample_process(pid_t pid) {
  ProcSample s;
#ifdef __QNXNTO__
  // QNX 8.0 with secure procfs takes process devctls on /proc/<pid>/ctl; older layouts on /as.
  char path[64];
  std::snprintf(path, sizeof path, "/proc/%d/ctl", static_cast<int>(pid));
  int fd = open(path, O_RDONLY);
  if (fd < 0) {
    std::snprintf(path, sizeof path, "/proc/%d/as", static_cast<int>(pid));
    fd = open(path, O_RDONLY);
  }
  if (fd < 0) return s;
  procfs_info info{};
  if (devctl(fd, DCMD_PROC_INFO, &info, sizeof info, nullptr) == EOK) {
    s.ok = true;
    s.cpu_ns = static_cast<int64_t>(info.utime + info.stime);
    procfs_status st{};
    for (st.tid = 1; devctl(fd, DCMD_PROC_TIDSTATUS, &st, sizeof st, nullptr) == EOK; ++st.tid)
      if (st.state == STATE_READY) s.runnable = true;
  }
  close(fd);
#else
  char path[64];
  std::snprintf(path, sizeof path, "/proc/%d/task", static_cast<int>(pid));
  DIR* d = opendir(path);
  if (!d) return s;
  s.ok = true;
  while (dirent* e = readdir(d)) {
    if (e->d_name[0] == '.') continue;
    char f[400];
    std::snprintf(f, sizeof f, "%s/%s/schedstat", path, e->d_name);
    if (FILE* fp = std::fopen(f, "r")) {
      long long run = 0;
      if (std::fscanf(fp, "%lld", &run) == 1) s.cpu_ns += run;
      std::fclose(fp);
    }
    std::snprintf(f, sizeof f, "%s/%s/stat", path, e->d_name);
    if (FILE* fp = std::fopen(f, "r")) {
      char buf[512];
      size_t n = std::fread(buf, 1, sizeof buf - 1, fp);
      buf[n] = 0;
      std::fclose(fp);
      const char* rp = std::strrchr(buf, ')');  // state follows the "(comm)" field
      if (rp && rp[1] == ' ' && rp[2] == 'R') s.runnable = true;
    }
  }
  closedir(d);
#endif
  return s;
}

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

  void event(EventCode code, const char* fmt, ...) __attribute__((format(printf, 3, 4))) {
    if (!gw) gw = ipc::Connection::open(ipc::service_name(kNameGateway), 200 * kMs);
    if (!gw) return;
    EventIpc e{};
    e.hdr.type = static_cast<uint16_t>(IpcType::Event);
    e.hdr.sender_pid = static_cast<uint32_t>(getpid());
    e.ev.code = static_cast<uint16_t>(code);
    e.ev.source = 3;
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(e.ev.text, sizeof e.ev.text, fmt, ap);
    va_end(ap);
    IpcAck ack{};
    if (gw->send(&e, sizeof e, &ack, sizeof ack, 100 * kMs) != 0) gw.reset();
  }

  void restart_core(const char* why) {
    if (core.zombie > 0) {
      rt::log(kWho, "restart of eclipse_core requested (%s), previous instance still exiting", why);
      return;
    }
    if (core.pid > 0 && rt::mono_ns() - core.started_at >= 3000 * kMs) {
      // Diagnose before acting: a restart cures a hang, but not starvation.
      ProcSample a = sample_process(core.pid);
      rt::sleep_ns(100 * kMs);
      ProcSample b = sample_process(core.pid);
      if (a.ok && b.ok) {
        const double share = (b.cpu_ns - a.cpu_ns) / 1e8;  // fraction of one CPU over 100 ms
        if (share < 0.05 && b.runnable) {
          rt::log(kWho, "eclipse_core is STARVED (ready to run, %.0f %% CPU): restart would not help, withheld",
                  share * 100);
          event(EventCode::Info, "planner starved of CPU (ready, %.0f%% CPU) - restart withheld", share * 100);
          return;
        }
        rt::log(kWho, "eclipse_core diagnosis: %s (%.0f %% CPU)",
                share > 0.5 ? "HUNG in a busy loop" : "blocked / unresponsive", share * 100);
      }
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
