#!/usr/bin/env bash
# EclipseOS on QNX SDP 8.0: build, make a QEMU target, deploy, test, trace.
# Run inside WSL2 Ubuntu (or any Linux host) after installing QNX SDP 8.0.
#
#   qnx/eclipse.sh build             cross-compile the flight software for x86_64 QNX
#   qnx/eclipse.sh vm                create and boot a QEMU QNX 8.0 target (mkqnximage)
#   qnx/eclipse.sh ip                print the target's IP address
#   qnx/eclipse.sh deploy            copy the binaries to the target (/data/eclipse/bin)
#   qnx/eclipse.sh test              run the flight unit/process tests on the target
#   qnx/eclipse.sh check             build + (boot if needed) + deploy + test + info, diagnosing failures
#   qnx/eclipse.sh info              show what the target is (uname, CPUs, sporadic support)
#   qnx/eclipse.sh start | stop      start/stop the flight stack on the target
#   qnx/eclipse.sh fly [args]        fly a mission from this host against the target
#   qnx/eclipse.sh timing            run the deadline benchmark on the target
#   qnx/eclipse.sh timing-guard20    rebuild, then re-run the overload conditions (20 ms guard)
#   qnx/eclipse.sh trace [secs]      record a kernel event trace during a mission
#   qnx/eclipse.sh devfs             live demo of /dev/eclipse (status, events, fault injection)
#   qnx/eclipse.sh codelab           run the codelab's /dev/counter example on the target
#   qnx/eclipse.sh demo              codelab + devfs
#   qnx/eclipse.sh vm-start          boot the existing target again (no rebuild)
#   qnx/eclipse.sh vm-stop           shut the target down
#   qnx/eclipse.sh live              Custom Run: fly the demo's missions on the target, live (port 8765)
#   qnx/eclipse.sh live-record       record the Custom Run grid on the target for the hosted demo
#   qnx/eclipse.sh evidence          save proof of the QNX run to results/qnx/ (info, tests, pidin, restart, devfs)
#   qnx/eclipse.sh showcase          a paced, readable terminal tour of EclipseOS on QNX, for screen recording
#
# Environment: QNX_SDP (default ~/qnx800), ECLIPSE_VM_DIR (default ~/eclipse-qnx-vm),
#              ECLIPSE_ARCH (x86_64 | aarch64le, default x86_64), ECLIPSE_TARGET_IP (skip lookup).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname "$HERE")"
QNX_SDP="${QNX_SDP:-$HOME/qnx800}"
VM_DIR="${ECLIPSE_VM_DIR:-$HOME/eclipse-qnx-vm}"
ARCH="${ECLIPSE_ARCH:-x86_64}"
BUILD="$REPO/flight/build-qnx-$ARCH"
STAGE="$REPO/qnx/stage/$ARCH"
BINDIR=/data/eclipse/bin
KEY="$HOME/.ssh/eclipse_qnx"
SSH_OPTS=(-i "$KEY" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$VM_DIR/known_hosts"
          -o ConnectTimeout=10 -o BatchMode=yes)
PY="${ECLIPSE_PYTHON:-$REPO/.venv/bin/python}"

say() { printf '\033[1;36m[eclipse-qnx]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[eclipse-qnx] %s\033[0m\n' "$*" >&2; exit 1; }

sdp_env() {
  if [[ -z "${QNX_TARGET:-}" ]]; then
    [[ -f "$QNX_SDP/qnxsdp-env.sh" ]] || die "QNX SDP not found at $QNX_SDP (set QNX_SDP=...)"
    # shellcheck disable=SC1091
    source "$QNX_SDP/qnxsdp-env.sh" >/dev/null
  fi
}

vm_running() {
  local pidf="$VM_DIR/output/qemu.pid"
  [[ -f "$pidf" ]] && kill -0 "$(cat "$pidf")" 2>/dev/null
}

