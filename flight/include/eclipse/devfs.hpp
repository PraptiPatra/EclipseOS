// /dev/eclipse: the spacecraft's state as files, served by a QNX resource manager.
//
//   cat /dev/eclipse/status       one screen, for humans
//   cat /dev/eclipse/telemetry    key=value lines, for scripts
//   cat /dev/eclipse/events       the last decisions and faults
//   echo hang > /dev/eclipse/fault    inject a flight-software fault (crash | hang |
//                                     overload [threads] | clear)
//
// This header holds the portable part (what each file says, how a fault command is
// parsed), so it can be unit-tested on any platform. The resource manager itself
// (resmgr_attach, io_read / io_write handlers) lives in eclipse_gateway and is built
// only for QNX.
#pragma once

#include <cstdint>
#include <deque>
#include <functional>
#include <string>

#include "eclipse/protocol.hpp"

namespace eclipse::devfs {

// Everything the files show, copied out of the gateway under its lock.
struct View {
  bool have_cmd = false;
  bool have_meas = false;
  uint32_t mission_id = 0;
  CmdMsg cmd{};
  MeasMsg meas{};
  StatusIpc status{};
  bool on_qnx = false;
  int prio_gateway = 0;
  LatencySummary shield{}, plan{};
  std::deque<EventMsg> events;  // oldest first
};

constexpr size_t kMaxEvents = 32;

std::string render_status(const View& v);
std::string render_telemetry(const View& v);
std::string render_events(const View& v);

struct FaultRequest {
  FlightFault kind = FlightFault::PlannerCrash;
  double magnitude = 0;  // overload: number of busy threads
};

// Parse what was written to /dev/eclipse/fault. Returns false (and an explanation in
// *error) for anything else, so `echo nonsense > /dev/eclipse/fault` fails with EINVAL.
bool parse_fault(const std::string& text, FaultRequest* out, std::string* error);

// Start serving <root>/status, telemetry, events and fault from a background thread.
// `snapshot` is called on every read; `inject` on every valid write to fault. Returns
// false when not built for QNX or when the paths cannot be registered (needs root).
bool serve(const std::string& root, std::function<View()> snapshot, std::function<void(const FaultRequest&)> inject);

}  // namespace eclipse::devfs
