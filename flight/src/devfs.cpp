#include "eclipse/devfs.hpp"

#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <sstream>

namespace eclipse::devfs {
namespace {

const char* source_text(uint8_t s) {
  switch (static_cast<CommandSource>(s)) {
    case CommandSource::CoreApproved: return "planner (approved by Shield)";
    case CommandSource::ShieldFallback: return "Shield fallback (no proposal in time)";
    case CommandSource::ShieldOverride: return "Shield override (proposal unsafe)";
    case CommandSource::ShieldSafeMode: return "Shield (SAFE mode)";
    case CommandSource::Unchecked: return "planner (UNCHECKED: Shield disabled)";
  }
  return "?";
}

std::string health_text(uint32_t f) {
  static const struct { uint32_t bit; const char* name; } kFlags[] = {
      {kHfSolarLow, "solar-low"},       {kHfBatteryFade, "battery-fade"}, {kHfTempSensor, "temp-sensor"},
      {kHfRadio, "radio"},              {kHfCamera, "camera"},            {kHfSensorDropout, "sensor-dropout"},
      {kHfHeaterStuck, "heater-stuck"}};
  std::string s;
  for (const auto& k : kFlags)
    if (f & k.bit) s += (s.empty() ? "" : ",") + std::string(k.name);
  return s.empty() ? "none" : s;
}

std::string lower_trim(const std::string& t) {
  size_t a = 0, b = t.size();
  while (a < b && std::isspace(static_cast<unsigned char>(t[a]))) ++a;
  while (b > a && std::isspace(static_cast<unsigned char>(t[b - 1]))) --b;
  std::string s = t.substr(a, b - a);
  for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return s;
}

}  // namespace

std::string render_status(const View& v) {
  char b[2048];
  std::string out = "EclipseOS flight computer";
  out += v.on_qnx ? " (QNX 8.0, native message passing)\n" : " (POSIX emulation)\n";
  std::snprintf(b, sizeof b, "mission #%u\n\n", v.mission_id);
  out += b;
  if (!v.have_meas) return out + "waiting for the first measurement from the spacecraft\n";
  const MeasMsg& m = v.meas;
  std::snprintf(b, sizeof b,
                "step %u   mission time %.0f min\n"
                "battery   %5.1f %%%s\n"
                "solar     %5.1f W  (%s)\n"
                "load      %5.1f W\n"
                "temp      %5.1f C\n"
                "storage   %5.0f MB used\n",
                m.step, m.t / 60.0, m.soc_pct, m.brownout ? "  BROWNOUT" : "", m.solar_w,
                m.sun_sensor > 0.5 ? "sunlit" : "ECLIPSE", m.load_w, m.temp_c, m.storage_used_mb);
  out += b;
  if (!v.have_cmd) return out + "\nno command issued yet\n";
  const CmdMsg& c = v.cmd;
  std::snprintf(b, sizeof b,
                "\nmode      %s\n"
                "command   %s%s\n"
                "decided   by %s in %.1f ms\n"
                "planner   %s (heartbeat %.0f ms ago, %u restarts)\n"
                "health    %s\n",
                mode_name(static_cast<Mode>(c.mode)), action_name(static_cast<Action>(c.action)),
                c.task_id ? (" task " + std::to_string(c.task_id)).c_str() : "", source_text(c.source),
                c.shield_latency_ms, c.planner_alive ? "alive" : "DOWN", c.heartbeat_age_ms, v.status.core_restarts,
                health_text(c.health_flags).c_str());
  out += b;
  if (v.shield.count) {
    std::snprintf(b, sizeof b, "deadline  %u decisions, worst %.1f ms, %u late\n", v.shield.count, v.shield.max_ms,
                  v.shield.misses);
    out += b;
  }
  if (v.status.overload_active) out += "\n!! CPU overload active (injected)\n";
  return out;
}

std::string render_telemetry(const View& v) {
  std::ostringstream o;
  o.setf(std::ios::fixed);
  o.precision(3);
  o << "on_qnx=" << (v.on_qnx ? 1 : 0) << "\nmission_id=" << v.mission_id << "\n";
  if (v.have_meas) {
    const MeasMsg& m = v.meas;
    o << "step=" << m.step << "\nt_s=" << m.t << "\nsoc_pct=" << m.soc_pct << "\nsolar_w=" << m.solar_w
      << "\nload_w=" << m.load_w << "\ntemp_c=" << m.temp_c << "\nstorage_used_mb=" << m.storage_used_mb
      << "\nsunlit=" << (m.sun_sensor > 0.5 ? 1 : 0) << "\nbrownout=" << int(m.brownout) << "\n";
  }
  if (v.have_cmd) {
    const CmdMsg& c = v.cmd;
    o << "mode=" << mode_name(static_cast<Mode>(c.mode)) << "\naction=" << action_name(static_cast<Action>(c.action))
      << "\ntask_id=" << c.task_id << "\nsource=" << int(c.source) << "\nplanner_alive=" << int(c.planner_alive)
      << "\nshield_latency_ms=" << c.shield_latency_ms << "\nheartbeat_age_ms=" << c.heartbeat_age_ms
      << "\nhealth_flags=" << c.health_flags << "\nreject_reasons=" << c.reject_reasons
      << "\nplan_depth=" << c.plan.depth << "\nplan_ms=" << c.plan.compute_ms << "\n";
  }
  o << "core_restarts=" << v.status.core_restarts << "\noverload_active=" << int(v.status.overload_active)
    << "\nshield_decisions=" << v.shield.count << "\nshield_worst_ms=" << v.shield.max_ms
    << "\nshield_late=" << v.shield.misses << "\n";
  return o.str();
}

std::string render_events(const View& v) {
  static const char* kSrc[] = {"core", "shield", "gateway", "launcher"};
  std::string out;
  char b[200];
  for (const EventMsg& e : v.events) {
    std::snprintf(b, sizeof b, "step %4u  %-8s %.*s\n", e.step, e.source < 4 ? kSrc[e.source] : "?",
                  static_cast<int>(sizeof e.text), e.text);
    out += b;
  }
  return out.empty() ? "no events yet\n" : out;
}

bool parse_fault(const std::string& text, FaultRequest* out, std::string* error) {
  std::istringstream in(lower_trim(text));
  std::string word;
  in >> word;
  if (word == "crash") out->kind = FlightFault::PlannerCrash;
  else if (word == "hang") out->kind = FlightFault::PlannerHang;
  else if (word == "clear") out->kind = FlightFault::ClearOverload;
  else if (word == "overload") {
    out->kind = FlightFault::CpuOverload;
    int n = 4;
    std::string arg;
    if (in >> arg) {
      char* end = nullptr;
      long k = std::strtol(arg.c_str(), &end, 10);
      if (*end || k < 1 || k > 16) {
        if (error) *error = "overload takes a thread count from 1 to 16";
        return false;
      }
      n = static_cast<int>(k);
    }
    out->magnitude = n;
  } else {
    if (error) *error = "write one of: crash, hang, overload [threads], clear";
    return false;
  }
  std::string extra;
  if (out->kind != FlightFault::CpuOverload && (in >> extra)) {
    if (error) *error = "unexpected text after '" + word + "'";
    return false;
  }
  return true;
}

}  // namespace eclipse::devfs