target_ip() {
  if [[ -n "${ECLIPSE_TARGET_IP:-}" ]]; then echo "$ECLIPSE_TARGET_IP"; return; fi
  [[ -d "$VM_DIR" ]] || die "no VM yet: run '$0 vm' first"
  vm_running || die "the QNX VM is not running: start it with '$0 vm-start'"
  local cache="$VM_DIR/target_ip" ip=""
  if [[ -f "$cache" ]]; then
    ip=$(cat "$cache")
    if ssh "${SSH_OPTS[@]}" -o ConnectTimeout=3 "root@$ip" true 2>/dev/null; then echo "$ip"; return; fi
  fi
  sdp_env
  ip=$( (cd "$VM_DIR" && mkqnximage --getip 2>/dev/null) | tail -n1 | tr -d '[:space:]')
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "VM is running but its IP was not found; look at '$VM_DIR/output/qemu.out' or set ECLIPSE_TARGET_IP"
  echo "$ip" > "$cache"
  echo "$ip"
}

on_target() { ssh "${SSH_OPTS[@]}" "root@$(target_ip)" "$@"; }

cmd_build() {
  sdp_env
  say "cross-compiling for QNX $ARCH with $(command -v q++)"
  cmake -S "$REPO/flight" -B "$BUILD" -DCMAKE_TOOLCHAIN_FILE="$REPO/flight/cmake/qnx-$ARCH.cmake" \
        -DCMAKE_BUILD_TYPE=RelWithDebInfo
  cmake --build "$BUILD" -j"$(nproc)"
  cmake --install "$BUILD" --prefix "$STAGE"
  say "binaries staged in $STAGE/bin:"
  ls -1 "$STAGE/bin"
}

boot_vm() {
  sdp_env
  cd "$VM_DIR"
  if vm_running; then say "VM already running"; else
    say "booting the QNX VM headless"
    rm -f "$VM_DIR/target_ip"
    # own session: a Ctrl+C in this terminal later must not kill the VM
    setsid mkqnximage --run=-h < /dev/null
  fi
  say "waiting for the target to come up"
  for _ in $(seq 1 60); do
    ip=$(mkqnximage --getip 2>/dev/null | tail -n1 | tr -d '[:space:]') || true
    if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && ssh "${SSH_OPTS[@]}" "root@$ip" true 2>/dev/null; then
      echo "$ip" > "$VM_DIR/target_ip"
      say "target is up at $ip"; return 0
    fi
    sleep 5
  done
  die "target did not answer on ssh; see '$VM_DIR/output/qemu.out' (the VM console)"
}

cmd_vm() {
  sdp_env
  [[ -f "$KEY" ]] || { say "creating ssh key $KEY"; ssh-keygen -q -t ed25519 -N '' -f "$KEY"; }
  mkdir -p "$VM_DIR"
  if vm_running; then (cd "$VM_DIR" && mkqnximage --stop) || true; fi
  cd "$VM_DIR"
  say "building a QEMU QNX 8.0 image in $VM_DIR (first time takes a few minutes)"
  # --ssh-ident lets root log in with our key (default image users: root/root, qnxuser/qnxuser)
  mkqnximage --type=qemu --arch="$ARCH" --hostname=eclipse --ssh-ident="$KEY.pub" --build
  boot_vm
}

