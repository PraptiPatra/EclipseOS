// EclipseOS wire and IPC message definitions.
//
// Two kinds of messages live here:
//  1. Frames on the TCP link between Eclipse Twin (host) and eclipse_gateway (QNX).
//     They are mirrored byte-for-byte in ground/eclipse_link/protocol.py.
//  2. Messages exchanged between the onboard processes with QNX native message
//     passing (MsgSend/MsgReceive/MsgReply) or, on Linux, the POSIX fallback.
//
// All structs are packed and little-endian (x86_64 and AArch64 are both LE).
#pragma once

#include <cstddef>
#include <cstdint>

namespace eclipse {

constexpr uint32_t kMagic = 0x504C4345;  // "ECLP" in little-endian byte order
constexpr uint16_t kProtocolVersion = 1;
constexpr int kMaxTasks = 64;
constexpr int kMaxWindows = 48;
constexpr int kMaxHorizon = 64;

enum class Action : uint8_t { Idle = 0, Science = 1, Process = 2, Downlink = 3, Safe = 4 };
constexpr int kNumActions = 5;
const char* action_name(Action a);

enum class Controller : uint8_t { Static = 0, Reactive = 1, Predictive = 2 };
const char* controller_name(Controller c);

// Who decided the command that was executed.
enum class CommandSource : uint8_t {
  CoreApproved = 0,    // planner proposal, approved by Shield
  ShieldFallback = 1,  // no valid/fresh proposal in time: conservative fallback
  ShieldOverride = 2,  // proposal rejected by a safety rule: Shield substituted
  ShieldSafeMode = 3,  // Shield's mode machine is in SAFE
  Unchecked = 4,       // Shield disabled (ablation experiment)
};

// Shield operating modes (finite-state machine).
enum class Mode : uint8_t { Nominal = 0, Degraded = 1, Safe = 2, Recovery = 3 };
const char* mode_name(Mode m);

// Why Shield rejected a proposal (bitmask).
enum RejectReason : uint32_t {
  kRejStale = 1u << 0,          // proposal is for an old step or arrived late
  kRejEnergy = 1u << 1,         // would endanger the emergency energy reserve
  kRejThermal = 1u << 2,        // predicted temperature outside limits
  kRejStorage = 1u << 3,        // not enough free storage
  kRejPayloadHealth = 1u << 4,  // camera / radio believed failed
  kRejMode = 1u << 5,           // current mode does not allow the action
  kRejInvalidMeas = 1u << 6,    // measurements stale or invalid
  kRejTaskInvalid = 1u << 7,    // task unknown, finished, outside window, or dark
  kRejNoContact = 1u << 8,      // downlink outside any predicted contact
  kRejPlannerDown = 1u << 9,    // heartbeat lost
  kRejNoProposal = 1u << 10,    // no proposal before the decision deadline
};

// Health beliefs inferred onboard (bitmask) — FDIR output, never ground truth.
enum HealthFlag : uint32_t {
  kHfSolarLow = 1u << 0,
  kHfBatteryFade = 1u << 1,
  kHfTempSensor = 1u << 2,
  kHfRadio = 1u << 3,
  kHfCamera = 1u << 4,
  kHfSensorDropout = 1u << 5,
  kHfHeaterStuck = 1u << 6,
};

#pragma pack(push, 1)

// ---------------------------------------------------------------- TCP frames
enum class FrameType : uint16_t {
  Hello = 1,     // gw -> twin
  Context = 2,   // twin -> gw : predictions + spacecraft parameters (uplink)
  Meas = 3,      // twin -> gw : sensor measurements for one control step
  Cmd = 4,       // gw -> twin : the validated command for that step
  Fault = 5,     // twin -> gw : flight-software fault injection
  Config = 6,    // twin -> gw : controller selection and tuning
  Runtime = 7,   // gw -> twin : measured timing statistics
  Reset = 8,     // twin -> gw : start a new mission
  Event = 9,     // gw -> twin : human-readable decision log entry
};

struct FrameHeader {
  uint32_t magic;
  uint16_t type;
  uint16_t version;
  uint32_t length;  // payload bytes following the header
};

struct Hello {
  char software[32];
  uint8_t on_qnx;      // 1 when built for QNX (native IPC), 0 = POSIX fallback
  uint8_t pad[3];
  uint32_t pid;
};

struct TaskSpec {
  int32_t id;
  int32_t needs_sunlight;
  double release_s, deadline_s, duration_s, power_w, data_mb, utility;
};

struct Window {
  double start_s, end_s;
};

struct ContextMsg {
  uint32_t version;
  uint16_t n_tasks, n_eclipses, n_contacts, pad;
  double period_s, control_period_s, mission_end_s;
  // electrical
  double battery_capacity_wh, solar_max_w, eta_charge, eta_discharge, max_charge_w;
  double load_essential_w, load_safe_w, load_camera_w, load_radio_w, load_processing_w, load_heater_w;
  // storage
  double storage_capacity_mb, downlink_mb_per_min, processing_mb_per_min, compression_ratio;
  // thermal (lumped planning model)
  double heat_capacity_j_k, emissivity, radiator_area_m2, absorptivity, sun_area_m2, earth_area_m2;
  double temp_min_c, temp_max_c, heater_on_below_c, radio_heat_fraction, orbit_radius_m;
  TaskSpec tasks[kMaxTasks];
  Window eclipses[kMaxWindows];
  Window contacts[kMaxWindows];
};

struct MeasMsg {
  uint32_t step;
  uint8_t valid, link_up, heater_on, brownout;
  double t, soc_pct, solar_w, load_w, temp_c;
  double storage_used_mb, raw_mb, processed_mb, sun_sensor, task_progress_s;
  int32_t active_task_id;
  int32_t pad;
  uint64_t done_mask, lost_mask;
};

struct ConfigMsg {
  uint8_t controller;      // Controller
  uint8_t shield_enabled;  // 0 = ablation: commands are not checked
  uint8_t margin_mode;     // 0 = fixed solar margin, 1 = adaptive (hindcast-calibrated)
  uint8_t pad;
  uint32_t beam_width;
  uint32_t horizon_steps;
  uint32_t pad2;
  double solar_margin;          // planner assumes solar output (1 - margin) * forecast
  double temp_margin_c;         // planner keeps T <= T_max - margin
  double reserve_pct;           // planning reserve (25 %)
  double emergency_pct;         // Shield emergency threshold (15 %)
  double plan_budget_ms;        // runtime budget for one planning cycle
  double shield_deadline_ms;    // Shield must decide within this after a snapshot
  double heartbeat_period_ms;
  double heartbeat_timeout_ms;
  double lambda_energy, lambda_risk, lambda_switch;
};

enum class FlightFault : uint32_t { PlannerCrash = 1, PlannerHang = 2, CpuOverload = 3, ClearOverload = 4 };

struct FaultMsg {
  uint32_t kind;     // FlightFault
  uint32_t pad;
  double magnitude;  // CpuOverload: number of busy threads
  double duration_s; // runtime seconds; 0 = until cleared
};

struct PlanSummary {
  double compute_ms;
  double score;
  uint32_t expansions;
  uint16_t depth;
  uint8_t truncated;   // ran out of runtime budget (anytime result)
  uint8_t n_pred;
  float pred_soc[kMaxHorizon];
  float pred_temp[kMaxHorizon];
  uint8_t plan_action[kMaxHorizon];
  int16_t plan_task[kMaxHorizon];
  float margin_lead[4];  // adaptive SOC margin (%) at 5/15/30/60 min ahead (0 when fixed)
  float bias_lead[4];    // mean hindcast error (%) at those leads: + model pessimistic, - optimistic
};

struct CmdMsg {
  uint32_t step;
  uint8_t action;        // Action
  uint8_t source;        // CommandSource
  uint8_t mode;          // Mode
  uint8_t planner_alive;
  int32_t task_id;
  uint32_t reject_reasons;
  uint32_t health_flags;
  uint8_t proposed_action;
  uint8_t controller;
  uint16_t pad;
  int32_t proposed_task_id;
  double solar_factor_est, battery_factor_est;
  double shield_latency_ms;  // snapshot ready -> command issued
  double e2e_ms;             // gateway received measurement -> command sent
  double heartbeat_age_ms;   // time since Core's last heartbeat, at decision time
  double heartbeat_interval_ms;  // last measured interval between heartbeats
  PlanSummary plan;
};

struct LatencySummary {
  uint32_t count, misses;
  double mean_ms, p50_ms, p95_ms, p99_ms, max_ms;
};

struct RuntimeMsg {
  uint8_t on_qnx, overload_active, planner_alive, pad;
  uint32_t core_restarts, core_pid, shield_pid, gateway_pid;
  int32_t prio_core, prio_shield, prio_gateway, prio_load;
  double heartbeat_age_ms;
  LatencySummary plan, shield, e2e, heartbeat;
};

enum class EventCode : uint16_t {
  Info = 0, TaskScheduled = 1, TaskDeferred = 2, Replanned = 3, FaultDetected = 4,
  ShieldReject = 5, ModeChange = 6, PlannerDown = 7, PlannerUp = 8, Fallback = 9,
};

struct EventMsg {
  uint32_t step;
  uint16_t code;     // EventCode
  uint8_t source;    // 0 core, 1 shield, 2 gateway, 3 launcher
  uint8_t pad;
  int32_t task_id;
  char text[116];
};

// ---------------------------------------------------------------- onboard IPC
// QNX reserves message types 0.._IO_MAX (0x1FF) for system messages, so ours start above.
enum class IpcType : uint16_t {
  GetSnapshot = 0x400,  // core/shield -> gw, reply SnapshotReply (deferred until new step)
  GetContext = 0x401,   // core/shield -> gw, reply ContextMsg
  Proposal = 0x402,     // core -> shield, reply IpcAck
  Command = 0x403,      // shield -> gw, reply IpcAck
  Event = 0x404,        // any -> gw, reply IpcAck
  Status = 0x405,       // launcher -> gw, reply IpcAck
};

struct IpcHeader {
  uint16_t type;
  uint16_t subtype;
  uint32_t sender_pid;
};

struct GetSnapshotReq {
  IpcHeader hdr;
  uint32_t last_step;   // reply as soon as a snapshot newer than this exists
  uint32_t wait;        // 0 = reply immediately with whatever is current
};

struct SnapshotReply {
  uint32_t context_version;
  uint32_t mission_id;  // changes on Reset
  MeasMsg meas;
  ConfigMsg cfg;
  double gw_receive_mono_ns;  // when the gateway received the measurement
  uint8_t last_action;        // the command actually executed during the last step
  uint8_t pad[3];
  int32_t last_task_id;
};

struct GetContextReq {
  IpcHeader hdr;
};

struct ProposalMsg {
  IpcHeader hdr;
  uint32_t step;
  uint32_t mission_id;
  uint8_t action;
  uint8_t controller;
  uint16_t pad;
  int32_t task_id;
  uint32_t health_flags;
  double solar_factor_est, battery_factor_est;
  PlanSummary plan;
};

struct CommandIpc {
  IpcHeader hdr;
  CmdMsg cmd;
};

struct EventIpc {
  IpcHeader hdr;
  EventMsg ev;
};

struct StatusIpc {
  IpcHeader hdr;
  uint32_t core_restarts;
  uint32_t core_pid;
  uint8_t overload_active;
  uint8_t pad[3];
  int32_t prio_load;
};

struct IpcAck {
  int32_t status;
};

#pragma pack(pop)

// Pulse codes (QNX: _PULSE_CODE_MINAVAIL..MAXAVAIL is 0..127).
enum PulseCode : int8_t {
  kPulseHeartbeat = 1,      // core -> shield, value = loop counter
  kPulseSnapshotReady = 2,  // gw -> shield, value = step
  kPulseRestartCore = 3,    // shield -> launcher
  kPulseInjectCrash = 4,    // gw -> core
  kPulseInjectHang = 5,     // gw -> core
  kPulseOverloadOn = 6,     // gw -> launcher, value = threads
  kPulseOverloadOff = 7,    // gw -> launcher
  kPulseShutdown = 8,
};

// Names under /dev/name/local/ (QNX) or /tmp/eclipseos/ (POSIX fallback).
constexpr const char* kNameGateway = "eclipse_gateway";
constexpr const char* kNameShield = "eclipse_shield";
constexpr const char* kNameCore = "eclipse_core";
constexpr const char* kNameLauncher = "eclipse_launcher";

ConfigMsg default_config();

}  // namespace eclipse
