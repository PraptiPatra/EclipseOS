// Interprocess communication with QNX semantics.
//
// On QNX this is a thin layer over native message passing:
//   Channel::attach  -> name_attach()           (server registers /dev/name/local/<name>)
//   Channel::receive -> TimerTimeout() + MsgReceive()   (bounded wait!)
//   Channel::reply   -> MsgReply() / MsgError()
//   Connection::open -> name_open()
//   Connection::send -> TimerTimeout() + MsgSend()      (synchronous send/receive/reply)
//   Connection::pulse-> MsgSendPulse()                   (non-blocking notification)
//
// On Linux (development and CI) the same semantics are emulated with Unix-domain
// SOCK_SEQPACKET sockets so that the identical application code can be tested. The
// emulation has no priority inheritance and no real-time guarantees: timing results
// are only meaningful on QNX.
#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>

namespace eclipse::ipc {

using ReplyHandle = int64_t;  // rcvid_t on QNX

struct RecvResult {
  enum Kind { Message, Pulse, Timeout, Unblock, Error } kind = Error;
  ReplyHandle handle = 0;  // Message: reply to this. Unblock: the client that gave up.
  size_t len = 0;          // Message: bytes received
  int8_t code = 0;         // Pulse code
  int32_t value = 0;       // Pulse value
  int err = 0;             // Error: errno
};

class Channel {
 public:
  virtual ~Channel() = default;
  // Register a named server endpoint. Returns nullptr on failure (errno set).
  static std::unique_ptr<Channel> attach(const std::string& name);
  // Wait for a message or pulse. timeout_ns < 0 waits forever.
  virtual RecvResult receive(void* buf, size_t cap, int64_t timeout_ns) = 0;
  virtual int reply(ReplyHandle h, const void* data, size_t len) = 0;
  virtual int reply_error(ReplyHandle h, int err) = 0;
};

class Connection {
 public:
  virtual ~Connection() = default;
  // Connect to a named server. Retries until timeout_ns (< 0: try once).
  static std::unique_ptr<Connection> open(const std::string& name, int64_t timeout_ns);
  // Send and block until the server replies. Returns 0 on success, or -1 (errno set;
  // ETIMEDOUT when timeout_ns >= 0 expired). Safe to call from one thread at a time.
  virtual long send(const void* msg, size_t len, void* reply, size_t cap, int64_t timeout_ns) = 0;
  // Fire-and-forget notification. Never blocks the sender for long.
  virtual int pulse(int8_t code, int32_t value) = 0;
};

// True when built with real QNX message passing.
bool native_qnx();

// Service name for this EclipseOS instance: "<base>" or "<base>_<ECLIPSE_INSTANCE>".
// Lets several complete flight stacks run side by side (parallel experiments).
std::string service_name(const char* base);

}  // namespace eclipse::ipc
