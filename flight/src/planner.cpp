#include "eclipse/planner.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <unordered_map>

#include "eclipse/rt.hpp"

namespace eclipse {

namespace {

uint64_t bit(int32_t id) { return (id > 0 && id <= 64) ? (1ull << (id - 1)) : 0; }

bool finished(const MeasMsg& m, int32_t id) { return (m.done_mask | m.lost_mask) & bit(id); }

double progress_of(const MeasMsg& m, int32_t id) { return m.active_task_id == id ? m.task_progress_s : 0.0; }

bool lit_step(const Context& ctx, double t, double dt) { return !ctx.in_eclipse(t) && !ctx.in_eclipse(t + dt - 1.0); }

void fill_single(PlanSummary& s, Action a, int32_t task, double soc, double temp) {
  s.n_pred = 1;
  s.depth = 1;
  s.pred_soc[0] = static_cast<float>(soc);
  s.pred_temp[0] = static_cast<float>(temp);
  s.plan_action[0] = static_cast<uint8_t>(a);
  s.plan_task[0] = static_cast<int16_t>(task);
}

}  // namespace

// ============================================================== C0 static
void StaticPlanner::build(const PlannerInput& in) {
  const Context& ctx = *in.ctx;
  const ContextMsg& c = ctx.msg();
  dt_ = c.control_period_s;
  t0_ = in.meas.t;
  schedule_.clear();
  std::vector<double> sched_prog(c.n_tasks, 0.0);
  double raw = in.meas.raw_mb;
  for (double t = t0_; t < c.mission_end_s; t += dt_) {
    Action a = Action::Idle;
    int32_t task = 0;
    if (ctx.in_contact(t)) {
      a = Action::Downlink;
    } else {
      double best_u = -1;
      int best = -1;
      for (int i = 0; i < c.n_tasks; ++i) {
        const TaskSpec& ts = c.tasks[i];
        double remaining = ts.duration_s - sched_prog[i];
        if (remaining <= 0 || t < ts.release_s || t + remaining > ts.deadline_s) continue;
        if (ts.needs_sunlight && !lit_step(ctx, t, dt_)) continue;
        if (ts.utility > best_u) best_u = ts.utility, best = i;
      }
      if (best >= 0) {
        a = Action::Science;
        task = c.tasks[best].id;
        sched_prog[best] += dt_;
        raw += c.tasks[best].data_mb * dt_ / c.tasks[best].duration_s;
      } else if (raw > 1.0) {
        a = Action::Process;
        raw -= c.processing_mb_per_min * dt_ / 60.0;
      }
    }
    schedule_.emplace_back(a, task);
  }
  built_for_ = c.version;
}

PlanOutput StaticPlanner::plan(const PlannerInput& in) {
  int64_t t0 = rt::mono_ns();
  if (built_for_ != in.ctx->msg().version || schedule_.empty()) build(in);
  PlanOutput out;
  long k = std::lround((in.meas.t - t0_) / dt_);
  if (k >= 0 && k < static_cast<long>(schedule_.size())) {
    out.action = schedule_[k].first;
    out.task_id = schedule_[k].second;
  }
  fill_single(out.summary, out.action, out.task_id, in.meas.soc_pct, in.believed_temp_c);
  out.summary.compute_ms = rt::ms_since(t0);
  return out;
}

// ============================================================== C1 reactive
PlanOutput ReactivePlanner::plan(const PlannerInput& in) {
  int64_t t0 = rt::mono_ns();
  const Context& ctx = *in.ctx;
  const ContextMsg& c = ctx.msg();
  const MeasMsg& m = in.meas;
  PlanOutput out;
  if (m.soc_pct < in.cfg.emergency_pct) {
    out.action = Action::Safe;
  } else if (m.soc_pct >= in.cfg.reserve_pct) {
    if (ctx.in_contact(m.t) && m.storage_used_mb > 1.0 && in.health.usable(kHfRadio)) {
      out.action = Action::Downlink;
    } else {
      double best_u = -1;
      int32_t best = 0;
      if (m.sun_sensor > 0.5 && in.health.usable(kHfCamera)) {
        for (int i = 0; i < c.n_tasks; ++i) {
          const TaskSpec& ts = c.tasks[i];
          double remaining = ts.duration_s - progress_of(m, ts.id);
          if (finished(m, ts.id) || m.t < ts.release_s || m.t + remaining > ts.deadline_s) continue;
          if (m.storage_used_mb + ts.data_mb > c.storage_capacity_mb) continue;
          if (ts.utility > best_u) best_u = ts.utility, best = ts.id;
        }
      }
      if (best) {
        out.action = Action::Science;
        out.task_id = best;
      } else if (m.raw_mb > 1.0) {
        out.action = Action::Process;
      }
    }
  }
  fill_single(out.summary, out.action, out.task_id, m.soc_pct, in.believed_temp_c);
  out.summary.compute_ms = rt::ms_since(t0);
  return out;
}

// ============================================================== C2 predictive (ECLIPSE-R)
namespace {

enum Prune : uint8_t { kNone = 0, kPruneEnergy = 1, kPruneThermal = 2, kPruneStorage = 3 };

struct Node {
  ModelState s;
  std::array<float, kMaxTasks> prog;
  uint64_t done;
  double score;
  int parent;
  Action a;
  int16_t task;   // task id (0 = none)
  float soc_pct, temp_c;
  bool safe_lineage;  // follows the frugal baseline exactly: feasible by construction
};

const char* prune_text(uint8_t p) {
  switch (p) {
    case kPruneEnergy: return "energy reserve";
    case kPruneThermal: return "thermal limit";
    case kPruneStorage: return "storage full";
  }
  return "lower value than the selected plan";
}

}  // namespace

PlanOutput PredictivePlanner::plan(const PlannerInput& in) {
  const int64_t t_start = rt::mono_ns();
  const int64_t budget_ns = static_cast<int64_t>(in.cfg.plan_budget_ms * 1e6);
  const Context& ctx = *in.ctx;
  const ContextMsg& c = ctx.msg();
  const ConfigMsg& cfg = in.cfg;
  const MeasMsg& m = in.meas;
  const PowerThermalModel model(&ctx, in.health);
  const double dt = c.control_period_s;
  const double cap = model.capacity_wh();
  const int H = std::clamp<int>(static_cast<int>(cfg.horizon_steps), 1, kMaxHorizon);
  const int W = std::max<int>(1, static_cast<int>(cfg.beam_width));
  const bool radio_ok = in.health.usable(kHfRadio);
  const bool camera_ok = in.health.usable(kHfCamera);
  // Fixed mode: plan as if the Sun gave `solar_margin` less than forecast. Adaptive mode:
  // plan with the best-estimate model and keep an extra SOC margin learned from how wrong
  // that model has actually been at each look-ahead time (see calibrator.hpp).
  const bool adaptive = cfg.margin_mode == 1 && in.calib != nullptr;
  const double margin = adaptive ? 0.0 : cfg.solar_margin;
  std::vector<double> extra(H + 2, 0.0);
  if (adaptive)
    for (int d = 0; d <= H + 1; ++d) extra[d] = in.calib->margin_at(d);
  const double tmax = c.temp_max_c - cfg.temp_margin_c;

  // ---- root node from the measured state
  Node root{};
  root.s.t = m.t;
  root.s.energy_wh = std::clamp(m.soc_pct, 0.0, 100.0) / 100.0 * cap;
  root.s.temp_c = in.believed_temp_c;
  root.s.raw_mb = m.raw_mb;
  root.s.processed_mb = m.processed_mb;
  root.s.heater_on = m.heater_on;
  root.done = m.done_mask | m.lost_mask;
  for (int i = 0; i < c.n_tasks; ++i) root.prog[i] = static_cast<float>(progress_of(m, c.tasks[i].id));
  root.score = 0;
  root.parent = -1;
  root.a = last_action_;
  root.task = static_cast<int16_t>(last_task_);
  root.soc_pct = static_cast<float>(m.soc_pct);
  root.temp_c = static_cast<float>(root.s.temp_c);
  root.safe_lineage = true;

  // "Do nothing" baseline: the SOC the spacecraft would have at each future step if it
  // only ran essential loads. A plan may dip below the reserve only where this baseline
  // does too, i.e. discretionary activity may never cause or deepen a reserve violation,
  // even one that happens minutes later (e.g. after a radio pass, deep in eclipse).
  auto frugal = [&](double soc_pct, int depth) {
    return soc_pct < cfg.reserve_pct + 15.0 + extra[std::max(0, depth)] ? Action::Safe : Action::Idle;
  };
  std::vector<double> idle_soc(H + 1, 100.0);
  {
    ModelState b = root.s;
    idle_soc[0] = m.soc_pct;
    for (int d = 1; d <= H; ++d) {
      // Most frugal behaviour: power-save when energy is tight, idle otherwise.
      model.step(b, frugal(b.energy_wh / cap * 100.0, d - 1), dt, margin);
      idle_soc[d] = b.energy_wh / cap * 100.0;
    }
  }
  // Lowest baseline SOC from step j onward, until the battery would be full again (a full
  // battery erases any energy deficit). Lets us see *now* that a partial plan is doomed:
  // if idling from here would still breach the reserve later, the plan is pruned at once
  // instead of crowding viable plans out of the beam.
  std::vector<double> idle_min_ahead(H + 2, 100.0);
  for (int j = H; j >= 0; --j) {
    const double v = idle_soc[j] - extra[j];  // pessimistic (calibrated) baseline
    idle_min_ahead[j] = idle_soc[j] >= 99.5 ? v : std::min(v, idle_min_ahead[j + 1]);
  }

  std::vector<std::vector<Node>> levels;
  levels.reserve(H + 1);
  levels.push_back({root});
  std::vector<uint8_t> root_prune(c.n_tasks, kNone);
  std::vector<bool> root_candidate(c.n_tasks, false);
  uint32_t expansions = 0;
  bool truncated = false;

  std::vector<std::pair<Action, int>> cands;
  std::vector<std::pair<double, int>> opps;
  std::vector<Node> children;
  for (int d = 0; d < H; ++d) {
    if (progress_hook) progress_hook();
    if (d > 0 && rt::mono_ns() - t_start > budget_ns) {  // anytime: keep what we have
      truncated = true;
      break;
    }
    children.clear();
    const double discount = std::pow(0.99, d);
    const std::vector<Node>& cur = levels.back();
    for (int ni = 0; ni < static_cast<int>(cur.size()); ++ni) {
      const Node& n = cur[ni];
      const double t = n.s.t;
      cands.clear();
      cands.emplace_back(Action::Idle, -1);
      // Power-save (SAFE loads: 3 W instead of 5 W). Considered when energy is getting
      // tight; it is the only way to recover when even idling loses energy each orbit
      // (e.g. a badly degraded solar array).
      if (frugal(n.s.energy_wh / cap * 100.0, d) == Action::Safe) cands.emplace_back(Action::Safe, -1);
      if (n.s.raw_mb > 1.0) cands.emplace_back(Action::Process, -1);
      if (radio_ok && ctx.in_contact(t) && n.s.raw_mb + n.s.processed_mb > 1.0) cands.emplace_back(Action::Downlink, -1);
      if (camera_ok) {
        // up to three most valuable imaging opportunities open right now
        opps.clear();
        for (int i = 0; i < c.n_tasks; ++i) {
          const TaskSpec& ts = c.tasks[i];
          if (n.done & bit(ts.id)) continue;
          double remaining = ts.duration_s - n.prog[i];
          if (remaining <= 0 || t < ts.release_s || t + remaining > ts.deadline_s + 1e-6) continue;
          if (ts.needs_sunlight && !lit_step(ctx, t, dt)) continue;
          if (d == 0) root_candidate[i] = true;
          double u = ts.utility + (n.a == Action::Science && n.task == ts.id ? 1e3 : 0);  // finish what you started
          opps.emplace_back(u, i);
        }
        size_t keep = std::min<size_t>(3, opps.size());
        std::partial_sort(opps.begin(), opps.begin() + keep, opps.end(),
                          [](const auto& x, const auto& y) { return x.first > y.first; });
        for (size_t k = 0; k < keep; ++k) cands.emplace_back(Action::Science, opps[k].second);
      }

      for (auto [a, ti] : cands) {
        ++expansions;
        Node ch = n;
        ch.parent = ni;
        ch.a = a;
        ch.task = ti >= 0 ? static_cast<int16_t>(c.tasks[ti].id) : 0;
        ch.safe_lineage = n.safe_lineage && a == frugal(n.s.energy_wh / cap * 100.0, d);
        const double soc_before = ch.s.energy_wh / cap * 100.0;
        const double temp_before = ch.s.temp_c;
        const double raw_eq_before = ch.s.raw_mb + ch.s.processed_mb / c.compression_ratio;
        const double raw_before = ch.s.raw_mb;
        double rate = 0;
        if (a == Action::Science) rate = c.tasks[ti].data_mb / c.tasks[ti].duration_s;
        StepResult sr = model.step(ch.s, a, dt, margin, rate, ctx.in_contact(t));
        const double soc = ch.s.energy_wh / cap * 100.0;
        const bool discretionary = a != Action::Idle && a != Action::Safe;

        // ---- hard constraints
        uint8_t prune = kNone;
        const double deficit = idle_soc[d + 1] - soc;  // % below the do-nothing baseline
        const double soc_lo = soc - extra[d + 1];       // calibrated pessimistic SOC
        if (soc_lo < cfg.reserve_pct && deficit > 0.05) prune = kPruneEnergy;
        else if (deficit > 0.05 && idle_min_ahead[d + 1] - deficit < cfg.reserve_pct &&
                 idle_min_ahead[d + 1] >= cfg.reserve_pct)
          prune = kPruneEnergy;  // idling from here on would still breach the reserve later
        else if (discretionary && soc_lo < cfg.reserve_pct && soc < soc_before) prune = kPruneEnergy;
        else if (soc_lo < cfg.emergency_pct && a != Action::Idle) prune = kPruneEnergy;
        else if (sr.brownout && a != Action::Idle) prune = kPruneEnergy;
        else if (discretionary && ch.s.temp_c > tmax && ch.s.temp_c > temp_before) prune = kPruneThermal;
        else if (ch.s.raw_mb + ch.s.processed_mb > c.storage_capacity_mb) prune = kPruneStorage;
        if (ch.safe_lineage && (prune == kPruneEnergy)) prune = kNone;  // it *is* the baseline
        if (prune) {
          if (d == 0 && a == Action::Science) root_prune[ti] = prune;
          continue;
        }

        // ---- rewards and costs
        double gain = 0;
        if (a == Action::Science) {
          // Credit value as progress is made, so a half-finished observation is not
          // evicted from the beam by plans that earn small rewards every step. Credit
          // for tasks that can no longer finish is taken back at the horizon (below).
          const TaskSpec& ts = c.tasks[ti];
          double step_s = std::min<double>(dt, ts.duration_s - ch.prog[ti]);
          ch.prog[ti] += static_cast<float>(step_s);
          gain += ts.utility * step_s / ts.duration_s;
          if (ch.prog[ti] >= ts.duration_s - 1e-3) ch.done |= bit(ts.id);
        }
        double raw_eq_after = ch.s.raw_mb + ch.s.processed_mb / c.compression_ratio;
        if (a == Action::Downlink) gain += kValuePerRawMb * std::max(0.0, raw_eq_before - raw_eq_after);
        if (a == Action::Process) gain += 0.05 * std::max(0.0, raw_before - ch.s.raw_mb);
        double extra_wh = (sr.load_w - model.load_w(Action::Idle, ch.s.heater_on)) * dt / 3600.0;
        double cost = cfg.lambda_energy * std::max(0.0, extra_wh);
        if (a != n.a || ch.task != n.task) cost += cfg.lambda_switch;
        if (a == Action::Safe) cost += kPowerSaveCost;  // operational cost of power-save mode
        double x = std::max(0.0, (cfg.reserve_pct + 10.0 - soc_lo) / 10.0);
        cost += cfg.lambda_risk * 0.05 * x * x;
        ch.score = n.score + gain * discount - cost;  // prefer value sooner (it is less uncertain)
        ch.soc_pct = static_cast<float>(soc);
        ch.temp_c = static_cast<float>(ch.s.temp_c);
        children.push_back(ch);
      }
    }
    if (children.empty()) break;

    // ---- keep the best W distinct states
    std::sort(children.begin(), children.end(), [](const Node& x, const Node& y) { return x.score > y.score; });
    std::vector<Node> next;
    next.reserve(W);
    std::unordered_map<uint64_t, bool> seen;
    for (const Node& ch : children) {
      uint64_t key = static_cast<uint64_t>(std::lround(ch.s.energy_wh * 20)) * 1000003ull ^
                     static_cast<uint64_t>(std::lround(ch.s.raw_mb)) * 7919ull ^ ch.done * 31ull ^
                     (static_cast<uint64_t>(ch.a) << 56) ^ (static_cast<uint64_t>(ch.task) << 48);
      if (seen.count(key)) continue;
      seen[key] = true;
      next.push_back(ch);
      if (static_cast<int>(next.size()) >= W) break;
    }
    // Always keep the all-IDLE plan in the beam: it guarantees a feasible answer even if
    // every higher-scoring partial plan later turns out to violate a constraint.
    bool has_safe = std::any_of(next.begin(), next.end(), [](const Node& x) { return x.safe_lineage; });
    if (!has_safe)
      for (const Node& ch : children)
        if (ch.safe_lineage) {
          next.push_back(ch);
          break;
        }
    levels.push_back(std::move(next));
  }

  // ---- terminal value: partial progress, and energy to survive the eclipse after the horizon
  PlanOutput out;
  const std::vector<Node>& last = levels.back();
  int best = -1;
  double best_score = -1e18;
  for (int i = 0; i < static_cast<int>(last.size()); ++i) {
    const Node& n = last[i];
    double v = n.score;
    for (int k = 0; k < c.n_tasks; ++k) {
      const TaskSpec& ts = c.tasks[k];
      if ((n.done & bit(ts.id)) || n.prog[k] <= 0) continue;
      // credited but unfinished: keep the credit only if the task can still be completed
      if (n.s.t + (ts.duration_s - n.prog[k]) > ts.deadline_s)
        v -= ts.utility * (n.prog[k] - root.prog[k]) / ts.duration_s;
    }
    double sun_back = ctx.next_sunlight_s(n.s.t, c.period_s);
    double dark = 0;
    for (int e = 0; e < c.n_eclipses; ++e) {
      double s0 = std::max(c.eclipses[e].start_s, n.s.t), s1 = std::min(c.eclipses[e].end_s, sun_back);
      if (s1 > s0) dark += s1 - s0;
    }
    // essential load (plus the heater if it is believed stuck on) through the next eclipse
    double need = model.load_w(Action::Idle, (in.health.flags & kHfHeaterStuck) != 0) * dark / 3600.0 / c.eta_discharge;
    double shortfall = (cfg.reserve_pct + extra[H + 1]) / 100.0 * cap - (n.s.energy_wh - need);
    if (shortfall > 0) v -= 20.0 * shortfall;
    v += 0.5 * n.s.energy_wh;  // stored energy has some value
    if (v > best_score) best_score = v, best = i;
  }

  // ---- reconstruct the chosen sequence
  const int depth = static_cast<int>(levels.size()) - 1;
  PlanSummary& s = out.summary;
  if (depth >= 1 && best >= 0) {
    std::vector<const Node*> path(depth);
    int idx = best;
    for (int d = depth; d >= 1; --d) {
      path[d - 1] = &levels[d][idx];
      idx = levels[d][idx].parent;
    }
    out.action = path[0]->a;
    out.task_id = path[0]->task;
    s.n_pred = static_cast<uint8_t>(std::min(depth, kMaxHorizon));
    for (int d = 0; d < s.n_pred; ++d) {
      s.pred_soc[d] = path[d]->soc_pct;
      s.pred_temp[d] = path[d]->temp_c;
      s.plan_action[d] = static_cast<uint8_t>(path[d]->a);
      s.plan_task[d] = path[d]->task;
    }
  } else {
    out.action = m.soc_pct < cfg.emergency_pct ? Action::Safe : Action::Idle;
    fill_single(s, out.action, 0, m.soc_pct, in.believed_temp_c);
  }
  s.depth = static_cast<uint16_t>(depth);
  s.truncated = truncated;
  if (in.calib) {  // telemetry: how wrong the model has been, and the margin in use
    auto mg = in.calib->lead_margins();
    auto bs = in.calib->lead_means();
    for (int i = 0; i < 4; ++i) {
      s.margin_lead[i] = adaptive ? mg[i] : 0.0f;
      s.bias_lead[i] = bs[i];
    }
  }
  s.expansions = expansions;
  s.score = best_score;
  s.compute_ms = rt::ms_since(t_start);

  // ---- explain imaging opportunities that are open now but not taken
  for (int i = 0; i < c.n_tasks; ++i) {
    const TaskSpec& ts = c.tasks[i];
    bool open_now = (root_candidate[i] || root_prune[i]) && !(root.done & bit(ts.id));
    if (!open_now || (out.action == Action::Science && out.task_id == ts.id)) continue;
    char buf[96];
    std::snprintf(buf, sizeof buf, "OBS-%03d deferred: %s", ts.id, prune_text(root_prune[i]));
    out.notes.push_back({EventCode::TaskDeferred, ts.id, buf});
  }
  if (out.action == Action::Science) {
    char buf[96];
    std::snprintf(buf, sizeof buf, "OBS-%03d scheduled (plan depth %d%s)", out.task_id, depth, truncated ? ", truncated" : "");
    out.notes.push_back({EventCode::TaskScheduled, out.task_id, buf});
  }
  last_action_ = out.action;
  last_task_ = out.task_id;
  return out;
}

}  // namespace eclipse
