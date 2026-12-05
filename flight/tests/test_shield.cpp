// Unit tests for Eclipse Shield's rules, its mode machine, and FDIR detection.
// Context numbers are ECLIPSE-1's (40 Wh, 18 W, 95.6 min orbit, 35.6 min eclipse).
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>

#include "eclipse/fdir.hpp"
#include "eclipse/shield.hpp"

using namespace eclipse;

static int failures = 0;
#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);     \
      ++failures;                                                       \
    }                                                                   \
  } while (0)

static ContextMsg make_ctx() {
  ContextMsg c;
  std::memset(&c, 0, sizeof c);
  c.version = 1;
  c.period_s = 5739;
  c.control_period_s = 60;
  c.mission_end_s = 6 * 5739;
  c.battery_capacity_wh = 40;
  c.solar_max_w = 18;
  c.eta_charge = c.eta_discharge = 0.95;
  c.max_charge_w = 20;
  c.load_essential_w = 5;
  c.load_safe_w = 3;
  c.load_camera_w = 8;
  c.load_radio_w = 10;
  c.load_processing_w = 4;
  c.load_heater_w = 3;
  c.storage_capacity_mb = 8000;
  c.downlink_mb_per_min = 50;
  c.processing_mb_per_min = 40;
  c.compression_ratio = 0.4;
  c.heat_capacity_j_k = 6000;
  c.emissivity = 0.8;
  c.radiator_area_m2 = 0.12;
  c.absorptivity = 0.6;
  c.sun_area_m2 = 0.06;
  c.earth_area_m2 = 0.06;
  c.temp_min_c = 0;
  c.temp_max_c = 45;
  c.heater_on_below_c = 5;
  c.radio_heat_fraction = 0.7;
  c.orbit_radius_m = 6928137;
  for (int k = 0; k < 6; ++k) c.eclipses[c.n_eclipses++] = {3606.0 + k * 5739, 5739.0 + k * 5739};
  c.contacts[c.n_contacts++] = {2100, 2580};
  c.contacts[c.n_contacts++] = {8000, 8400};
  // OBS-001: 3 min, 150 MB, window 1200..2400 s (sunlit)
  c.tasks[c.n_tasks++] = {1, 1, 1200, 2400, 180, 8, 150, 80};
  c.tasks[c.n_tasks++] = {2, 1, 3000, 3500, 180, 8, 150, 70};
  return c;
}

static MeasMsg meas(double t, double soc, double temp = 20, double solar = 18) {
  MeasMsg m;
  std::memset(&m, 0, sizeof m);
  m.valid = 1;
  m.t = t;
  m.soc_pct = soc;
  m.temp_c = temp;
  m.solar_w = solar;
  m.load_w = 5;
  m.sun_sensor = solar > 0 ? 1.0 : 0.0;
  m.storage_used_mb = 2000;
  m.raw_mb = 300;
  return m;
}

static HealthEstimator primed(const Context& ctx, const MeasMsg& m) {
  HealthEstimator f;
  f.update(m, ctx, Action::Idle, 0);
  return f;
}

