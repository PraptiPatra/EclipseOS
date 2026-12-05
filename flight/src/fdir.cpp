#include "eclipse/fdir.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>

namespace eclipse {

void HealthEstimator::reset() { *this = HealthEstimator(); }

void HealthEstimator::set_flag(uint32_t f, bool on, const char* what, std::vector<std::string>& out) {
  bool was = belief_.flags & f;
  if (on == was) return;
  if (on) belief_.flags |= f;
  else belief_.flags &= ~f;
  out.push_back(std::string(on ? "detected: " : "cleared: ") + what);
}

std::vector<std::string> HealthEstimator::update(const MeasMsg& m, const Context& ctx, Action executed,
                                                 int32_t executed_task) {
  std::vector<std::string> ev;
  const ContextMsg& c = ctx.msg();

  // ---- sensor dropout: stale data must not be used for detection
  if (!m.valid) {
    ++invalid_streak_;
    set_flag(kHfSensorDropout, invalid_streak_ >= 2, "sensor dropout (stale measurements)", ev);
    return ev;
  }
  invalid_streak_ = 0;
  set_flag(kHfSensorDropout, false, "sensor dropout (stale measurements)", ev);

  if (!have_prev_) {
    prev_ = m;
    have_prev_ = true;
    t_est_ = believed_temp_c_ = m.temp_c;
    t_init_ = true;
    soc_start_ = m.soc_pct;
    return ev;
  }
  const double dt = m.t - prev_.t;
  if (dt <= 0) return ev;

  // ---- solar array: residual between measured output and nominal output in sunlight
  if (m.sun_sensor > 0.9 && prev_.sun_sensor > 0.9) {
    double ratio = std::clamp(m.solar_w / c.solar_max_w, 0.0, 1.5);
    solar_ratio_ema_ = 0.6 * solar_ratio_ema_ + 0.4 * ratio;
    if (ratio < 0.85) { ++solar_low_count_; solar_ok_count_ = 0; }
    else if (ratio > 0.93) { ++solar_ok_count_; solar_low_count_ = 0; }
    if (solar_low_count_ >= 3) set_flag(kHfSolarLow, true, "solar array output low", ev);
    if (solar_ok_count_ >= 3) set_flag(kHfSolarLow, false, "solar array output low", ev);
    belief_.solar_factor = (belief_.flags & kHfSolarLow) ? std::clamp(solar_ratio_ema_, 0.05, 1.0) : 1.0;
  }

  // ---- battery capacity: energy that flowed vs. change in reported SOC
  // A measurement describes the interval that just ended (power readings are taken at its
  // end, under the command executed during it), so the load comes from `m`; solar output
  // can change inside the interval (eclipse entry / exit), so it is averaged.
  {
    double solar = 0.5 * (prev_.solar_w + m.solar_w);
    double net = solar - m.load_w;
    double flow = net >= 0 ? std::min(net, c.max_charge_w) * c.eta_charge : net / c.eta_discharge;
    bool saturated = std::max(prev_.soc_pct, m.soc_pct) > 97.0 && net > 0;  // full: surplus is shunted
    if (saturated || m.brownout || prev_.brownout) {
      flow_wh_ = 0;
      soc_start_ = m.soc_pct;
    } else {
      flow_wh_ += flow * dt / 3600.0;
      double dsoc = m.soc_pct - soc_start_;
      // An 8 % window keeps the SOC sensor noise (about 0.3 %) small against the signal.
      if (std::fabs(dsoc) > 8.0 && std::fabs(flow_wh_) > 1.0) {
        double f = flow_wh_ / (dsoc / 100.0 * c.battery_capacity_wh);
        if (f > 0.2 && f < 1.3) {
          // smooth, and change the flag only on consistent evidence (hysteresis)
          // Detection uses a smoothed ratio (robust to noise). Once a fade is detected, the
          // capacity estimate uses only evidence gathered since then: anchoring it to the
          // old healthy value made the estimate lag (0.75 believed vs 0.55 true) and the
          // planner then under-predicted the eclipse drain.
          battery_ema_ = std::clamp(0.5 * battery_ema_ + 0.5 * f, 0.2, 1.0);
          const bool was = belief_.flags & kHfBatteryFade;
          if (!was && battery_ema_ < 0.8) {
            set_flag(kHfBatteryFade, true, "battery capacity fade", ev);
            fade_sum_ = fade_n_ = 0;
          } else if (was && battery_ema_ > 0.9) {
            set_flag(kHfBatteryFade, false, "battery capacity fade", ev);
          }
          if (belief_.flags & kHfBatteryFade) {
            if (fade_n_ >= 4) fade_sum_ *= 3.0 / 4.0, fade_n_ = 3;  // keep it responsive
            fade_sum_ += f;
            ++fade_n_;
            belief_.battery_factor = std::clamp(fade_sum_ / fade_n_, 0.2, 1.0);
          } else {
            belief_.battery_factor = 1.0;
          }
        }
        flow_wh_ = 0;
        soc_start_ = m.soc_pct;
      }
    }
  }

  // ---- temperature sensor: compare with the model's own temperature track
  {
    PowerThermalModel model(&ctx, belief_);
    double rate = model.temp_rate(t_est_, prev_.t, executed, prev_.heater_on, std::min(prev_.solar_w, c.solar_max_w));
    t_est_ += rate * dt;
    double innovation = m.temp_c - t_est_;
    if (std::fabs(innovation - bias_ema_) > 4.0) { ++temp_bad_count_; temp_ok_count_ = 0; }
    else { ++temp_ok_count_; temp_bad_count_ = 0; }
    if (temp_bad_count_ >= 2 && !(belief_.flags & kHfTempSensor)) {
      bias_ema_ = innovation;  // a step change persisted: treat it as a sensor bias
      belief_.temp_bias_c = bias_ema_;
      set_flag(kHfTempSensor, true, "temperature sensor inconsistent with thermal model", ev);
      temp_bad_count_ = 0;
    }
    if (belief_.flags & kHfTempSensor) {
      bias_ema_ = 0.95 * bias_ema_ + 0.05 * innovation;
      belief_.temp_bias_c = bias_ema_;
      t_est_ += 0.05 * (m.temp_c - bias_ema_ - t_est_);
      believed_temp_c_ = m.temp_c - bias_ema_;
    } else {
      t_est_ += 0.2 * innovation;   // normal correction keeps the model track honest
      believed_temp_c_ = m.temp_c;
    }
  }

  // ---- radio: commanded downlink during a predicted pass but no lock
  if (executed == Action::Downlink && ctx.in_contact(prev_.t) && ctx.in_contact(m.t - 1.0)) {
    if (!m.link_up) ++radio_bad_;
    else radio_bad_ = 0;
    if (radio_bad_ >= 2) set_flag(kHfRadio, true, "radio: no ground lock during predicted pass", ev);
    if (m.link_up) set_flag(kHfRadio, false, "radio: no ground lock during predicted pass", ev);
  }

  // ---- camera: imaging a valid, lit target but no progress
  if (executed == Action::Science && executed_task > 0) {
    const TaskSpec* ts = ctx.task(executed_task);
    uint64_t bit = executed_task <= 64 ? (1ull << (executed_task - 1)) : 0;
    bool finished = (m.done_mask | m.lost_mask) & bit;
    bool target_ok = ts && prev_.t >= ts->release_s && m.t <= ts->deadline_s &&
                     (!ts->needs_sunlight || (m.sun_sensor > 0.5 && prev_.sun_sensor > 0.5));
    if (target_ok && !finished) {
      bool moved = m.active_task_id == executed_task && m.task_progress_s > prev_.task_progress_s + 1.0;
      if (!moved && prev_.active_task_id == executed_task) ++camera_bad_;
      else if (moved) camera_bad_ = 0;
      if (camera_bad_ >= 2) set_flag(kHfCamera, true, "camera: imaging produced no data", ev);
      if (moved) set_flag(kHfCamera, false, "camera: imaging produced no data", ev);
    }
  }

  // ---- periodic re-tests of hardware believed failed (only when a test is possible)
  belief_.probe = 0;
  // Radio: one re-test per ground pass (passes are short and ~95 min apart), plus one
  // every kProbeInterval contact steps.
  if (!ctx.in_contact(m.t)) pass_tested_ = false;
  if (belief_.flags & kHfRadio) {
    if (executed == Action::Downlink) {
      radio_probe_ = 0;
      pass_tested_ = true;
    } else if (ctx.in_contact(m.t) && (++radio_probe_ >= kProbeInterval || !pass_tested_)) {
      belief_.probe |= kHfRadio;
    }
  } else {
    radio_probe_ = 0;
  }
  if (belief_.flags & kHfCamera) {
    if (executed == Action::Science) camera_probe_ = 0;
    else if (m.sun_sensor > 0.5 && ++camera_probe_ >= kProbeInterval) belief_.probe |= kHfCamera;
  } else {
    camera_probe_ = 0;
  }

  // ---- heater stuck on
  if (m.heater_on && believed_temp_c_ > c.heater_on_below_c + 8.0) ++heater_bad_;
  else heater_bad_ = 0;
  if (heater_bad_ >= 3) set_flag(kHfHeaterStuck, true, "battery heater stuck on", ev);
  if (!m.heater_on) set_flag(kHfHeaterStuck, false, "battery heater stuck on", ev);

  prev_ = m;
  return ev;
}

}  // namespace eclipse
