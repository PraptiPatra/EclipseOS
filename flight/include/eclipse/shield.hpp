// Eclipse Shield: independent runtime assurance for the mission planner.
//
// Shield receives the planner's proposal for the current control step and either
// approves it or substitutes a conservative command. It also owns the spacecraft
// mode machine:
//
//        any health flag / planner down              SOC < emergency, brownout,
//   NOMINAL ───────────────────────────▶ DEGRADED      or temperature out of limits
//      ▲  ◀─────────────────────────────    │  ──────────────────────────────▶ SAFE
//      │        all clear                    │                                  │
//      └──────────── RECOVERY ◀──────────────┴──── SOC ≥ recovery level, lit, ◀──┘
//                    (no science)                  temperature OK for N steps
//
// The rules are deliberately simple, short-horizon and explainable: Shield must be
// easy to trust, while the planner is free to be clever.
#pragma once

#include <cstdint>

#include "eclipse/fdir.hpp"
#include "eclipse/model.hpp"
#include "eclipse/protocol.hpp"

namespace eclipse {

struct ShieldParams {
  double emergency_pct = 15.0;     // never plan to go below this
  double recovery_pct = 30.0;      // leave SAFE above this (hysteresis)
  double temp_margin_c = 1.0;      // stricter than nothing, looser than the planner's 3 °C
  double suspect_temp_margin_c = 5.0;  // used when the temperature sensor is suspect
  int recovery_hold_steps = 3;     // SAFE → RECOVERY needs this many good steps
  int recovery_steps = 5;          // RECOVERY → NOMINAL after this many good steps
  int probe_interval_steps = 10;   // re-test a suspect radio/camera this often
  double control_period_s = 60.0;
};

struct ShieldState {
  Mode mode = Mode::Nominal;
  int good_steps = 0;           // consecutive steps meeting the exit condition of SAFE/RECOVERY
  int steps_since_probe = 0;
  bool planner_alive = true;
  Action last_action = Action::Idle;  // last command issued (held when Shield is disabled)
  int32_t last_task = 0;
};

struct Proposal {
  bool present = false;     // a proposal for this step arrived before the deadline
  uint32_t step = 0;
  Action action = Action::Idle;
  int32_t task_id = 0;
};

struct Verdict {
  Action action = Action::Idle;
  int32_t task_id = 0;
  CommandSource source = CommandSource::ShieldFallback;
  uint32_t reasons = 0;   // RejectReason bits explaining why the proposal was not used
  Mode mode = Mode::Nominal;
  bool mode_changed = false;
};

// Update the mode machine from the latest measurement and health beliefs.
// Returns true when the mode changed.
bool update_mode(ShieldState& st, const ShieldParams& p, const MeasMsg& m, const Context& ctx,
                 const HealthEstimator& fdir);

// Check one action against every safety rule. Returns the RejectReason bits (0 = safe).
uint32_t check_action(Action a, int32_t task_id, const ShieldState& st, const ShieldParams& p,
                      const MeasMsg& m, const Context& ctx, const HealthEstimator& fdir);

// The conservative command used when there is no acceptable proposal.
Action fallback_action(const ShieldState& st, const ShieldParams& p, const MeasMsg& m,
                       const HealthEstimator& fdir);

// Full decision for one control step.
Verdict decide(ShieldState& st, const ShieldParams& p, const Proposal& prop, uint32_t step,
               const MeasMsg& m, const Context& ctx, const HealthEstimator& fdir, bool shield_enabled);

}  // namespace eclipse
