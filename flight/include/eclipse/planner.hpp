// Eclipse Core mission planners.
//
//   C0 Static      — one timetable built at mission start from the uplinked predictions,
//                    followed blindly (like a stored command sequence from the ground).
//   C1 Reactive    — rules on the *current* state only ("battery above 25 %? do it").
//   C2 Predictive  — ECLIPSE-R: receding-horizon bounded beam search. At every step it
//                    simulates candidate action sequences over the next H minutes with
//                    the onboard model, discards sequences that break constraints, keeps
//                    the best W, and executes only the first action. Re-plans every step.
//                    It is an *anytime* algorithm: when its runtime budget expires it
//                    returns the best plan found so far (flagged as truncated).
#pragma once

#include <cstdint>
#include <functional>
#include <string>
#include <vector>

#include "eclipse/calibrator.hpp"
#include "eclipse/model.hpp"
#include "eclipse/protocol.hpp"

namespace eclipse {

struct PlannerInput {
  MeasMsg meas{};
  const Context* ctx = nullptr;
  ConfigMsg cfg = default_config();
  HealthBelief health{};
  double believed_temp_c = 20;
  const MarginCalibrator* calib = nullptr;  // used when cfg.margin_mode == 1
};

struct PlanNote {
  EventCode code;
  int32_t task_id;
  std::string text;
};

struct PlanOutput {
  Action action = Action::Idle;
  int32_t task_id = 0;
  PlanSummary summary{};
  std::vector<PlanNote> notes;  // e.g. "OBS-017 deferred: energy reserve"
};

class Planner {
 public:
  virtual ~Planner() = default;
  virtual PlanOutput plan(const PlannerInput& in) = 0;
  virtual void reset() {}
  // Called regularly during long computations: lets the heartbeat thread know the
  // planner is making progress (a hung planner stops calling it).
  std::function<void()> progress_hook;
};

class StaticPlanner final : public Planner {
 public:
  PlanOutput plan(const PlannerInput& in) override;
  void reset() override { built_for_ = 0; schedule_.clear(); }

 private:
  void build(const PlannerInput& in);
  uint32_t built_for_ = 0;  // context version the timetable was built for
  double t0_ = 0, dt_ = 60;
  std::vector<std::pair<Action, int32_t>> schedule_;
};

class ReactivePlanner final : public Planner {
 public:
  PlanOutput plan(const PlannerInput& in) override;
};

class PredictivePlanner final : public Planner {
 public:
  PlanOutput plan(const PlannerInput& in) override;
  void reset() override { last_action_ = Action::Idle; last_task_ = 0; }

 private:
  Action last_action_ = Action::Idle;
  int32_t last_task_ = 0;
};

// Value of one raw-equivalent megabyte delivered to the ground (planner's estimate).
constexpr double kValuePerRawMb = 0.4;
constexpr double kPowerSaveCost = 0.3;  // planner cost per minute spent in power-save (SAFE loads)

}  // namespace eclipse
