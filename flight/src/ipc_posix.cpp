// POSIX fallback for development on Linux/macOS: emulates QNX send/receive/reply with
// Unix-domain SOCK_SEQPACKET sockets (message boundaries preserved, one socket per
// client connection). Not real-time; used for unit/integration tests and for running
// EclipseOS without a QNX target.
#ifndef __QNXNTO__

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <cstdlib>
#include <cstring>
#include <map>
#include <mutex>
#include <vector>

#include "eclipse/ipc.hpp"
#include "eclipse/rt.hpp"

namespace eclipse::ipc {

bool native_qnx() { return false; }

namespace {

// Every datagram starts with this tag.
struct Tag {
  uint8_t kind;  // 0 = message (expects reply), 1 = pulse, 2 = reply ok, 3 = reply error
  int8_t code;
  uint16_t pad;
  int32_t value;  // pulse value or error number
};

std::string socket_path(const std::string& name) {
  const char* dir = std::getenv("ECLIPSE_IPC_DIR");
  std::string d = dir ? dir : "/tmp/eclipseos";
  mkdir(d.c_str(), 0777);
  return d + "/" + name + ".sock";
}

class PosixChannel final : public Channel {
 public:
  PosixChannel(int lfd, std::string path) : lfd_(lfd), path_(std::move(path)) {}
  ~PosixChannel() override {
    for (int fd : clients_) close(fd);
    close(lfd_);
    unlink(path_.c_str());
  }

