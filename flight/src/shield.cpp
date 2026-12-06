#include "eclipse/shield.hpp"

#include <algorithm>

namespace eclipse {

namespace {

bool discretionary(Action a) { return a == Action::Science || a == Action::Process || a == Action::Downlink; }

bool temperature_ok(const ContextMsg& c, double temp_c) {
  return temp_c >= c.temp_min_c && temp_c <= c.temp_max_c;
}

}  // namespace

bool update_mode(ShieldState& st, const ShieldParams& p, const MeasMsg& m, const Context& ctx,
                 const HealthEstimator& fdir) {
  const ContextMsg& c = ctx.msg();
  const Mode before = st.mode;
  const double temp = fdir.believed_temp_c();
  const bool emergency = m.valid && (m.soc_pct < p.emergency_pct || m.brownout || temp > c.temp_max_c + 2.0);

  if (emergency) {
    st.mode = Mode::Safe;
    st.good_steps = 0;
  } else if (st.mode == Mode::Safe) {
    bool exit_ok = m.valid && m.soc_pct >= p.recovery_pct && m.sun_sensor > 0.5 && temperature_ok(c, temp);
    st.good_steps = exit_ok ? st.good_steps + 1 : 0;
    if (st.good_steps >= p.recovery_hold_steps) {
      st.mode = Mode::Recovery;
      st.good_steps = 0;
    }
  } else if (st.mode == Mode::Recovery) {
    bool ok = m.valid && m.soc_pct >= p.recovery_pct && temperature_ok(c, temp);
    st.good_steps = ok ? st.good_steps + 1 : 0;
    if (st.good_steps >= p.recovery_steps) {
      st.mode = (fdir.belief().flags || !st.planner_alive) ? Mode::Degraded : Mode::Nominal;
      st.good_steps = 0;
    }
  } else {
    bool degraded = fdir.belief().flags != 0 || !st.planner_alive;
    st.mode = degraded ? Mode::Degraded : Mode::Nominal;
  }
  return st.mode != before;
}

uint32_t check_action(Action a, int32_t task_id, const ShieldState& st, const ShieldParams& p,
                      const MeasMsg& m, const Context& ctx, const HealthEstimator& fdir) {
  const ContextMsg& c = ctx.msg();
  uint32_t why = 0;
  const HealthBelief& hb = fdir.belief();

  // Mode permissions
  if (st.mode == Mode::Safe && a != Action::Safe) why |= kRejMode;
  if (st.mode == Mode::Recovery && a == Action::Science) why |= kRejMode;
  if (!discretionary(a)) return why;  // IDLE and SAFE never endanger resources

  // Measurements must be fresh before spending resources
  if (!m.valid) why |= kRejInvalidMeas;

  // Energy: after doing `a` for one step, can we still ride out the next eclipse on
  // essential load (plus heater when cold) without dropping below the emergency reserve?
  {
    PowerThermalModel model(&ctx, hb);
    const double cap = model.capacity_wh();
    double e = m.soc_pct / 100.0 * cap;
    double t = m.t;
    double net = model.solar_w(t, 0.0) - model.load_w(a, m.heater_on);
    e += (net >= 0 ? net * c.eta_charge : net / c.eta_discharge) * p.control_period_s / 3600.0;
    double sun_back = ctx.next_sunlight_s(t + p.control_period_s, c.period_s);
    double dark_s = std::max(0.0, sun_back - (t + p.control_period_s));
    if (dark_s > 0) {
      double essential = model.load_w(Action::Idle, fdir.believed_temp_c() < 15.0 || (hb.flags & kHfHeaterStuck));
      // only the part of the wait that is actually dark drains the battery
      double eclipse_len = 0;
      for (int i = 0; i < c.n_eclipses; ++i) {
        const Window& w = c.eclipses[i];
        double s0 = std::max(w.start_s, t + p.control_period_s), s1 = std::min(w.end_s, sun_back);
        if (s1 > s0) eclipse_len += s1 - s0;
      }
      e -= essential * eclipse_len / 3600.0 / c.eta_discharge;
    }
    if (e < p.emergency_pct / 100.0 * cap) why |= kRejEnergy;
  }

  // Temperature: one-step prediction must stay inside limits with margin
  {
    PowerThermalModel model(&ctx, hb);
    double temp = fdir.believed_temp_c();
    double margin = fdir.temp_sensor_suspect() ? p.suspect_temp_margin_c : p.temp_margin_c;
    double rate = model.temp_rate(temp, m.t, a, m.heater_on, model.solar_w(m.t, 0.0));
    double next = temp + rate * p.control_period_s;
    if (next > c.temp_max_c - margin && next > temp) why |= kRejThermal;
  }

  // Health of the hardware the action needs (with periodic re-test probes)
  bool probe_due = st.steps_since_probe >= p.probe_interval_steps;
  if (a == Action::Science && (hb.flags & kHfCamera) && !probe_due) why |= kRejPayloadHealth;
  if (a == Action::Downlink && (hb.flags & kHfRadio) && !probe_due) why |= kRejPayloadHealth;

  if (a == Action::Science) {
    const TaskSpec* ts = ctx.task(task_id);
    uint64_t bit = (task_id > 0 && task_id <= 64) ? (1ull << (task_id - 1)) : 0;
    double progress = m.active_task_id == task_id ? m.task_progress_s : 0.0;
    double remaining = ts ? ts->duration_s - progress : 0;
    if (!ts || ((m.done_mask | m.lost_mask) & bit) || m.t < ts->release_s ||
        m.t + remaining > ts->deadline_s + 1e-6 || (ts->needs_sunlight && m.sun_sensor < 0.5)) {
      why |= kRejTaskInvalid;
    } else {
      double data_left = ts->data_mb * remaining / ts->duration_s;
      if (m.storage_used_mb + data_left > c.storage_capacity_mb) why |= kRejStorage;
    }
  }
  if (a == Action::Downlink) {
    if (!ctx.in_contact(m.t)) why |= kRejNoContact;
  }
  if (a == Action::Process && m.raw_mb <= 0) why |= kRejTaskInvalid;
  return why;
}

Action fallback_action(const ShieldState& st, const ShieldParams& p, const MeasMsg& m,
                       const HealthEstimator& fdir) {
  (void)fdir;
  if (st.mode == Mode::Safe) return Action::Safe;
  if (m.valid && m.soc_pct < p.emergency_pct) return Action::Safe;
  return Action::Idle;
}

static Verdict decide_impl(ShieldState& st, const ShieldParams& p, const Proposal& prop, uint32_t step,
                           const MeasMsg& m, const Context& ctx, const HealthEstimator& fdir, bool shield_enabled);

Verdict decide(ShieldState& st, const ShieldParams& p, const Proposal& prop, uint32_t step,
               const MeasMsg& m, const Context& ctx, const HealthEstimator& fdir, bool shield_enabled) {
  Verdict v = decide_impl(st, p, prop, step, m, ctx, fdir, shield_enabled);
  st.last_action = v.action;
  st.last_task = v.task_id;
  return v;
}

static Verdict decide_impl(ShieldState& st, const ShieldParams& p, const Proposal& prop, uint32_t step,
                           const MeasMsg& m, const Context& ctx, const HealthEstimator& fdir, bool shield_enabled) {
  Verdict v;
  const bool fresh = prop.present && prop.step == step;
  if (!shield_enabled) {
    // Ablation: no independent supervisor. A proposal is executed unchecked; without one,
    // nothing new is commanded and the spacecraft keeps doing what it was doing.
    v.mode = st.mode;
    v.source = CommandSource::Unchecked;
    if (fresh) {
      v.action = prop.action;
      v.task_id = prop.task_id;
    } else {
      v.action = st.last_action;
      v.task_id = st.last_task;
      v.reasons = prop.present ? kRejStale : kRejNoProposal;
    }
    return v;
  }
  v.mode_changed = update_mode(st, p, m, ctx, fdir);
  v.mode = st.mode;
  st.steps_since_probe++;

  if (!fresh) {
    v.reasons = !st.planner_alive ? kRejPlannerDown : (prop.present ? kRejStale : kRejNoProposal);
    v.action = fallback_action(st, p, m, fdir);
    v.source = st.mode == Mode::Safe ? CommandSource::ShieldSafeMode : CommandSource::ShieldFallback;
    return v;
  }
  v.reasons = check_action(prop.action, prop.task_id, st, p, m, ctx, fdir);
  if (v.reasons == 0) {
    v.action = prop.action;
    v.task_id = prop.action == Action::Science ? prop.task_id : 0;
    v.source = CommandSource::CoreApproved;
    const HealthBelief& hb = fdir.belief();
    if ((prop.action == Action::Science && (hb.flags & kHfCamera)) ||
        (prop.action == Action::Downlink && (hb.flags & kHfRadio)))
      st.steps_since_probe = 0;  // this approval was a re-test probe
    return v;
  }
  v.action = fallback_action(st, p, m, fdir);
  v.source = st.mode == Mode::Safe ? CommandSource::ShieldSafeMode : CommandSource::ShieldOverride;
  return v;
}

}  // namespace eclipse
