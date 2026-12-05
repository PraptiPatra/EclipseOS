// Fault Detection, Isolation and Recovery (FDIR) — the detection/isolation half.
//
// Faults in Eclipse Twin are silent, so the flight software must infer them from
// residuals:  r = measured − predicted.  A flag is raised only when the residual is
// large for several consecutive samples (persistence), so a single noisy reading
// never triggers a response.
//
//   Solar low      measured array power vs. nominal output while the sun sensor is lit
//   Battery fade   change in SOC vs. energy that actually flowed in or out
//   Temp sensor    measured temperature vs. the model's own temperature track
//   Radio          downlink commanded during a predicted pass, but no ground lock
//   Camera         imaging commanded on a valid target, but task progress did not move
//   Heater stuck   heater on although the spacecraft is well above the thermostat setpoint
//   Sensor dropout measurements marked invalid (stale)
//
// Eclipse Core and Eclipse Shield each run their own instance: Shield never trusts the
// planner's conclusions.
#pragma once

#include <string>
#include <vector>

#include "eclipse/model.hpp"
#include "eclipse/protocol.hpp"

namespace eclipse {

class HealthEstimator {
 public:
  void reset();
  // Feed the newest measurement and the action that was executing since the last one.
  // Returns human-readable descriptions of flags that were raised or cleared.
  std::vector<std::string> update(const MeasMsg& m, const Context& ctx, Action executed, int32_t executed_task);

  const HealthBelief& belief() const { return belief_; }
  // Temperature the flight software should believe (bias-corrected when the sensor is suspect).
  double believed_temp_c() const { return believed_temp_c_; }
  bool temp_sensor_suspect() const { return belief_.flags & kHfTempSensor; }
  int invalid_streak() const { return invalid_streak_; }
  double temp_estimate_c() const { return t_est_; }

 private:
  void set_flag(uint32_t f, bool on, const char* what, std::vector<std::string>& out);

  HealthBelief belief_{};
  bool have_prev_ = false;
  MeasMsg prev_{};
  int invalid_streak_ = 0;
  // solar
  double solar_ratio_ema_ = 1.0;
  int solar_low_count_ = 0, solar_ok_count_ = 0;
  // battery
  double flow_wh_ = 0, soc_start_ = -1;
  double battery_ema_ = 1.0;
  double fade_sum_ = 0;  // capacity evidence since the fade was detected
  int fade_n_ = 0;
  int radio_probe_ = 0, camera_probe_ = 0;  // steps waited since the last re-test
  bool pass_tested_ = false;                // radio re-tested during the current pass
  static constexpr int kProbeInterval = 10;  // smoothed capacity ratio (used once the fade flag is set)
  // temperature
  bool t_init_ = false;
  double t_est_ = 20, bias_ema_ = 0, believed_temp_c_ = 20;
  int temp_bad_count_ = 0, temp_ok_count_ = 0;
  // radio / camera / heater
  int radio_bad_ = 0, camera_bad_ = 0, heater_bad_ = 0;
};

}  // namespace eclipse
