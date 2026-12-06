// Unit tests for the three Eclipse Core planners.
#include <cmath>
#include <cstdio>
#include <cstring>

#include "eclipse/planner.hpp"
#include "eclipse/rt.hpp"

using namespace eclipse;

static int failures = 0;
#define CHECK(cond)                                                 \
  do {                                                              \
    if (!(cond)) {                                                  \
      std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++failures;                                                   \
    }                                                               \
  } while (0)

static ContextMsg base_ctx() {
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
  for (int k = 0; k < 6; ++k) c.eclipses[c.n_eclipses++] = {3606.0 + k * 5739, 5742.0 + k * 5739};
  return c;
}

static MeasMsg meas(double t, double soc, double solar) {
  MeasMsg m;
  std::memset(&m, 0, sizeof m);
  m.valid = 1;
  m.t = t;
  m.soc_pct = soc;
  m.temp_c = 20;
  m.solar_w = solar;
  m.load_w = 5;
  m.sun_sensor = solar > 0 ? 1 : 0;
  m.storage_used_mb = 3000;
  m.raw_mb = 3000;
  return m;
}

static PlannerInput input(const Context& ctx, const MeasMsg& m) {
  PlannerInput in;
  in.meas = m;
  in.ctx = &ctx;
  in.believed_temp_c = m.temp_c;
  in.cfg.solar_margin = 0.0;
  return in;
}

// The brief's §13.3 example: eclipse starts now, 35 % charge, 10-minute ground pass.
// Transmitting for all 10 minutes ends the eclipse at 22.8 % (< 25 % reserve).
static void test_brief_radio_example() {
  std::printf("brief example: radio at the start of eclipse\n");
  ContextMsg cm = base_ctx();
  cm.contacts[cm.n_contacts++] = {3606, 3606 + 600};
  Context ctx(cm);
  MeasMsg m = meas(3606, 35, 0);

  ReactivePlanner c1;
  PlanOutput r = c1.plan(input(ctx, m));
  CHECK(r.action == Action::Downlink);  // battery is above 25 % *now*, so it transmits

  PredictivePlanner c2;
  PlannerInput in = input(ctx, m);
  // Simulate the predictive controller over the pass: count how many minutes it transmits.
  PowerThermalModel model(&ctx, HealthBelief{});
  ModelState s{3606, 14.0, 20, 3000, 0, false};
  int radio_minutes = 0, save_minutes = 0;
  double min_soc = 100;
  for (int k = 0; k < 36; ++k) {
    in.meas = meas(s.t, s.energy_wh / 40 * 100, 0);
    in.meas.raw_mb = s.raw_mb;
    in.meas.processed_mb = s.processed_mb;
    PlanOutput p = c2.plan(in);
    if (p.action == Action::Downlink) ++radio_minutes;
    if (p.action == Action::Safe) ++save_minutes;
    model.step(s, p.action, 60, 0.0, 0, ctx.in_contact(s.t));
    min_soc = std::min(min_soc, s.energy_wh / 40 * 100);
  }
  std::printf("   predictive transmitted %d of 10 minutes (%.0f raw-equivalent MB), %d min power-save; lowest SOC %.1f %%\n",
              radio_minutes, 3000 - (s.raw_mb + s.processed_mb / 0.4), save_minutes, min_soc);
  CHECK(radio_minutes > 0);        // uses the energy it can afford ...
  CHECK(min_soc >= 24.9);          // ... and respects the planning reserve
  // Transmitting more than the reactive budget allows is only possible by paying for it
  // with power-save during the eclipse.
  CHECK(radio_minutes <= 2 || save_minutes > 0);

  // Full-pass reactive behaviour for comparison
  ModelState s2{3606, 14.0, 20, 3000, 0, false};
  double min2 = 100;
  for (int k = 0; k < 36; ++k) {
    MeasMsg mm = meas(s2.t, s2.energy_wh / 40 * 100, 0);
    PlanOutput p = c1.plan(input(ctx, mm));
    model.step(s2, p.action, 60, 0.0, 0, ctx.in_contact(s2.t));
    min2 = std::min(min2, s2.energy_wh / 40 * 100);
  }
  std::printf("   reactive lowest SOC %.1f %% (violates the 25 %% reserve)\n", min2);
  CHECK(min2 < 25.0);
}

static void test_science_choice() {
  std::printf("predictive picks the more valuable overlapping task and finishes it\n");
  ContextMsg cm = base_ctx();
  cm.tasks[cm.n_tasks++] = {1, 1, 600, 900, 180, 8, 150, 60};
  cm.tasks[cm.n_tasks++] = {2, 1, 600, 900, 180, 8, 150, 110};
  Context ctx(cm);
  PredictivePlanner c2;
  PlanOutput p = c2.plan(input(ctx, meas(600, 70, 18)));
  CHECK(p.action == Action::Science && p.task_id == 2);
  CHECK(p.summary.n_pred > 10 && !p.summary.truncated);
  bool found_deferral = false;
  for (auto& n : p.notes)
    if (n.code == EventCode::TaskDeferred && n.task_id == 1) found_deferral = true;
  CHECK(found_deferral);
}

