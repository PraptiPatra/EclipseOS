#include "eclipse/model.hpp"

#include <algorithm>
#include <cmath>
#include <limits>

namespace eclipse {

namespace {
constexpr double kSigma = 5.670374419e-8;
constexpr double kSolarConst = 1361.0;
constexpr double kEarthIr = 237.0;
constexpr double kAlbedo = 0.30;
constexpr double kREarth = 6378.137e3;
constexpr double kKelvin = 273.15;
}  // namespace

// ---------------------------------------------------------------- Context
bool Context::in_eclipse(double t) const {
  for (int i = 0; i < m_.n_eclipses; ++i)
    if (t >= m_.eclipses[i].start_s && t < m_.eclipses[i].end_s) return true;
  return false;
}

bool Context::in_contact(double t) const {
  for (int i = 0; i < m_.n_contacts; ++i)
    if (t >= m_.contacts[i].start_s && t < m_.contacts[i].end_s) return true;
  return false;
}

double Context::next_sunlight_s(double t, double lookahead_s) const {
  for (int i = 0; i < m_.n_eclipses; ++i) {
    const Window& w = m_.eclipses[i];
    if (t >= w.start_s && t < w.end_s) return w.end_s;               // inside an eclipse
    if (w.start_s >= t && w.start_s <= t + lookahead_s) return w.end_s;  // one is coming
  }
  return t;
}

double Context::next_contact_start(double t) const {
  double best = std::numeric_limits<double>::infinity();
  for (int i = 0; i < m_.n_contacts; ++i)
    if (m_.contacts[i].end_s > t) best = std::min(best, std::max(t, m_.contacts[i].start_s));
  return best;
}

const TaskSpec* Context::task(int32_t id) const {
  for (int i = 0; i < m_.n_tasks; ++i)
    if (m_.tasks[i].id == id) return &m_.tasks[i];
  return nullptr;
}

// ---------------------------------------------------------------- model
double PowerThermalModel::capacity_wh() const {
  return ctx_->msg().battery_capacity_wh * h_.battery_factor;
}

double PowerThermalModel::load_w(Action a, bool heater_on) const {
  const ContextMsg& c = ctx_->msg();
  double p = a == Action::Safe ? c.load_safe_w : c.load_essential_w;
  if (a == Action::Science) p += c.load_camera_w;
  if (a == Action::Downlink) p += c.load_radio_w;
  if (a == Action::Process) p += c.load_processing_w;
  if (heater_on) p += c.load_heater_w;
  return p;
}

double PowerThermalModel::solar_w(double t, double margin) const {
  if (ctx_->in_eclipse(t)) return 0.0;
  return ctx_->msg().solar_max_w * h_.solar_factor * (1.0 - margin);
}

double PowerThermalModel::temp_rate(double temp_c, double t, Action a, bool heater_on,
                                    double solar_elec_w) const {
  const ContextMsg& c = ctx_->msg();
  const bool lit = !ctx_->in_eclipse(t);
  const double view = std::pow(kREarth / c.orbit_radius_m, 2);
  double q_sun = lit ? std::max(0.0, c.absorptivity * kSolarConst * c.sun_area_m2 - solar_elec_w) : 0.0;
  // orbit-averaged albedo: about half the full value while in sunlight
  double q_alb = lit ? 0.5 * c.absorptivity * kSolarConst * kAlbedo * c.earth_area_m2 * view : 0.0;
  double q_ir = c.emissivity * kEarthIr * c.earth_area_m2 * view;
  double base = a == Action::Safe ? c.load_safe_w : c.load_essential_w;
  double q_int = base + (a == Action::Science ? c.load_camera_w : 0) +
                 (a == Action::Downlink ? c.load_radio_w * c.radio_heat_fraction : 0) +
                 (a == Action::Process ? c.load_processing_w : 0) + (heater_on ? c.load_heater_w : 0);
  double tk = temp_c + kKelvin;
  double q_rad = c.emissivity * kSigma * c.radiator_area_m2 * (tk * tk * tk * tk);
  return (q_sun + q_alb + q_ir + q_int - q_rad) / c.heat_capacity_j_k;
}

StepResult PowerThermalModel::step(ModelState& s, Action a, double dt, double margin,
                                   double science_rate_mb_s, bool contact) const {
  const ContextMsg& c = ctx_->msg();
  StepResult r;
  // thermostat (hardware): same rule as the real heater
  if (s.temp_c < c.heater_on_below_c) s.heater_on = true;
  else if (s.temp_c > c.heater_on_below_c + 3.0) s.heater_on = false;
  if (h_.flags & kHfHeaterStuck) s.heater_on = true;

  r.load_w = load_w(a, s.heater_on);
  r.solar_w = solar_w(s.t, margin);
  r.net_w = r.solar_w - r.load_w;
  const double dt_h = dt / 3600.0;
  const double cap = capacity_wh();
  double shunted = 0;
  if (r.net_w >= 0) {
    double charge = std::min(r.net_w, c.max_charge_w);
    double room_w = (cap - s.energy_wh) / (c.eta_charge * dt_h);
    double used = std::max(0.0, std::min(charge, room_w));
    shunted = r.net_w - used;
    s.energy_wh += c.eta_charge * used * dt_h;
  } else {
    s.energy_wh += r.net_w * dt_h / c.eta_discharge;
    if (s.energy_wh < 0) {
      s.energy_wh = 0;
      r.brownout = true;
    }
  }
  // temperature (forward Euler, sub-stepped for stability)
  const int sub = std::max(1, static_cast<int>(dt / 15.0));
  const double h = dt / sub;
  for (int i = 0; i < sub; ++i)
    s.temp_c += h * temp_rate(s.temp_c, s.t + i * h, a, s.heater_on, r.solar_w - shunted);

  // storage
  if (a == Action::Science && science_rate_mb_s > 0) {
    r.data_gained_mb = science_rate_mb_s * dt;
    s.raw_mb += r.data_gained_mb;
  } else if (a == Action::Process && s.raw_mb > 0) {
    double mb = std::min(s.raw_mb, c.processing_mb_per_min * dt / 60.0);
    s.raw_mb -= mb;
    s.processed_mb += mb * c.compression_ratio;
  } else if (a == Action::Downlink && contact && h_.usable(kHfRadio)) {  // optimistic during a re-test
    double mb = c.downlink_mb_per_min * dt / 60.0;
    double from_p = std::min(mb, s.processed_mb);
    s.processed_mb -= from_p;
    double from_r = std::min(mb - from_p, s.raw_mb);
    s.raw_mb -= from_r;
    r.data_downlinked_mb = from_p + from_r;
  }
  s.t += dt;
  return r;
}

}  // namespace eclipse
