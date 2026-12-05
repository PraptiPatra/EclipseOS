#include "eclipse/calibrator.hpp"

#include <algorithm>
#include <cmath>

namespace eclipse {

constexpr std::array<int, 4> MarginCalibrator::kLeads;

void MarginCalibrator::update(const MeasMsg& m, double believed_temp_c, Action executed, int32_t executed_task,
                              const Context& ctx, const HealthBelief& health) {
  if (!hist_.empty()) {
    hist_.back().next_action = executed;
    hist_.back().next_task = executed_task;
  }
  Rec r{m.t, m.soc_pct, believed_temp_c, m.raw_mb, m.processed_mb, m.heater_on != 0, m.valid != 0};
  hist_.push_back(r);
  while (static_cast<int>(hist_.size()) > kLeads.back() + 1) hist_.pop_front();
  if (!m.valid || m.brownout) return;

  const PowerThermalModel model(&ctx, health);
  const ContextMsg& c = ctx.msg();
  const double cap = model.capacity_wh();
  const int last = static_cast<int>(hist_.size()) - 1;
  for (size_t li = 0; li < kLeads.size(); ++li) {
    const int L = kLeads[li];
    const int j = last - L;
    if (j < 0) break;
    const Rec& o = hist_[j];
    if (!o.valid || std::fabs((m.t - o.t) - L * c.control_period_s) > 1.0) continue;  // gap (e.g. restart)
    ModelState s;
    s.t = o.t;
    s.energy_wh = std::clamp(o.soc, 0.0, 100.0) / 100.0 * cap;
    s.temp_c = o.temp_c;
    s.raw_mb = o.raw_mb;
    s.processed_mb = o.processed_mb;
    s.heater_on = o.heater_on;
    for (int k = j; k < last; ++k) {
      const Rec& h = hist_[k];
      double rate = 0;
      if (h.next_action == Action::Science) {
        const TaskSpec* ts = ctx.task(h.next_task);
        if (ts && ts->duration_s > 0) rate = ts->data_mb / ts->duration_s;
      }
      model.step(s, h.next_action, c.control_period_s, 0.0, rate, ctx.in_contact(s.t));
    }
    const double predicted = s.energy_wh / cap * 100.0;
    // A full battery hides errors (surplus is shunted): skip samples that end full.
    if (predicted > 99.0 && m.soc_pct > 98.0) continue;
    stats_[li].add(m.soc_pct - predicted);
  }
}

double MarginCalibrator::margin_at(int d) const {
  if (d <= 0) return 0;
  double prev_l = 0, prev_m = 0;
  for (size_t i = 0; i < kLeads.size(); ++i) {
    const double l = kLeads[i], mg = stats_[i].margin(kZ);
    if (d <= l) return prev_m + (mg - prev_m) * (d - prev_l) / (l - prev_l);
    prev_l = l;
    prev_m = mg;
  }
  return prev_m;
}

std::array<float, 4> MarginCalibrator::lead_margins() const {
  std::array<float, 4> o{};
  for (size_t i = 0; i < o.size(); ++i) o[i] = static_cast<float>(stats_[i].margin(kZ));
  return o;
}

std::array<float, 4> MarginCalibrator::lead_means() const {
  std::array<float, 4> o{};
  for (size_t i = 0; i < o.size(); ++i) o[i] = static_cast<float>(stats_[i].mean);
  return o;
}

}  // namespace eclipse
