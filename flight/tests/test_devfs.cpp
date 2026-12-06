// /dev/eclipse contents and fault-command parsing (portable part of the resource manager).
#include <cstdio>
#include <cstring>
#include <string>

#include "eclipse/devfs.hpp"

using namespace eclipse;
using namespace eclipse::devfs;

static int failures = 0;
#define CHECK(cond)                                                 \
  do {                                                              \
    if (!(cond)) {                                                  \
      std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++failures;                                                   \
    }                                                               \
  } while (0)

static bool has(const std::string& s, const char* what) { return s.find(what) != std::string::npos; }

int main() {
  View v;
  v.mission_id = 3;
  CHECK(has(render_status(v), "waiting for the first measurement"));

  v.have_meas = true;
  v.meas.step = 42;
  v.meas.t = 42 * 60;
  v.meas.soc_pct = 63.5;
  v.meas.solar_w = 0;
  v.meas.sun_sensor = 0;
  v.have_cmd = true;
  v.cmd.mode = static_cast<uint8_t>(Mode::Degraded);
  v.cmd.action = static_cast<uint8_t>(Action::Idle);
  v.cmd.source = static_cast<uint8_t>(CommandSource::ShieldFallback);
  v.cmd.planner_alive = 0;
  v.cmd.shield_latency_ms = 131.6;
  v.cmd.health_flags = kHfSolarLow | kHfRadio;
  v.status.core_restarts = 2;
  v.shield.count = 100;
  v.shield.max_ms = 141.9;
  EventMsg e{};
  e.step = 41;
  e.source = 1;
  std::strcpy(e.text, "planner heartbeat lost (1036 ms) - fallback control");
  v.events.push_back(e);

  std::printf("status\n");
  const std::string st = render_status(v);
  std::fputs(st.c_str(), stdout);
  CHECK(has(st, "step 42") && has(st, "63.5 %") && has(st, "ECLIPSE"));
  CHECK(has(st, "DEGRADED") && has(st, "Shield fallback") && has(st, "131.6 ms"));
  CHECK(has(st, "planner   DOWN") && has(st, "2 restarts") && has(st, "solar-low,radio"));

  std::printf("telemetry\n");
  const std::string tm = render_telemetry(v);
  CHECK(has(tm, "step=42\n") && has(tm, "soc_pct=63.500\n") && has(tm, "planner_alive=0\n"));
  CHECK(has(tm, "core_restarts=2\n") && has(tm, "shield_worst_ms=141.900\n"));

  std::printf("events\n");
  CHECK(has(render_events(v), "step   41  shield   planner heartbeat lost"));

  std::printf("fault commands\n");
  FaultRequest f;
  std::string err;
  CHECK(parse_fault("crash\n", &f, &err) && f.kind == FlightFault::PlannerCrash);
  CHECK(parse_fault("  HANG ", &f, &err) && f.kind == FlightFault::PlannerHang);
  CHECK(parse_fault("overload", &f, &err) && f.kind == FlightFault::CpuOverload && f.magnitude == 4);
  CHECK(parse_fault("overload 2\n", &f, &err) && f.magnitude == 2);
  CHECK(parse_fault("clear", &f, &err) && f.kind == FlightFault::ClearOverload);
  CHECK(!parse_fault("overload 99", &f, &err) && has(err, "1 to 16"));
  CHECK(!parse_fault("reboot", &f, &err) && has(err, "crash, hang"));
  CHECK(!parse_fault("crash now", &f, &err));
  CHECK(!parse_fault("", &f, &err));

  if (failures) {
    std::printf("test_devfs: %d check(s) FAILED\n", failures);
    return 1;
  }
  std::printf("test_devfs: all checks passed\n");
  return 0;
}
