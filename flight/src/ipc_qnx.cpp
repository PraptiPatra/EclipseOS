// QNX native message passing backend (built only for QNX, __QNXNTO__).
// References (QNX SDP 8.0 C Library Reference): name_attach(), name_open(),
// MsgReceive(), MsgReply(), MsgError(), MsgSend(), MsgSendPulse(), TimerTimeout(), _pulse.
#ifdef __QNXNTO__

#include <errno.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <time.h>
#include <unistd.h>

#include <cstring>
#include <vector>

#include "eclipse/ipc.hpp"
#include "eclipse/rt.hpp"

namespace eclipse::ipc {

bool native_qnx() { return true; }

namespace {

class QnxChannel final : public Channel {
 public:
  explicit QnxChannel(name_attach_t* a) : attach_(a) {}
  ~QnxChannel() override { name_detach(attach_, 0); }

  RecvResult receive(void* buf, size_t cap, int64_t timeout_ns) override {
    // The receive buffer must be able to hold a pulse (see name_attach()).
    union {
      struct _pulse pulse;
      uint16_t type;
      char raw[1];
    } * hdr;
    std::vector<char> scratch;
    void* target = buf;
    if (cap < sizeof(struct _pulse)) {
      scratch.resize(sizeof(struct _pulse));
      target = scratch.data();
      cap = scratch.size();
    }
    const int64_t deadline = timeout_ns >= 0 ? rt::mono_ns() + timeout_ns : -1;
    for (;;) {
      if (deadline >= 0) {
        int64_t left = deadline - rt::mono_ns();
        if (left < 0) left = 0;
        uint64_t ns = static_cast<uint64_t>(left);
        // NULL event => SIGEV_UNBLOCK: MsgReceive fails with ETIMEDOUT on expiry.
        TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, nullptr, &ns, nullptr);
      }
      struct _msg_info info;
      rcvid_t rcvid = MsgReceive(attach_->chid, target, cap, &info);
      RecvResult r;
      if (rcvid == -1) {
        r.kind = errno == ETIMEDOUT ? RecvResult::Timeout : RecvResult::Error;
        r.err = errno;
        return r;
      }
      hdr = reinterpret_cast<decltype(hdr)>(target);
      if (rcvid == 0) {  // pulse
        const struct _pulse& p = hdr->pulse;
        switch (p.code) {
          case _PULSE_CODE_DISCONNECT:
            ConnectDetach(p.scoid);  // a client went away: release its server connection
            continue;
          case _PULSE_CODE_UNBLOCK:
            r.kind = RecvResult::Unblock;  // a client blocked on us timed out
            // value carries the rcvid of the client that unblocked; read it pointer-wide so it is
            // correct on 64-bit targets whichever sigval member the headers name it.
            r.handle = static_cast<ReplyHandle>(reinterpret_cast<intptr_t>(p.value.sival_ptr));
            return r;
          case _PULSE_CODE_COIDDEATH:
          case _PULSE_CODE_THREADDEATH:
            continue;
          default:
            if (p.code < 0) continue;  // other kernel pulses
            r.kind = RecvResult::Pulse;
            r.code = p.code;
            r.value = p.value.sival_int;
            return r;
        }
      }
      // System messages: accept connects from name_open(), refuse other I/O messages.
      if (hdr->type == _IO_CONNECT) {
        MsgReply(rcvid, EOK, nullptr, 0);
        continue;
      }
      if (hdr->type <= _IO_MAX) {
        MsgError(rcvid, ENOSYS);
        continue;
      }
      if (target != buf) {  // caller buffer too small for any real message
        MsgError(rcvid, EMSGSIZE);
        continue;
      }
      r.kind = RecvResult::Message;
      r.handle = static_cast<ReplyHandle>(rcvid);
      r.len = info.msglen;
      return r;
    }
  }

  int reply(ReplyHandle h, const void* data, size_t len) override {
    return MsgReply(static_cast<rcvid_t>(h), EOK, data, len);
  }
  int reply_error(ReplyHandle h, int err) override { return MsgError(static_cast<rcvid_t>(h), err); }

 private:
  name_attach_t* attach_;
};

class QnxConnection final : public Connection {
 public:
  explicit QnxConnection(int coid) : coid_(coid) {}
  ~QnxConnection() override { name_close(coid_); }

  long send(const void* msg, size_t len, void* reply, size_t cap, int64_t timeout_ns) override {
    if (timeout_ns >= 0) {
      uint64_t ns = static_cast<uint64_t>(timeout_ns);
      TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, nullptr, &ns, nullptr);
    }
    long st = MsgSend(coid_, msg, len, reply, cap);
    return st == -1 ? -1 : 0;
  }

  int pulse(int8_t code, int32_t value) override {
    // priority -1: deliver at the sender's priority
    return MsgSendPulse(coid_, -1, code, value);
  }

 private:
  int coid_;
};

}  // namespace

std::unique_ptr<Channel> Channel::attach(const std::string& name) {
  name_attach_t* a = name_attach(nullptr, name.c_str(), 0);
  if (!a) return nullptr;
  return std::make_unique<QnxChannel>(a);
}

std::unique_ptr<Connection> Connection::open(const std::string& name, int64_t timeout_ns) {
  const int64_t deadline = rt::mono_ns() + (timeout_ns < 0 ? 0 : timeout_ns);
  for (;;) {
    int coid = name_open(name.c_str(), 0);
    if (coid != -1) return std::make_unique<QnxConnection>(coid);
    if (rt::mono_ns() >= deadline) return nullptr;
    rt::sleep_ns(20'000'000);
  }
}

}  // namespace eclipse::ipc

#endif  // __QNXNTO__