cmd_deploy() {
  [[ -d "$STAGE/bin" ]] || die "nothing to deploy: run '$0 build' first"
  local ip; ip=$(target_ip)
  say "copying $(ls "$STAGE/bin" | wc -l) binaries to root@$ip:$BINDIR"
  # programs still running on the target cannot be overwritten: stop them, then replace
  kill_leftovers
  on_target "mkdir -p $BINDIR && rm -f $BINDIR/*"
  scp "${SSH_OPTS[@]}" -q "$STAGE"/bin/* "root@$ip:$BINDIR/"
  on_target "chmod 755 $BINDIR/*"
}

kill_leftovers() {
  # A test or stack left running (e.g. after Ctrl+C) still owns its QNX service names and
  # would make the next run fail; clear everything EclipseOS first.
  on_target "for n in test_ipc test_shield test_planner test_devfs test_shield_process test_core_process counter_resmgr \
             eclipse_launcher eclipse_core eclipse_shield eclipse_gateway eclipse_load; do \
             slay -f -Q -s KILL \$n 2>/dev/null; done; \
             rm -f /var/dumps/*.core /tmp/*.core /data/home/root/*.core \$HOME/*.core; true"
}

diagnose() {
  local test="$1" ip; ip=$(target_ip)
  say "collecting diagnostics for $test"
  echo "----- process/thread states on the target (pidin) -----"
  on_target "pidin | grep -E 'eclipse|test_|dumper'" || true
  echo "----- crash dumps on the target -----"
  local dumps; dumps=$(on_target "ls /var/dumps/*.core /tmp/*.core /data/home/root/*.core \$HOME/*.core 2>/dev/null | sort -u" || true)
  echo "${dumps:-none}"
  local d
  for d in $dumps; do
    local name; name=$(basename "$d" .core)
    scp "${SSH_OPTS[@]}" -q "root@$ip:$d" "/tmp/$name.core" || continue
    echo "----- backtrace of $name -----"
    sdp_env
    ntox86_64-gdb -batch -ex "thread apply all bt 20" "$BUILD/$name" "/tmp/$name.core" 2>&1 | grep -v "^warning" | head -n 80
  done
  echo "----- last lines of $test's log -----"
  on_target "tail -n 40 /tmp/$test.log" || true
}

cmd_test() {
  say "running the flight tests on the QNX target"
  kill_leftovers
  local t args rc failed=0
  for t in test_ipc test_shield test_planner test_devfs test_shield_process test_core_process; do
    case "$t" in
      test_shield_process) args="./eclipse_shield" ;;
      test_core_process) args="./eclipse_core ./eclipse_shield" ;;
      *) args="" ;;
    esac
    echo "--- $t"
    # remote watchdog: no test may run longer than 150 s
    set +e
    # watchdog on this side: if a test hangs, the ssh session is cut after 150 s and the
    # leftovers are cleared below (a background timer on the target would keep ssh open)
    timeout 150 ssh "${SSH_OPTS[@]}" "root@$(target_ip)" \
      "cd $BINDIR && ./$t $args > /tmp/$t.log 2>&1; rc=\$?; tail -n 25 /tmp/$t.log; exit \$rc" < /dev/null
    rc=$?
    set -e
    if [[ $rc -ne 0 ]]; then
      echo "*** $t FAILED (exit $rc)"
      failed=1
      diagnose "$t"
      kill_leftovers
    fi
  done
  if [[ $failed -eq 0 ]]; then echo "ALL-QNX-TESTS-PASSED"; else
    say "some tests failed: see the output above"; return 1; fi
}

cmd_info() {
  on_target 'uname -a; echo "CPUs: $(pidin info | grep -c "^CPU")"; pidin info | head -n 6;
             echo; echo "wire sizes:"; '"$BINDIR"'/eclipse_layout'
}

cmd_start() {
  on_target "for n in eclipse_launcher eclipse_core eclipse_shield eclipse_gateway eclipse_load; do slay -f -Q \$n 2>/dev/null; done; \
             nohup $BINDIR/eclipse_launcher --bindir $BINDIR --port 7700 > /tmp/eclipse_stack.log 2>&1 < /dev/null &"
  sleep 2
  say "flight stack started on $(target_ip):7700 (log: /tmp/eclipse_stack.log on the target)"
  on_target "pidin -p eclipse_launcher -p eclipse_gateway -p eclipse_shield -p eclipse_core -F '%a %b %N %p %J %B' 2>/dev/null || true"
}

cmd_stop() {
  on_target "for n in eclipse_launcher eclipse_core eclipse_shield eclipse_gateway eclipse_load; do slay -f -Q \$n 2>/dev/null; done; true"
  say "flight stack stopped"
}

cmd_fly() {
  local ip; ip=$(target_ip)
  cd "$REPO/ground"
  "$PY" -m eclipse_link.fly --host "$ip" --port 7700 "$@"
}

# The twin reaches the gateway over TCP, i.e. through QNX's network stack (io-sock), whose
# threads run at priority 21 by default: below the injected load (30), so the overload would cut
# the link. On a spacecraft the comm link sits above background work, so put io-sock at 41
# (above load 30 and Core, below Shield 50). qnx.priority is documented as a startup tunable,
# so a live sysctl may be refused; slay -P re-prioritises the running process instead.
IOSOCK_PRIO=41
iosock_prios() {  # "prio count" pairs for io-sock's threads, most common first
  on_target "pidin" 2>/dev/null | awk '$3 ~ /io-sock/ {p=$4; gsub(/[^0-9]/,"",p); if (p!="") n[p]++}
    END {for (p in n) print p, n[p]}' | sort -k2,2nr
}
iosock_ok() {  # true when the most common io-sock thread priority is at least IOSOCK_PRIO
  local top; top=$(iosock_prios | head -1 | cut -d' ' -f1)
  [[ -n "$top" && "$top" -ge "$IOSOCK_PRIO" ]]
}
raise_iosock_priority() {
  say "io-sock thread priorities before: $(iosock_prios | awk '{printf "%s (x%s) ", $1, $2}')"
  iosock_ok && { say "io-sock already at priority >= $IOSOCK_PRIO"; return 0; }
  local how
  for how in "sysctl -w qnx.priority=$IOSOCK_PRIO" "sysctl qnx.priority=$IOSOCK_PRIO" \
             "slay -f -P ${IOSOCK_PRIO}r io-sock" "slay -P ${IOSOCK_PRIO}r io-sock"; do
    local out; out=$(on_target "$how" 2>&1) || true
    sleep 1
    if iosock_ok; then
      say "io-sock threads now at priority $IOSOCK_PRIO (via: $how)"
      say "io-sock thread priorities after: $(iosock_prios | awk '{printf "%s (x%s) ", $1, $2}')"
      return 0
    fi
    say "  tried '$how': not enough${out:+ ($(echo "$out" | tr '\n' ' ' | cut -c1-160))}"
  done
  say "io-sock thread priorities after: $(iosock_prios | awk '{printf "%s (x%s) ", $1, $2}')"
  on_target "pidin -p io-sock" 2>&1 | head -20 || true
  return 1
}

cmd_timing() {
  local ip; ip=$(target_ip)
  raise_iosock_priority || die "io-sock is still below the injected load, so the overload would cut the link and freeze the VM. Nothing was run. See the output above."
  cd "$REPO/ground"
  # TIMING_OUT / TIMING_CONDITIONS / TIMING_LABEL select a separate run, e.g. after a change
  "$PY" -m eclipse_lab.timing run --host "$ip" --out "$REPO/results/timing/${TIMING_OUT:-qnx}.json" \
        --seeds "${1:-1-5}" ${TIMING_CONDITIONS:+--conditions "$TIMING_CONDITIONS"} \
        ${TIMING_LABEL:+--label "$TIMING_LABEL"}
  local runs=("$REPO/results/timing/linux.json"); local f
  for f in "$REPO"/results/timing/qnx*.json; do runs+=("$f"); done
  "$PY" -m eclipse_lab.timing compare "${runs[@]}" --out "$REPO/results/timing" --report "$REPO/docs/TIMING.md"
  say "results (also in docs/TIMING.md):"
  grep '^| ' "$REPO/docs/TIMING.md"
}

cmd_trace() {
  local secs="${1:-20}" ip; ip=$(target_ip)
  local out="$REPO/results/traces"; mkdir -p "$out"
  say "recording $secs s of kernel events on the target while a software-fault mission flies"
  cmd_start >/dev/null
  # -n 0: unlimited buffers, -s: stop after N seconds, -f: output file
  on_target "rm -f /tmp/eclipse.kev; tracelogger -s $secs -f /tmp/eclipse.kev > /tmp/tracelogger.log 2>&1 &"
  sleep 1
  (cd "$REPO/ground" && timeout "$((secs + 5))" "$PY" -m eclipse_link.fly --host "$ip" --port 7700 \
       --scenario software_faults --controller predictive --seeds 1) || true
  sleep 2
  scp "${SSH_OPTS[@]}" -q "root@$ip:/tmp/eclipse.kev" "$out/eclipse.kev"
  on_target "traceprinter -f /tmp/eclipse.kev" > "$out/eclipse_trace.txt" || true
  cmd_stop >/dev/null
  say "trace: $out/eclipse.kev (open in Momentics System Profiler), text dump: $out/eclipse_trace.txt"
  "$PY" "$REPO/qnx/trace_summary.py" "$out/eclipse_trace.txt" || true
}

cmd_devfs() {
  # Live demo of the /dev/eclipse resource manager during a (slowed-down) mission.
  local ip; ip=$(target_ip)
  cmd_start >/dev/null
  say "flying a slowed-down mission in the background"
  (cd "$REPO/ground" && "$PY" -m eclipse_link.fly --host "$ip" --port 7700 --scenario nominal \
       --controller predictive --seeds 1 --pace-ms 250 > /tmp/eclipse_devfs_fly.log 2>&1) &
  local fly=$!
  sleep 12
  say "ls -l /dev/eclipse   (files served by the gateway process)"
  on_target "ls -l /dev/eclipse/"
  say "cat /dev/eclipse/status"
  on_target "cat /dev/eclipse/status"
  say "echo hang > /dev/eclipse/fault   (inject a planner hang from the QNX shell)"
  on_target "echo hang > /dev/eclipse/fault"
  sleep 4
  say "cat /dev/eclipse/status   (Shield has taken over)"
  on_target "cat /dev/eclipse/status"
  say "cat /dev/eclipse/events"
  on_target "cat /dev/eclipse/events | tail -n 8"
  say "echo nonsense > /dev/eclipse/fault   (refused: EINVAL)"
  on_target "echo nonsense > /dev/eclipse/fault" || true
  kill "$fly" 2>/dev/null || true
  cmd_stop >/dev/null
}

cmd_codelab() {
  # The codelab's /dev/counter example, step by step on the target.
  say "./counter_resmgr &"
  on_target "cd $BINDIR && (nohup ./counter_resmgr > /tmp/counter.log 2>&1 < /dev/null &) ; sleep 1; cat /tmp/counter.log"
  for c in "ls -l /dev/counter" "cat /dev/counter" "echo 5 > /dev/counter" "echo 37 > /dev/counter" "cat /dev/counter"; do
    say "$c"; on_target "$c"
  done
  say "echo hello > /dev/counter   (refused: not a number)"
  on_target "echo hello > /dev/counter" || true
  on_target "slay -f counter_resmgr" >/dev/null 2>&1 || true
}

# The same flight software built for this Linux machine: Custom Run can fly it side by side with QNX.
linux_build() {
  local b="$REPO/flight/build-linux"
  ( env -u CC -u CXX -u CMAKE_TOOLCHAIN_FILE cmake -S "$REPO/flight" -B "$b" -DCMAKE_BUILD_TYPE=Release >/dev/null &&
    cmake --build "$b" -j"$(nproc)" >/dev/null ) || return 1
  echo "$b"
}

live_setup() {
  cmd_build >/dev/null
  vm_running || boot_vm
  cmd_deploy
  raise_iosock_priority || die "io-sock is still below the injected load, so a CPU-overload run would cut the link and freeze the VM. Nothing was started. See the output above."
  LIVE_IP=$(target_ip)
  LIVE_LINUX=$(linux_build) || { say "Linux build failed: Custom Run will offer QNX only"; LIVE_LINUX=""; }
}

cmd_live() {
  live_setup
  say "Custom Run is live: QNX at $LIVE_IP${LIVE_LINUX:+, and Linux on this computer}."
  say "Open the demo (cd ui && npm run dev), go to ANOMALY LAB > CUSTOM RUN. Ctrl+C here to stop."
  cd "$REPO/ground"
  "$PY" -m eclipse_link.live --qnx "$LIVE_IP" ${LIVE_LINUX:+--build "$LIVE_LINUX"} "$@"
}

cmd_live_record() {
  live_setup
  say "recording the Custom Run grid on QNX at $LIVE_IP (resumable: re-run to continue)"
  cd "$REPO/ground"
  "$PY" -m eclipse_link.live record --qnx "$LIVE_IP" ${LIVE_LINUX:+--build "$LIVE_LINUX"} --out "$REPO/ui/public/live" "$@"
  say "done. Publish them: cd $REPO && git add ui/public/live && git commit -m 'Custom Run: recorded QNX runs' && git push"
}

cmd_vm_stop() { sdp_env; (cd "$VM_DIR" && mkqnximage --stop); rm -f "$VM_DIR/target_ip"; say "target stopped"; }

# A crashed planner is restarted while Shield keeps running: shown with pidin before and after.
planner_restart() {
  cmd_start
  say "pidin before: the flight stack, its priorities and scheduling policies"
  on_target "pidin -p eclipse_launcher -p eclipse_gateway -p eclipse_shield -p eclipse_core -F '%a %b %N %p %J %B' 2>/dev/null || true"
  say "slay -s KILL eclipse_core   (crash the planner process)"
  on_target "slay -s KILL eclipse_core" || true
  sleep 3
  say "pidin after: eclipse_core has a new process id, eclipse_shield never stopped"
  on_target "pidin -p eclipse_launcher -p eclipse_gateway -p eclipse_shield -p eclipse_core -F '%a %b %N %p %J %B' 2>/dev/null || true"
  say "launcher log"
  on_target "tail -n 8 /tmp/eclipse_stack.log" || true
  cmd_stop >/dev/null
}

cmd_evidence() {
  # Everything a reviewer needs to see that EclipseOS really ran on QNX 8.0, saved in the repo.
  local out="$REPO/results/qnx"; mkdir -p "$out"
  vm_running || boot_vm
  say "saving QNX evidence to $out"
  { date -u; echo; cmd_info; } 2>&1 | tee "$out/target_info.txt"
  cmd_build 2>&1 | tail -n 5
  cmd_deploy
  cmd_test 2>&1 | tee "$out/flight_tests.log"
  planner_restart 2>&1 | tee "$out/planner_restart.txt"
  cmd_devfs 2>&1 | tee "$out/dev_eclipse.txt"
  cmd_codelab 2>&1 | tee "$out/codelab_counter.txt"
  if [[ -f "$REPO/results/traces/eclipse_trace.txt" ]]; then
    "$PY" "$REPO/qnx/trace_summary.py" "$REPO/results/traces/eclipse_trace.txt" > "$out/kernel_trace_summary.txt" 2>&1 || true
  fi
  sed 's/\x1b\[[0-9;]*m//g' -i "$out"/*.txt "$out"/*.log
  say "done: commit results/qnx/ so reviewers can read it"
}

cmd_showcase() {
  # Paced for a screen recording: big headings, pauses long enough to read.
  local pause="${SHOWCASE_PAUSE:-2.5}"
  step() { printf '\n\033[1;33m### %s\033[0m\n' "$*"; sleep 1; }
  clear || true
  vm_running || boot_vm
  step "This is a QNX 8.0 target (QEMU), not Linux"
  on_target 'uname -a; echo "CPUs: $(pidin info | grep -c "^CPU")"'; sleep "$pause"
  step "EclipseOS flight software: separate processes, Shield at priority 50, planner under SCHED_SPORADIC"
  cmd_start 2>&1 | grep -v '^\[' ; sleep "$pause"
  step "Crash the planner: slay -s KILL eclipse_core"
  on_target "slay -s KILL eclipse_core" || true; sleep 3
  step "Shield kept running; the launcher restarted the planner (new pid)"
  on_target "pidin -p eclipse_launcher -p eclipse_shield -p eclipse_core -F '%a %b %N %p %J %B' 2>/dev/null || true"; sleep "$pause"
  step "The flight computer is a file: cat /dev/eclipse/status (a QNX resource manager)"
  on_target "cat /dev/eclipse/status" || true; sleep "$pause"
  cmd_stop >/dev/null
  step "All flight test suites on the QNX target"
  cmd_test 2>&1 | grep -E '^--- |FAILED|ALL-QNX-TESTS-PASSED'
}

case "${1:-}" in
  build) cmd_build ;;
  vm) cmd_vm ;;
  vm-start) boot_vm ;;
  ip) target_ip ;;
  deploy) cmd_deploy ;;
  test) cmd_test ;;
  info) cmd_info ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  fly) shift; cmd_fly "$@" ;;
  timing) shift; cmd_timing "$@" ;;
  trace) shift; cmd_trace "$@" ;;
  timing-guard20) shift; cmd_build; vm_running || boot_vm; cmd_deploy; TIMING_OUT=qnx_guard20 TIMING_CONDITIONS=overload,overload_ns \
                  TIMING_LABEL="guard 20 ms" cmd_timing "$@" ;;
  vm-stop) cmd_vm_stop ;;
  live) shift; cmd_live "$@" ;;
  live-record) shift; cmd_live_record "$@" ;;
  devfs) cmd_devfs ;;
  evidence) cmd_evidence ;;
  showcase) cmd_showcase ;;
  codelab) cmd_codelab ;;
  demo) cmd_codelab; cmd_devfs ;;
  all) cmd_build; cmd_vm; cmd_deploy; cmd_test; cmd_info ;;
  check) cmd_build; vm_running || boot_vm; cmd_deploy; cmd_test; cmd_info ;;
  *) sed -n '2,27p' "$0"; exit 1 ;;
esac