static void test_rules() {
  std::printf("shield rules\n");
  ContextMsg cm = make_ctx();
  Context ctx(cm);
  ShieldParams p;
  ShieldState st;

  // 1. Healthy, sunlit, inside the task window: imaging is approved.
  MeasMsg m = meas(1500, 60);
  HealthEstimator f = primed(ctx, m);
  Verdict v = decide(st, p, {true, 7, Action::Science, 1}, 7, m, ctx, f, true);
  CHECK(v.source == CommandSource::CoreApproved && v.action == Action::Science && v.task_id == 1);

  // 2. 20 % charge, eclipse starts in ~1 min: a 10-minute-class radio load would leave too
  //    little energy to survive the 35.6-minute eclipse above 15 % → rejected.
  st = ShieldState();
  m = meas(3540, 20);
  f = primed(ctx, m);
  CHECK(check_action(Action::Downlink, 0, st, p, m, ctx, f) & kRejEnergy);
  CHECK(check_action(Action::Idle, 0, st, p, m, ctx, f) == 0);

  // 3. Below the emergency threshold: SAFE mode, everything else is overridden.
  st = ShieldState();
  m = meas(1500, 12);
  f = primed(ctx, m);
  v = decide(st, p, {true, 1, Action::Science, 1}, 1, m, ctx, f, true);
  CHECK(v.mode == Mode::Safe && v.action == Action::Safe && v.source == CommandSource::ShieldSafeMode);

  // 4. Recovery: lit and ≥30 % for 3 steps → RECOVERY (no science) → NOMINAL after 5 more.
  for (int i = 0; i < 3; ++i) decide(st, p, {true, 2u + i, Action::Idle, 0}, 2 + i, meas(1600 + 60 * i, 35), ctx, f, true);
  CHECK(st.mode == Mode::Recovery);
  m = meas(1800, 35);
  CHECK(check_action(Action::Science, 1, st, p, m, ctx, f) & kRejMode);
  for (int i = 0; i < 5; ++i) decide(st, p, {true, 10u + i, Action::Idle, 0}, 10 + i, meas(1900 + 60 * i, 36), ctx, f, true);
  CHECK(st.mode == Mode::Nominal);

  // 5. Stale, missing and planner-down proposals all fall back.
  st = ShieldState();
  m = meas(1500, 60);
  v = decide(st, p, {true, 3, Action::Science, 1}, 4, m, ctx, f, true);
  CHECK(v.source == CommandSource::ShieldFallback && (v.reasons & kRejStale) && v.action == Action::Idle);
  v = decide(st, p, {false, 0, Action::Idle, 0}, 5, m, ctx, f, true);
  CHECK(v.reasons & kRejNoProposal);
  st.planner_alive = false;
  v = decide(st, p, {false, 0, Action::Idle, 0}, 6, m, ctx, f, true);
  CHECK((v.reasons & kRejPlannerDown) && v.mode == Mode::Degraded);

  // 6. Task checks: outside window, in the dark, storage full.
  st = ShieldState();
  CHECK(check_action(Action::Science, 1, st, p, meas(500, 60), ctx, f) & kRejTaskInvalid);
  m = meas(1500, 60, 20, 0);
  CHECK(check_action(Action::Science, 1, st, p, m, ctx, f) & kRejTaskInvalid);
  m = meas(1500, 60);
  m.storage_used_mb = 7950;
  CHECK(check_action(Action::Science, 1, st, p, m, ctx, f) & kRejStorage);
  m.storage_used_mb = 2000;
  m.done_mask = 1;  // OBS-001 already completed
  CHECK(check_action(Action::Science, 1, st, p, m, ctx, f) & kRejTaskInvalid);

  // 7. Downlink only during a predicted pass.
  CHECK(check_action(Action::Downlink, 0, st, p, meas(1500, 60), ctx, f) & kRejNoContact);
  CHECK(check_action(Action::Downlink, 0, st, p, meas(2200, 60), ctx, f) == 0);

  // 8. Hot spacecraft: imaging would push past 45 − 1 °C.
  m = meas(1500, 60, 44.5);
  HealthEstimator fh = primed(ctx, m);
  CHECK(check_action(Action::Science, 1, st, p, m, ctx, fh) & kRejThermal);

  // 9. Ablation: with Shield disabled even an unsafe command passes.
  st = ShieldState();
  m = meas(3540, 16);
  f = primed(ctx, m);
  v = decide(st, p, {true, 1, Action::Downlink, 0}, 1, m, ctx, f, false);
  CHECK(v.source == CommandSource::Unchecked && v.action == Action::Downlink);
}

