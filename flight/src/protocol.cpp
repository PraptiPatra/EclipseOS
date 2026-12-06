#include "eclipse/protocol.hpp"

#include <cstring>

namespace eclipse {

const char* action_name(Action a) {
  switch (a) {
    case Action::Idle: return "IDLE";
    case Action::Science: return "SCIENCE";
    case Action::Process: return "PROCESS";
    case Action::Downlink: return "DOWNLINK";
    case Action::Safe: return "SAFE";
  }
  return "?";
}

const char* controller_name(Controller c) {
  switch (c) {
    case Controller::Static: return "C0-static";
    case Controller::Reactive: return "C1-reactive";
    case Controller::Predictive: return "C2-predictive";
  }
  return "?";
}

const char* mode_name(Mode m) {
  switch (m) {
    case Mode::Nominal: return "NOMINAL";
    case Mode::Degraded: return "DEGRADED";
    case Mode::Safe: return "SAFE";
    case Mode::Recovery: return "RECOVERY";
  }
  return "?";
}

ConfigMsg default_config() {
  ConfigMsg c;
  std::memset(&c, 0, sizeof c);
  c.controller = static_cast<uint8_t>(Controller::Predictive);
  c.shield_enabled = 1;
  c.beam_width = 16;
  c.horizon_steps = 60;
  c.solar_margin = 0.15;
  c.temp_margin_c = 3.0;
  c.reserve_pct = 25.0;
  c.emergency_pct = 15.0;
  c.plan_budget_ms = 80.0;
  c.shield_deadline_ms = 150.0;
  c.heartbeat_period_ms = 200.0;
  c.heartbeat_timeout_ms = 1000.0;
  c.lambda_energy = 0.5;
  c.lambda_risk = 40.0;
  c.lambda_switch = 0.5;
  return c;
}

}  // namespace eclipse
