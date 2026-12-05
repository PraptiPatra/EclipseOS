// Adaptive energy margin from hindcast residuals.
//
// The fixed approach plans as if the Sun gave 15 % less power than forecast, always. That
// is too pessimistic when the model is right and not pessimistic enough when it is wrong
// in another way (e.g. a battery that holds less than believed).
//
// The calibrator measures how wrong the onboard model actually is, at several look-ahead
// times ("leads"). Every control step, for each lead L in {5, 15, 30, 60} minutes, it
// replays the model from the measured state L minutes ago through the actions that were
// really executed since then (a *hindcast*), using the model as it is *now* (current
// health beliefs), and compares the result with the SOC measured now:
//
//     e_L = SOC_measured(now) - SOC_model(now | state L min ago, executed actions)
//
// Because the real actions are replayed, e_L is pure model error, not the effect of
// re-planning. A running mean and spread of e_L give a one-sided bound
//
//     margin(L) = max(0, -(mean_L - z * std_L))      (z = 1.65: ~95 % one-sided)
//
// and the planner keeps its predicted SOC at depth d above  reserve + margin(d)
// (margin interpolated between leads). When a fault makes the model optimistic, the
// margin grows within minutes; when FDIR corrects the model, it shrinks again.
#pragma once

#include <array>
#include <cmath>
#include <deque>

#include "eclipse/model.hpp"
#include "eclipse/protocol.hpp"

namespace eclipse {

class MarginCalibrator {
 public:
  static constexpr std::array<int, 4> kLeads{5, 15, 30, 60};
  static constexpr double kZ = 1.65;

  void reset() { *this = MarginCalibrator(); }

  // Feed one control step: the measurement, the action executed during the interval that
  // just ended, and the current onboard model.
  void update(const MeasMsg& m, double believed_temp_c, Action executed, int32_t executed_task,
              const Context& ctx, const HealthBelief& health);

  // Extra SOC margin (%) to keep at planning depth d (steps ahead).
  double margin_at(int d) const;
  // Margins at each lead (for telemetry).
  std::array<float, 4> lead_margins() const;
  std::array<float, 4> lead_means() const;
  int samples(int lead_index) const { return stats_[lead_index].n; }

 private:
  struct Rec {
    double t, soc, temp_c, raw_mb, processed_mb;
    bool heater_on, valid;
    Action next_action = Action::Idle;  // action executed from this record to the next
    int32_t next_task = 0;
  };
  struct Stat {
    double mean = 0, var = 0.25;  // prior: no bias, 0.5 % spread
    int n = 0;
    void add(double x) {
      const double a = n < 20 ? 1.0 / (n + 1) : 0.05;  // fast start, then ~20-sample memory
      const double d = x - mean;
      mean += a * d;
      var = (1 - a) * (var + a * d * d);
      ++n;
    }
    double margin(double z) const {
      if (n < 3) return 0;
      double sd = var > 0 ? std::sqrt(var) : 0;
      double m = -(mean - z * sd);
      return m > 0 ? m : 0;
    }
  };
  std::deque<Rec> hist_;
  std::array<Stat, 4> stats_{};
};

}  // namespace eclipse
