// counter_resmgr: the smallest useful QNX resource manager (codelab, step 3).
//
// Registers /dev/counter. `cat /dev/counter` prints the counter; `echo 5 > /dev/counter`
// adds 5. Every open(), read() and write() on the path arrives here as a QNX message.
//
// Build:  q++ -Vgcc_ntox86_64_cxx -o counter_resmgr counter_resmgr.cpp
// Run on the target (as root):  ./counter_resmgr &
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
// <sys/iofunc.h> must come before <sys/dispatch.h>: it sets RESMGR_OCB_T to iofunc_ocb_t,
// so handlers that take iofunc_ocb_t* match resmgr_io_funcs_t (otherwise it is void*).
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/stat.h>

#include <algorithm>

static long g_count = 0;
static iofunc_attr_t g_attr;             // the "inode" of /dev/counter
static resmgr_connect_funcs_t g_connect;  // open, unlink, ... handlers
static resmgr_io_funcs_t g_io;            // read, write, ... handlers

// cat /dev/counter -> read() -> this function
static int on_read(resmgr_context_t* ctp, io_read_t* msg, iofunc_ocb_t* ocb) {
  int st = iofunc_read_verify(ctp, msg, ocb, nullptr);  // permissions, open mode
  if (st != EOK) return st;
  if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;

  char text[64];
  const int len = snprintf(text, sizeof text, "count = %ld\n", g_count);
  // ocb->offset is this reader's position: the second read() returns 0 bytes (end of file).
  const size_t off = std::min<size_t>(static_cast<size_t>(ocb->offset), static_cast<size_t>(len));
  const size_t n = std::min<size_t>(msg->i.nbytes, len - off);
  ocb->offset += n;
  MsgReply(ctp->rcvid, static_cast<long>(n), text + off, n);  // the data goes back to cat
  return _RESMGR_NOREPLY;                                     // we already replied
}

// echo 5 > /dev/counter -> write() -> this function
static int on_write(resmgr_context_t* ctp, io_write_t* msg, iofunc_ocb_t* ocb) {
  int st = iofunc_write_verify(ctp, msg, ocb, nullptr);
  if (st != EOK) return st;
  if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;

  char buf[32];
  const size_t k = std::min<size_t>(msg->i.nbytes, sizeof buf - 1);
  // The bytes written follow the io_write header in the client's message.
  if (MsgRead(ctp->rcvid, buf, k, sizeof msg->i) < 0) return errno;
  buf[k] = 0;
  char* end = nullptr;
  const long add = strtol(buf, &end, 10);
  if (end == buf) return EINVAL;  // `echo hello > /dev/counter` fails with "Invalid argument"
  g_count += add;
  _IO_SET_WRITE_NBYTES(ctp, msg->i.nbytes);  // tell write() everything was consumed
  return EOK;
}

int main() {
  dispatch_t* dpp = dispatch_create();
  if (!dpp) { perror("dispatch_create"); return 1; }

  // Start from the library's default handlers (open, close, stat, ...), then override two.
  iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_connect, _RESMGR_IO_NFUNCS, &g_io);
  g_io.read = on_read;
  g_io.write = on_write;
  iofunc_attr_init(&g_attr, S_IFREG | 0666, nullptr, nullptr);

  resmgr_attr_t rattr;
  memset(&rattr, 0, sizeof rattr);
  rattr.nparts_max = 1;
  rattr.msg_max_size = 2048;
  // Ask the process manager to send everything under /dev/counter to us.
  if (resmgr_attach(dpp, &rattr, "/dev/counter", _FTYPE_ANY, 0, &g_connect, &g_io, &g_attr) == -1) {
    perror("resmgr_attach (are you root?)");
    return 1;
  }

  printf("serving /dev/counter\n");
  dispatch_context_t* ctp = dispatch_context_alloc(dpp);
  for (;;) {                       // the whole server: wait for a message, handle it, repeat
    ctp = dispatch_block(ctp);     // MsgReceive underneath
    if (ctp) dispatch_handler(ctp);
  }
}
