// Onboard prediction model: what will happen to energy, temperature and storage if the
// spacecraft does a given action for one control step?
//
// This is the flight computer's *own* simplified model. It deliberately differs from
// Eclipse Twin (orbit-averaged albedo, single thermal node, estimated health factors),
// exactly as a real onboard model differs from reality. Shield uses it to check a single
// step; Eclipse Core uses it to look up to 60 steps ahead.
#pragma once

#include <cstdint>

#include "eclipse/protocol.hpp"

namespace eclipse {

// Read-only helpers over the uplinked ContextMsg.
class Context {
 public:
  Context() = default;
  explicit Context(const ContextMsg& m) : m_(m), valid_(true) {}
  bool valid() const { return valid_; }
  const ContextMsg& msg() const { return m_; }

  bool in_eclipse(double t) const;
  bool in_contact(double t) const;
  // End of the eclipse containing t, or of the next eclipse starting within `lookahead_s`.
  // Returns t when no eclipse is near.
  double next_sunlight_s(double t, double lookahead_s) const;
  double next_contact_start(double t) const;   // +inf when none
  const TaskSpec* task(int32_t id) const;
  int n_tasks() const { return m_.n_tasks; }
  const TaskSpec& task_at(int i) const { return m_.tasks[i]; }

 private:
  ContextMsg m_{};
  bool valid_ = false;
};

// What the onboard computer believes about its hardware (from FDIR).
struct HealthBelief {
  double solar_factor = 1.0;    // measured / nominal solar output
  double battery_factor = 1.0;  // estimated usable capacity / nominal
  double temp_bias_c = 0.0;     // suspected temperature-sensor bias (if detectable)
  uint32_t flags = 0;           // HealthFlag bits
  uint32_t probe = 0;           // flagged hardware that is due for a re-test now (HealthFlag bits)
  // Hardware is usable if it is believed healthy, or if a periodic re-test is due: without
  // re-tests a unit that recovered (e.g. a radio outage ending) would never be used again.
  bool usable(uint32_t flag) const { return !(flags & flag) || (probe & flag); }
};

struct ModelState {
  double t = 0;           // mission time (s)
  double energy_wh = 0;   // battery energy
  double temp_c = 20;     // lumped spacecraft temperature
  double raw_mb = 0;
  double processed_mb = 0;
  bool heater_on = false;
};

struct StepResult {
  double load_w = 0, solar_w = 0, net_w = 0;
  double data_gained_mb = 0;      // science data written
  double data_downlinked_mb = 0;  // data sent to ground
  bool brownout = false;
};

class PowerThermalModel {
 public:
  PowerThermalModel() = default;
  PowerThermalModel(const Context* ctx, const HealthBelief& h) : ctx_(ctx), h_(h) {}

  double capacity_wh() const;
  double load_w(Action a, bool heater_on) const;
  // Forecast solar power at time t. `margin` is the planner's uncertainty margin
  // (0.15 = assume 15 % less than predicted).
  double solar_w(double t, double margin) const;
  // Advance `s` by dt seconds doing `a`. `science_rate_mb_s` is the data rate of the
  // task being imaged (0 if not imaging). Updates s in place.
  StepResult step(ModelState& s, Action a, double dt, double margin, double science_rate_mb_s = 0,
                  bool contact = false) const;
  // Lumped thermal derivative (°C/s) for given conditions.
  double temp_rate(double temp_c, double t, Action a, bool heater_on, double solar_elec_w) const;

  const HealthBelief& health() const { return h_; }
  const Context* ctx() const { return ctx_; }

 private:
  const Context* ctx_ = nullptr;
  HealthBelief h_{};
};

}  // namespace eclipse