static void test_static_ignores_battery() {
  std::printf("static follows its timetable regardless of the battery\n");
  ContextMsg cm = base_ctx();
  cm.tasks[cm.n_tasks++] = {1, 1, 600, 1200, 180, 8, 150, 80};
  Context ctx(cm);
  StaticPlanner c0;
  PlannerInput in = input(ctx, meas(0, 60, 18));
  c0.plan(in);  // builds the timetable at t = 0
  in.meas = meas(600, 16, 18);  // nearly empty battery
  PlanOutput p = c0.plan(in);
  CHECK(p.action == Action::Science && p.task_id == 1);
}

static void test_anytime() {
  std::printf("anytime: a tiny budget still returns a valid, flagged plan\n");
  ContextMsg cm = base_ctx();
  for (int i = 0; i < 20; ++i) cm.tasks[cm.n_tasks++] = {i + 1, 1, 0, 3500, 180, 8, 100, 50.0 + i};
  Context ctx(cm);
  PredictivePlanner c2;
  PlannerInput in = input(ctx, meas(300, 70, 18));
  in.cfg.beam_width = 256;
  in.cfg.plan_budget_ms = 0.3;
  PlanOutput p = c2.plan(in);
  std::printf("   depth reached %u of 60, %u expansions, %.2f ms\n", p.summary.depth, p.summary.expansions,
              p.summary.compute_ms);
  CHECK(p.summary.truncated == 1);
  CHECK(p.summary.depth >= 1 && p.summary.depth < 60);
  CHECK(p.action == Action::Science);  // still a sensible first action
}

static void test_degraded_solar_belief() {
  std::printf("solar fault belief makes the planner more conservative before eclipse\n");
  ContextMsg cm = base_ctx();
  cm.tasks[cm.n_tasks++] = {1, 1, 2400, 3600, 300, 8, 150, 80};
  Context ctx(cm);
  // (with power-save available the planner can afford more; at 29 % SOC a degraded array
  //  makes the difference between imaging and holding back)
  MeasMsg m = meas(2400, 29, 9);
  PredictivePlanner healthy, degraded;
  PlannerInput in = input(ctx, m);
  PlanOutput a = healthy.plan(in);
  in.health.solar_factor = 0.3;
  in.health.flags = kHfSolarLow;
  PlanOutput b = degraded.plan(in);
  std::printf("   healthy belief -> %s, degraded belief -> %s\n", action_name(a.action), action_name(b.action));
  CHECK(a.action == Action::Science);
  CHECK(b.action != Action::Science);
}

static void test_speed() {
  std::printf("speed: beam 16, horizon 60\n");
  ContextMsg cm = base_ctx();
  for (int i = 0; i < 36; ++i) cm.tasks[cm.n_tasks++] = {i + 1, 1, 200.0 * i, 200.0 * i + 1500, 180, 8, 150, 40.0 + i};
  cm.contacts[cm.n_contacts++] = {2000, 2500};
  Context ctx(cm);
  PredictivePlanner c2;
  PlannerInput in = input(ctx, meas(1000, 60, 18));
  in.cfg.plan_budget_ms = 1000;
  double worst = 0;
  for (int k = 0; k < 20; ++k) {
    in.meas.t = 1000 + 60 * k;
    worst = std::max(worst, c2.plan(in).summary.compute_ms);
  }
  std::printf("   worst of 20 planning cycles: %.2f ms\n", worst);
  CHECK(worst < 80.0);
}

static void test_margin_calibrator() {
  std::printf("adaptive margin: learns from hindcasts how wrong the model is\n");
  ContextMsg cm = base_ctx();
  Context ctx(cm);
  // "Truth": the solar array really delivers 60 % of nominal.
  HealthBelief truth;
  truth.solar_factor = 0.6;
  PowerThermalModel world(&ctx, truth);
  auto run = [&](const HealthBelief& belief) {
    MarginCalibrator cal;
    ModelState s{0, 0.6 * 40, 20, 0, 0, false};
    for (int k = 0; k < 150; ++k) {
      MeasMsg m = meas(s.t, s.energy_wh / 40 * 100, 0);
      cal.update(m, 20, Action::Idle, 0, ctx, belief);
      world.step(s, Action::Idle, 60, 0.0);
    }
    return cal;
  };
  MarginCalibrator wrong = run(HealthBelief{});  // onboard model believes a healthy array
  MarginCalibrator right = run(truth);           // onboard model knows the truth
  auto mw = wrong.lead_margins(), mr = right.lead_margins();
  std::printf("   model wrong: margin %.2f / %.2f / %.2f / %.2f %% at 5/15/30/60 min\n", mw[0], mw[1], mw[2], mw[3]);
  std::printf("   model right: margin %.2f / %.2f / %.2f / %.2f %%\n", mr[0], mr[1], mr[2], mr[3]);
  CHECK(mw[3] > 2.0);           // an optimistic model earns a large margin ...
  CHECK(mw[3] > mw[0]);         // ... growing with look-ahead
  CHECK(mr[3] < 0.5);           // a correct model needs (almost) none (no sensor noise here)
  CHECK(wrong.margin_at(0) == 0.0);
  CHECK(wrong.margin_at(10) > wrong.margin_at(5) - 1e-9);
}

int main() {
  test_brief_radio_example();
  test_science_choice();
  test_static_ignores_battery();
  test_anytime();
  test_degraded_solar_belief();
  test_margin_calibrator();
  test_speed();
  if (failures) {
    std::printf("test_planner: %d check(s) FAILED\n", failures);
    return 1;
  }
  std::printf("test_planner: all checks passed\n");
  return 0;
}