static void test_fdir() {
  std::printf("fdir\n");
  ContextMsg cm = make_ctx();
  Context ctx(cm);

  // Solar degradation: 9 W instead of 18 W in sunlight for 3 samples.
  HealthEstimator f;
  f.update(meas(600, 60), ctx, Action::Idle, 0);
  f.update(meas(660, 60, 20, 18), ctx, Action::Idle, 0);
  CHECK(!(f.belief().flags & kHfSolarLow));
  for (int i = 0; i < 4; ++i) f.update(meas(720 + 60 * i, 60, 20, 9), ctx, Action::Idle, 0);
  CHECK(f.belief().flags & kHfSolarLow);
  CHECK(std::fabs(f.belief().solar_factor - 0.5) < 0.12);
  // ... and one noisy low sample must NOT trigger detection
  HealthEstimator g;
  g.update(meas(600, 60), ctx, Action::Idle, 0);
  g.update(meas(660, 60, 20, 9), ctx, Action::Idle, 0);
  g.update(meas(720, 60, 20, 18), ctx, Action::Idle, 0);
  CHECK(!(g.belief().flags & kHfSolarLow));

  // Camera: imaging a valid, lit target with no progress.
  HealthEstimator c;
  MeasMsg m = meas(1300, 60);
  c.update(m, ctx, Action::Idle, 0);
  for (int i = 1; i <= 3; ++i) {
    m = meas(1300 + 60 * i, 60);
    m.active_task_id = 1;
    m.task_progress_s = 0;
    c.update(m, ctx, Action::Science, 1);
  }
  CHECK(c.belief().flags & kHfCamera);

  // Radio: downlink during a predicted pass, no lock.
  HealthEstimator r;
  r.update(meas(2110, 60), ctx, Action::Idle, 0);
  for (int i = 1; i <= 3; ++i) r.update(meas(2110 + 60 * i, 60), ctx, Action::Downlink, 0);
  CHECK(r.belief().flags & kHfRadio);

  // Temperature sensor: sudden +8 °C bias is detected and corrected.
  HealthEstimator t;
  double temp = 20;
  for (int i = 0; i < 5; ++i) t.update(meas(600 + 60 * i, 60, temp), ctx, Action::Idle, 0);
  double model_temp = t.temp_estimate_c();
  for (int i = 5; i < 9; ++i) t.update(meas(600 + 60 * i, 60, model_temp + 8.0), ctx, Action::Idle, 0);
  CHECK(t.temp_sensor_suspect());
  CHECK(std::fabs(t.believed_temp_c() - model_temp) < 3.0);

  // Sensor dropout.
  HealthEstimator d;
  d.update(meas(600, 60), ctx, Action::Idle, 0);
  MeasMsg bad = meas(660, 60);
  bad.valid = 0;
  d.update(bad, ctx, Action::Idle, 0);
  bad.t = 720;
  d.update(bad, ctx, Action::Idle, 0);
  CHECK(d.belief().flags & kHfSensorDropout);
}

static void test_model() {
  std::printf("prediction model\n");
  ContextMsg cm = make_ctx();
  Context ctx(cm);
  PowerThermalModel model(&ctx, HealthBelief{});
  // The brief's eclipse example: 35 % → 27.2 % after 35.6 min at 5 W, η_d = 0.95.
  ModelState s;
  s.t = 3606;
  s.energy_wh = 14;
  s.temp_c = 20;
  for (int i = 0; i < 2136; ++i) model.step(s, Action::Idle, 1.0, 0.0);
  CHECK(std::fabs(s.energy_wh / 40 * 100 - 27.2) < 0.15);
  // Margin: planning with a 15 % solar margin assumes 15.3 W.
  CHECK(std::fabs(model.solar_w(100, 0.15) - 15.3) < 1e-9);
}

int main() {
  test_rules();
  test_fdir();
  test_model();
  if (failures) {
    std::printf("test_shield: %d check(s) FAILED\n", failures);
    return 1;
  }
  std::printf("test_shield: all checks passed\n");
  return 0;
}