  RecvResult receive(void* buf, size_t cap, int64_t timeout_ns) override {
    const int64_t deadline = timeout_ns >= 0 ? rt::mono_ns() + timeout_ns : -1;
    std::vector<char> tmp(cap + sizeof(Tag));
    for (;;) {
      std::vector<pollfd> pfds;
      pfds.push_back({lfd_, POLLIN, 0});
      {
        std::lock_guard<std::mutex> g(mu_);
        for (int fd : clients_) pfds.push_back({fd, POLLIN, 0});
      }
      int to_ms = -1;
      if (deadline >= 0) {
        int64_t left = deadline - rt::mono_ns();
        to_ms = left <= 0 ? 0 : static_cast<int>((left + 999'999) / 1'000'000);
      }
      int n = poll(pfds.data(), pfds.size(), to_ms);
      RecvResult r;
      if (n < 0) {
        if (errno == EINTR) continue;
        r.err = errno;
        return r;
      }
      if (n == 0) {
        r.kind = RecvResult::Timeout;
        r.err = ETIMEDOUT;
        return r;
      }
      if (pfds[0].revents & POLLIN) {
        int c = accept(lfd_, nullptr, nullptr);
        if (c >= 0) {
          std::lock_guard<std::mutex> g(mu_);
          clients_.push_back(c);
        }
      }
      for (size_t i = 1; i < pfds.size(); ++i) {
        if (!(pfds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
        int fd = pfds[i].fd;
        ssize_t got = recv(fd, tmp.data(), tmp.size(), 0);
        if (got <= 0) {  // client disconnected (like _PULSE_CODE_DISCONNECT)
          drop(fd);
          continue;
        }
        if (static_cast<size_t>(got) < sizeof(Tag)) continue;
        Tag tag;
        std::memcpy(&tag, tmp.data(), sizeof(Tag));
        if (tag.kind == 1) {
          r.kind = RecvResult::Pulse;
          r.code = tag.code;
          r.value = tag.value;
          return r;
        }
        size_t len = static_cast<size_t>(got) - sizeof(Tag);
        if (len > cap) {
          reply_error(fd, EMSGSIZE);
          continue;
        }
        std::memcpy(buf, tmp.data() + sizeof(Tag), len);
        r.kind = RecvResult::Message;
        r.handle = fd;
        r.len = len;
        return r;
      }
    }
  }

  int reply(ReplyHandle h, const void* data, size_t len) override {
    std::vector<char> out(sizeof(Tag) + len);
    Tag t{2, 0, 0, 0};
    std::memcpy(out.data(), &t, sizeof t);
    if (len) std::memcpy(out.data() + sizeof t, data, len);
    return send(static_cast<int>(h), out.data(), out.size(), MSG_NOSIGNAL) < 0 ? -1 : 0;
  }

  int reply_error(ReplyHandle h, int err) override {
    Tag t{3, 0, 0, err};
    return send(static_cast<int>(h), &t, sizeof t, MSG_NOSIGNAL) < 0 ? -1 : 0;
  }

 private:
  void drop(int fd) {
    std::lock_guard<std::mutex> g(mu_);
    for (auto it = clients_.begin(); it != clients_.end(); ++it)
      if (*it == fd) {
        clients_.erase(it);
        break;
      }
    close(fd);
  }

  int lfd_;
  std::string path_;
  std::mutex mu_;
  std::vector<int> clients_;
};

class PosixConnection final : public Connection {
 public:
  explicit PosixConnection(int fd) : fd_(fd) {}
  ~PosixConnection() override { close(fd_); }

  long send(const void* msg, size_t len, void* reply, size_t cap, int64_t timeout_ns) override {
    std::lock_guard<std::mutex> g(mu_);
    std::vector<char> out(sizeof(Tag) + len);
    Tag t{0, 0, 0, 0};
    std::memcpy(out.data(), &t, sizeof t);
    std::memcpy(out.data() + sizeof t, msg, len);
    if (::send(fd_, out.data(), out.size(), MSG_NOSIGNAL) < 0) return -1;
    std::vector<char> in(sizeof(Tag) + cap);
    const int64_t deadline = timeout_ns >= 0 ? rt::mono_ns() + timeout_ns : -1;
    for (;;) {
      int to_ms = -1;
      if (deadline >= 0) {
        int64_t left = deadline - rt::mono_ns();
        if (left <= 0) {
          // The server may still reply later; mark the stream so that late reply is discarded.
          stale_replies_++;
          errno = ETIMEDOUT;
          return -1;
        }
        to_ms = static_cast<int>((left + 999'999) / 1'000'000);
      }
      pollfd p{fd_, POLLIN, 0};
      int n = poll(&p, 1, to_ms);
      if (n < 0 && errno == EINTR) continue;
      if (n == 0) continue;  // loop re-checks the deadline
      ssize_t got = recv(fd_, in.data(), in.size(), 0);
      if (got <= 0) {
        errno = got == 0 ? ECONNRESET : errno;
        return -1;
      }
      Tag rt;
      std::memcpy(&rt, in.data(), sizeof rt);
      if (stale_replies_ > 0) {  // a reply to an earlier, timed-out request
        stale_replies_--;
        continue;
      }
      if (rt.kind == 3) {
        errno = rt.value;
        return -1;
      }
      size_t n_reply = static_cast<size_t>(got) - sizeof(Tag);
      std::memcpy(reply, in.data() + sizeof(Tag), n_reply < cap ? n_reply : cap);
      return 0;
    }
  }

  int pulse(int8_t code, int32_t value) override {
    Tag t{1, code, 0, value};
    return ::send(fd_, &t, sizeof t, MSG_NOSIGNAL | MSG_DONTWAIT) < 0 ? -1 : 0;
  }

 private:
  int fd_;
  std::mutex mu_;
  int stale_replies_ = 0;
};

}  // namespace

std::unique_ptr<Channel> Channel::attach(const std::string& name) {
  std::string path = socket_path(name);
  int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0);
  if (fd < 0) return nullptr;
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  std::strncpy(addr.sun_path, path.c_str(), sizeof(addr.sun_path) - 1);
  unlink(path.c_str());
  if (bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof addr) < 0 || listen(fd, 16) < 0) {
    close(fd);
    return nullptr;
  }
  return std::make_unique<PosixChannel>(fd, path);
}

std::unique_ptr<Connection> Connection::open(const std::string& name, int64_t timeout_ns) {
  std::string path = socket_path(name);
  const int64_t deadline = rt::mono_ns() + (timeout_ns < 0 ? 0 : timeout_ns);
  for (;;) {
    int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0);
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    std::strncpy(addr.sun_path, path.c_str(), sizeof(addr.sun_path) - 1);
    if (fd >= 0 && connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof addr) == 0)
      return std::make_unique<PosixConnection>(fd);
    if (fd >= 0) close(fd);
    if (rt::mono_ns() >= deadline) return nullptr;
    rt::sleep_ns(20'000'000);
  }
}

}  // namespace eclipse::ipc

#endif  // !__QNXNTO__
