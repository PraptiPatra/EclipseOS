// The /dev/eclipse resource manager (QNX only).
//
// A QNX resource manager is an ordinary process that registers a path name with the
// process manager. open(), read() and write() on that path become messages to it, so
// `cat /dev/eclipse/status` is a MsgSend from cat to the gateway, answered with text.
// References (QNX SDP 8.0): resmgr_attach(), iofunc_func_init(), iofunc_attr_init(),
// iofunc_read_verify(), iofunc_write_verify(), dispatch_create(), dispatch_block(),
// dispatch_handler(), MsgRead(), MsgReply().
#include "eclipse/devfs.hpp"

#include <thread>

#include "eclipse/rt.hpp"

#ifdef __QNXNTO__
#include <errno.h>
// <sys/iofunc.h> must come before <sys/dispatch.h>: it sets RESMGR_OCB_T to iofunc_ocb_t,
// so handlers that take iofunc_ocb_t* match resmgr_io_funcs_t (otherwise it is void*).
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/stat.h>

#include <algorithm>
#include <cstring>
#endif

namespace eclipse::devfs {

#ifndef __QNXNTO__

bool serve(const std::string&, std::function<View()>, std::function<void(const FaultRequest&)>) { return false; }

#else

namespace {

enum Which { kStatus, kTelemetry, kEvents, kFault, kNumFiles };

// iofunc_attr_t first, so the attribute pointer the library hands back can be cast to ours.
struct FileAttr {
  iofunc_attr_t attr;
  Which which;
};

FileAttr g_files[kNumFiles];
std::function<View()> g_snapshot;
std::function<void(const FaultRequest&)> g_inject;
resmgr_connect_funcs_t g_connect;
resmgr_io_funcs_t g_io;

int io_read(resmgr_context_t* ctp, io_read_t* msg, iofunc_ocb_t* ocb) {
  int st = iofunc_read_verify(ctp, msg, ocb, nullptr);
  if (st != EOK) return st;
  if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;
  const auto* fa = reinterpret_cast<const FileAttr*>(ocb->attr);
  std::string text;
  if (fa->which == kFault) text = "write one of: crash, hang, overload [threads], clear\n";
  else {
    const View v = g_snapshot();
    text = fa->which == kStatus ? render_status(v) : fa->which == kTelemetry ? render_telemetry(v) : render_events(v);
  }
  // Each read regenerates the text; serve the part after the reader's offset.
  const size_t off = ocb->offset < 0 ? 0 : static_cast<size_t>(ocb->offset);
  const size_t n = off < text.size() ? std::min<size_t>(msg->i.nbytes, text.size() - off) : 0;
  ocb->offset += static_cast<off_t>(n);
  // Reply here, while `text` is alive (the default reply path would run after it is gone).
  MsgReply(ctp->rcvid, static_cast<long>(n), text.data() + off, n);
  return _RESMGR_NOREPLY;
}

int io_write(resmgr_context_t* ctp, io_write_t* msg, iofunc_ocb_t* ocb) {
  int st = iofunc_write_verify(ctp, msg, ocb, nullptr);
  if (st != EOK) return st;
  if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;
  const auto* fa = reinterpret_cast<const FileAttr*>(ocb->attr);
  if (fa->which != kFault) return EBADF;
  const size_t n = msg->i.nbytes;
  char buf[128];
  const size_t k = std::min(n, sizeof buf - 1);
  // The written bytes follow the io_write header in the client's message.
  if (MsgRead(ctp->rcvid, buf, k, sizeof msg->i) < 0) return errno;
  buf[k] = 0;
  FaultRequest req;
  std::string err;
  if (!parse_fault(buf, &req, &err)) {
    rt::log("devfs", "rejected write to fault: %s", err.c_str());
    return EINVAL;
  }
  g_inject(req);
  _IO_SET_WRITE_NBYTES(ctp, n);
  return EOK;
}

}  // namespace

bool serve(const std::string& root, std::function<View()> snapshot, std::function<void(const FaultRequest&)> inject) {
  g_snapshot = std::move(snapshot);
  g_inject = std::move(inject);
  dispatch_t* dpp = dispatch_create();
  if (!dpp) {
    rt::log("devfs", "dispatch_create failed: %s", std::strerror(errno));
    return false;
  }
  iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_connect, _RESMGR_IO_NFUNCS, &g_io);
  g_io.read = io_read;
  g_io.write = io_write;
  resmgr_attr_t rattr;
  std::memset(&rattr, 0, sizeof rattr);
  rattr.nparts_max = 1;
  rattr.msg_max_size = 2048;
  static const struct { const char* name; mode_t mode; } kSpec[kNumFiles] = {
      {"status", 0444}, {"telemetry", 0444}, {"events", 0444}, {"fault", 0222}};
  for (int i = 0; i < kNumFiles; ++i) {
    g_files[i].which = static_cast<Which>(i);
    iofunc_attr_init(&g_files[i].attr, S_IFREG | kSpec[i].mode, nullptr, nullptr);
    const std::string path = root + "/" + kSpec[i].name;
    if (resmgr_attach(dpp, &rattr, path.c_str(), _FTYPE_ANY, 0, &g_connect, &g_io, &g_files[i].attr) == -1) {
      rt::log("devfs", "cannot register %s: %s", path.c_str(), std::strerror(errno));
      return false;
    }
  }
  std::thread([dpp] {
    // Low base priority: requests are handled at the requester's priority anyway
    // (QNX message passing priority inheritance), and Shield never reads these files.
    rt::set_self_priority(10, "devfs");
    dispatch_context_t* ctp = dispatch_context_alloc(dpp);
    for (;;) {
      dispatch_context_t* got = dispatch_block(ctp);
      if (!got) continue;
      ctp = got;
      dispatch_handler(ctp);
    }
  }).detach();
  rt::log("devfs", "serving %s/{status,telemetry,events,fault}", root.c_str());
  return true;
}

#endif

}  // namespace eclipse::devfs
