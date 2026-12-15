summary: Turn your QNX program into a file: build a /dev resource manager on QNX 8.0
id: qnx-resmgr-flight-computer
categories: QNX, RTOS, Embedded
environments: Web
status: Published
authors: EclipseOS team
feedback link: https://github.com/PraptiPatra/EclipseOS/issues

# Turn your QNX program into a file

## Overview
Duration: 2

On QNX, `cat /dev/ser1` doesn't call into a kernel driver: it sends a **message** to an
ordinary process that has claimed the name `/dev/ser1`. That process is a **resource
manager**. Any program can become one. A thermometer, a robot arm or a whole flight
computer can then be inspected with `cat` and controlled with `echo`, from any shell, any
language, or over the network with Qnet.

In this codelab you build one in under 100 lines. Then you see how
[EclipseOS](https://github.com/PraptiPatra/EclipseOS), a satellite flight computer running on
QNX 8.0, uses the same pattern to expose its live state at `/dev/eclipse`.

### What you'll build

- `/dev/counter`: `cat` prints a number, and `echo 5 > /dev/counter` adds 5 to it.
- A clear picture of what happens inside QNX when you do this.

### What you'll learn

- How `open()`, `read()` and `write()` turn into QNX messages
- The four-call skeleton of a resource manager: `dispatch_create`, `iofunc_func_init`,
  `resmgr_attach`, `dispatch_block`/`dispatch_handler`
- How to answer a read (`MsgReply`) and fetch written bytes (`MsgRead`)
- Three QNX gotchas we hit while building a real-time system, and how to avoid them

### What you need

- QNX SDP 8.0 (the free *QNX Everywhere* licence is enough)
- A QNX 8.0 target. A QEMU virtual machine made with `mkqnximage` works: the
  [EclipseOS setup guide](https://github.com/PraptiPatra/EclipseOS/blob/main/qnx/README.md)
  sets one up on a Windows laptop with WSL2.
- Basic C or C++

## How a file becomes a message
Duration: 3

When you type `cat /dev/counter` on QNX, this happens:

```
 cat                          procnto (process manager)          counter_resmgr
  │ open("/dev/counter")  ──▶  "who owns /dev/counter?"
  │ ◀── "process 12345, channel 1"
  │ connect to it, send _IO_CONNECT  ─────────────────────────▶  allowed? → OK
  │ read(fd, buf, 4096)  = MsgSend(_IO_READ)  ────────────────▶  on_read(): "count = 42\n"
  │ ◀──────────────────────────────────────────── MsgReply(11 bytes)
  │ read(fd, ...)        = MsgSend(_IO_READ)  ────────────────▶  on_read(): offset at end
  │ ◀──────────────────────────────────────────── MsgReply(0 bytes) → end of file
```

The C library turns every file call into a message. The kernel only passes messages and
names. That is the **microkernel** idea: drivers, file systems, the network stack and your
program are all ordinary processes, so a bug in one can't crash the others.

Two consequences matter for real-time systems:

1. **`cat` is blocked until you reply.** `MsgSend` waits (state `REPLY` in `pidin`). The
   server decides when the client continues.
2. **The server inherits the client's priority.** When a priority-40 client sends, the
   server's receiving thread runs at 40 while it handles the request. A low-priority shell
   reading your file therefore can't delay high-priority work elsewhere.

## Write the smallest resource manager
Duration: 10

The full file is
[`codelab/counter_resmgr.cpp`](https://github.com/PraptiPatra/EclipseOS/blob/main/codelab/counter_resmgr.cpp).
Here it is piece by piece.

### 1. Headers, state and handler tables

```cpp
#include <sys/iofunc.h>   // first: it sets the OCB type the handler tables use
#include <sys/dispatch.h>
#include <sys/neutrino.h>
```

Include `<sys/iofunc.h>` **before** `<sys/dispatch.h>`. The handler tables take their OCB type
from `RESMGR_OCB_T`, which `<sys/iofunc.h>` sets to `iofunc_ocb_t`. If `<sys/dispatch.h>`
comes first, the type stays `void*`, and a C++ compiler rejects `g_io.write = on_write`
with a long "invalid conversion" error. EclipseOS hit exactly this.


```cpp
static long g_count = 0;
static iofunc_attr_t g_attr;             // the "inode" of /dev/counter: mode, owner, size...
static resmgr_connect_funcs_t g_connect;  // handlers for open, unlink, ...
static resmgr_io_funcs_t g_io;            // handlers for read, write, stat, ...
```

### 2. Answer a read

```cpp
static int on_read(resmgr_context_t* ctp, io_read_t* msg, iofunc_ocb_t* ocb) {
  int st = iofunc_read_verify(ctp, msg, ocb, nullptr);  // opened for reading?
  if (st != EOK) return st;
  if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;

  char text[64];
  const int len = snprintf(text, sizeof text, "count = %ld\n", g_count);
  const size_t off = std::min<size_t>(ocb->offset, len);
  const size_t n = std::min<size_t>(msg->i.nbytes, len - off);
  ocb->offset += n;
  MsgReply(ctp->rcvid, n, text + off, n);
  return _RESMGR_NOREPLY;
}
```

- `ocb` (*open control block*) is per open file descriptor. `ocb->offset` is how far this
  reader has read. Without it, `cat` would read "count = 42" forever: it stops only when a
  read returns 0 bytes.
- `MsgReply` sends the bytes straight into `cat`'s buffer. Returning `_RESMGR_NOREPLY` tells
  the library that you already replied. Reply **before** `text` goes out of scope: a
  pointer to a local array must not outlive the function.

### 3. Accept a write

```cpp
static int on_write(resmgr_context_t* ctp, io_write_t* msg, iofunc_ocb_t* ocb) {
  int st = iofunc_write_verify(ctp, msg, ocb, nullptr);
  if (st != EOK) return st;
  if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;

  char buf[32];
  const size_t k = std::min<size_t>(msg->i.nbytes, sizeof buf - 1);
  if (MsgRead(ctp->rcvid, buf, k, sizeof msg->i) < 0) return errno;
  buf[k] = 0;
  char* end = nullptr;
  const long add = strtol(buf, &end, 10);
  if (end == buf) return EINVAL;
  g_count += add;
  _IO_SET_WRITE_NBYTES(ctp, msg->i.nbytes);
  return EOK;
}
```

The written bytes sit in the client's message, right after the `io_write` header.
`MsgRead(..., sizeof msg->i)` copies them from that offset. Returning an `errno` value such
as `EINVAL` makes the client's `write()` fail with that error, so the shell prints
"Invalid argument". **Validate everything a client writes**: a file is an interface
anyone on the system can use.

### 4. Claim the name and serve forever

```cpp
int main() {
  dispatch_t* dpp = dispatch_create();
  iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_connect, _RESMGR_IO_NFUNCS, &g_io);
  g_io.read = on_read;     // keep the library defaults for open, close, stat...
  g_io.write = on_write;   // ...and override just these two
  iofunc_attr_init(&g_attr, S_IFREG | 0666, nullptr, nullptr);

  resmgr_attr_t rattr{};
  rattr.nparts_max = 1;
  rattr.msg_max_size = 2048;
  resmgr_attach(dpp, &rattr, "/dev/counter", _FTYPE_ANY, 0, &g_connect, &g_io, &g_attr);

  dispatch_context_t* ctp = dispatch_context_alloc(dpp);
  for (;;) {
    ctp = dispatch_block(ctp);     // MsgReceive: sleep until a message arrives
    if (ctp) dispatch_handler(ctp); // decode it and call on_read / on_write / defaults
  }
}
```

`resmgr_attach` registers the path with the process manager. Registering a path needs root
(or the `PROCMGR_AID_PATHSPACE` ability).

## Build and run it
Duration: 5

On the host, with the SDP environment loaded:

```bash
source ~/qnx800/qnxsdp-env.sh
```

```bash
q++ -Vgcc_ntox86_64_cxx -o counter_resmgr codelab/counter_resmgr.cpp
```

```bash
scp counter_resmgr root@<target-ip>:/tmp/
```

On the target (your output may differ slightly in spacing and dates):

```
# /tmp/counter_resmgr &
serving /dev/counter
# cat /dev/counter
count = 0
# echo 5 > /dev/counter
# echo 37 > /dev/counter
# cat /dev/counter
count = 42
# echo hello > /dev/counter
(the shell reports a write error: Invalid argument)
# ls -l /dev/counter
-rw-rw-rw-  1 root      root              0 Dec 06 12:00 /dev/counter
```

In the EclipseOS repository, one command builds it, copies it to the QEMU target and runs
exactly these steps:

```bash
qnx/eclipse.sh build && qnx/eclipse.sh deploy && qnx/eclipse.sh codelab
```

### Look inside

```
# pidin -p counter_resmgr
     pid tid name               prio STATE       Blocked
  245789   1 /tmp/counter_resmgr  10r RECEIVE     1
```

`RECEIVE` means the server is waiting in `MsgReceive` for its next request. It uses no CPU
until someone opens the file.

## A real one: /dev/eclipse on a flight computer
Duration: 5

EclipseOS is a flight computer for a small Earth-observation satellite. A planner (Eclipse
Core) proposes what to do each minute: take an image, send data to the ground, or charge.
An independent safety supervisor (Eclipse Shield) checks every proposal and must decide
within 150 ms, even if the planner crashes, hangs or is starved of CPU. Each runs as its
own QNX process.

The gateway process, which links the flight computer to the ground, is also a resource
manager. It serves four files:

| File | Access | Contents |
|---|---|---|
| `/dev/eclipse/status` | read | human-readable dashboard |
| `/dev/eclipse/telemetry` | read | `key=value` lines for scripts |
| `/dev/eclipse/events` | read | the last 32 flight events (faults, restarts, mode changes) |
| `/dev/eclipse/fault` | write | inject a test fault: `crash`, `hang`, `overload [1-16]`, `clear` |

```
# cat /dev/eclipse/status
EclipseOS flight computer (QNX 8.0, native message passing)
mission #3

step 42   mission time 42 min
battery    63.5 %
solar       0.0 W  (ECLIPSE)
...
mode      DEGRADED
command   IDLE
decided   by Shield fallback (no proposal in time) in 131.6 ms
planner   DOWN (heartbeat 0 ms ago, 2 restarts)
deadline  100 decisions, worst 141.9 ms, 0 late
# echo hang > /dev/eclipse/fault
```

The last line freezes the planner on purpose. Within about a second Shield notices the
missing heartbeat, keeps commanding safely on time, and asks for a restart. All of that
is visible in the next `cat`. Try it live with `qnx/eclipse.sh devfs`.

The code is
[`flight/src/devfs_qnx.cpp`](https://github.com/PraptiPatra/EclipseOS/blob/main/flight/src/devfs_qnx.cpp).
It is the counter with three changes:

1. **One handler, four files.** Each file gets its own `iofunc_attr_t`, embedded as the
   first member of a struct that also says which file it is. The handler casts
   `ocb->attr` back to that struct.
2. **Text made fresh on every read.** The handler takes a snapshot of the flight state
   under a lock, renders it, and replies with the part after the reader's offset.
3. **Its own thread.** The gateway already has a main loop, so the dispatch loop runs in a
   separate thread. Because of priority inheritance, a request from a shell runs at the
   shell's priority (10), far below Shield (50) and the planner (35/20).

Safety rules: Shield exposes no files, and nothing written to `/dev/eclipse` can switch
Shield off or bypass its checks
([SAFETY_CONTRACT.md](https://github.com/PraptiPatra/EclipseOS/blob/main/docs/SAFETY_CONTRACT.md),
Part F).

## Three QNX gotchas from a real project
Duration: 4

These bit EclipseOS the first time it ran on real QNX 8.0. None of them happened on Linux.

### 1. Always answer an unblock pulse

If your server's channel has `_NTO_CHF_UNBLOCK` set (`name_attach` sets it), a client
blocked in `MsgSend` that gets a signal **stays blocked until you reply**. You get a
`_PULSE_CODE_UNBLOCK` pulse instead. If you ignore it, the client can't die, not even
from `SIGKILL`. Our crashed planner stayed alive for 10 seconds because a test server
ignored the pulse. Reply to the client with an error (we use `ETIMEDOUT`).
(The `iofunc`/`dispatch` library handles this for resource managers. It matters
when you write your own `MsgReceive` loop.)

### 2. Message types up to 0x1FF are taken

Messages to a channel that also serves file I/O start with a 16-bit type. Values from 0 to
`_IO_MAX` (0x1FF) are system I/O messages. Our test message began with the number 21 and was
refused with `ENOSYS`. Start private message types above `_IO_MAX`.

### 3. Release builds remove `assert()`

`-DNDEBUG` compiles `assert(x)` away, *including whatever `x` does*. A test that wrote
`assert(MsgSend(...) == 0)` sent nothing in a release build and then waited forever. Use a
check macro that is always compiled in.

## Wrap-up
Duration: 1

You built a QNX resource manager, saw how a file call becomes a message, and saw the same
pattern give a real-time flight computer a shell-level operator interface.

Where to go next:

- Add `devctl()` commands (`g_io.devctl`) for binary control messages.
- Serve a whole directory by attaching with `_RESMGR_FLAG_DIR`.
- Read the files of another QNX machine over Qnet: `cat /net/<node>/dev/eclipse/status`.
- QNX SDP 8.0 documentation: *Writing a Resource Manager*; library reference for
  `resmgr_attach()`, `iofunc_func_init()`, `dispatch_block()`, `MsgReply()`, `MsgRead()`.

Results from EclipseOS's deadline benchmark, with the planner starved of CPU: with the same
10 ms decision guard, Linux missed the 150 ms deadline 260 times in 2,870 decisions and QNX 8.0
4 times. With a 20 ms guard, sized from QNX's own kernel trace, QNX missed none
([TIMING.md](https://github.com/PraptiPatra/EclipseOS/blob/main/docs/TIMING.md)).
