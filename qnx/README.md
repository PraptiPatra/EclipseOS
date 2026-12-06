# Running EclipseOS on real QNX 8.0 (Windows laptop, no hardware needed)

This guide puts a real QNX 8.0 computer inside your laptop: a virtual machine (QEMU)
that boots the actual QNX microkernel. EclipseOS's flight software is cross-compiled
for it, copied onto it, and flown from the simulator running next to it.

```
 Windows laptop
 └── WSL2 (a real Linux inside Windows)
     ├── QNX SDP 8.0  (compiler qcc, mkqnximage, tools)
     ├── EclipseOS ground: simulator + experiments (Python)  ──TCP 7700──┐
     └── QEMU virtual machine: QNX 8.0 target                            │
         └── eclipse_launcher → gateway ◀──────────────────────────────┘
                              → Eclipse Shield (priority 50)
                              → Eclipse Core   (SCHED_SPORADIC 35/20)
```

Why WSL2: QNX documents QEMU targets on Linux hosts, and WSL2 is a full Linux kernel
with hardware virtualisation, so the QNX VM runs fast.

> These steps follow the QNX 8.0 documentation and the QNX blog post on using SDP 8.0
> with WSL2. QNX's menus and versions change. If a step looks different on your screen,
> tell Claude what you see.

## 1. Free QNX licence (10 minutes, in a browser)

1. Create a myQNX account at qnx.com.
2. Request the free **QNX Everywhere** non-commercial licence for QNX SDP 8.0. It is
   intended for students and hobby projects. You receive a **licence key**.

## 2. WSL2 with Ubuntu (Windows PowerShell, as administrator)

```powershell
wsl --install -d Ubuntu-24.04
```

Restart when asked. Open "Ubuntu" from the Start menu and create a Linux user.
Everything from here on is typed in that Ubuntu window.

```bash
sudo apt update && sudo apt install -y build-essential cmake git python3-venv openssh-client \
     qemu-system-x86 bridge-utils net-tools libvirt-clients libvirt-daemon-system
```

```bash
sudo usermod -aG kvm,libvirt "$USER"
```

Close and reopen the Ubuntu window. Check that hardware virtualisation reaches WSL. You
should see `/dev/kvm`:

```bash
ls -l /dev/kvm
```

If it is missing, QEMU still works, but it emulates the CPU in software and is about 10–50×
slower. In that case, enable "Virtual Machine Platform" in Windows Features and enable
virtualisation in the BIOS.

## 3. Install QNX SDP 8.0 inside WSL

1. Log in at qnx.com and download **QNX Software Center for Linux Hosts**
   (`qnx-setup-<version>-linux.run`) into your Windows Downloads folder.
2. In Ubuntu, replace `<you>` with your Windows user name:

```bash
cd ~ && cp /mnt/c/Users/<you>/Downloads/qnx-setup-*-linux.run . && chmod +x qnx-setup-*-linux.run && ./qnx-setup-*-linux.run
```

3. Add the licence and install SDP 8.0. `read -s` keeps your password out of the shell
   history:

```bash
read -p "myQNX user: " QNX_USER; read -s -p "myQNX password: " QNX_PASS; echo; read -p "licence key: " QNX_KEY
```

```bash
~/qnx/qnxsoftwarecenter/qnxsoftwarecenter_clt -myqnx.user "$QNX_USER" -myqnx.password "$QNX_PASS" -addLicenseKey "$QNX_KEY"
```

```bash
~/qnx/qnxsoftwarecenter/qnxsoftwarecenter_clt -myqnx.user "$QNX_USER" -myqnx.password "$QNX_PASS" -cleanInstall -mirrorBaseline qnx800 -installBaseline com.qnx.qnx800 -destination ~/qnx800
```

4. Check it. `cc: no files to process` means the install is good:

```bash
source ~/qnx800/qnxsdp-env.sh && qcc
```

## 4. EclipseOS inside WSL

Clone into the Linux home folder, not `/mnt/c`, which is much slower:

```bash
cd ~ && git clone https://github.com/PraptiPatra/EclipseOS.git && cd EclipseOS
```

```bash
python3 -m venv .venv && . .venv/bin/activate && pip install -e "ground[test]"
```

## 5. Build, boot, deploy, test (one command)

```bash
qnx/eclipse.sh all
```

This runs five steps:

| Step | What happens |
|---|---|
| `build` | Cross-compiles all flight programs with `q++` for x86_64 QNX |
| `vm` | `mkqnximage --type=qemu` builds a QNX 8.0 disk image and boots it headless |
| `deploy` | Copies the programs to `/data/eclipse/bin` on the target (ssh key login) |
| `test` | Runs the flight test suites **on QNX**: native `MsgSend`/`MsgReceive`, Shield, planner, process tests |
| `info` | Prints the QNX version, CPU count and the message sizes |

You can also run the steps one at a time, for example `qnx/eclipse.sh test`.

## 6. Fly and measure on QNX

Fly one mission with the real QNX flight computer in the loop:

```bash
qnx/eclipse.sh fly --scenario software_faults --controller predictive --seeds 1
```

Run the deadline benchmark (about 15 minutes). It writes `results/timing/qnx.json`,
`docs/TIMING.md` and the Linux-vs-QNX chart:

```bash
qnx/eclipse.sh timing
```

Record a kernel trace, which shows every thread switch and every Shield decision
timestamped by the kernel:

```bash
qnx/eclipse.sh trace 20
```

Run the full experiment grid on QNX (one mission at a time, so it takes several hours):

```bash
cd ground && python -m eclipse_lab.experiments --host "$(../qnx/eclipse.sh ip)" --out ../results/experiments/qnx --seeds 1-20
```

## 7. Send the results back

The simplest way is to commit and push the new files:

```bash
git add results/timing results/traces docs/TIMING.md && git commit -m "QNX timing results" && git push
```

Or connect this folder to Claude through Remote Control in the Claude desktop app
(Settings → Claude Code → Remote Control). Claude can then run these steps itself.

## If something goes wrong

| Symptom | Try |
|---|---|
| `qcc: command not found` | `source ~/qnx800/qnxsdp-env.sh` |
| `mkqnximage --getip` prints nothing | Find the IP on the VM console (`ifconfig`), then `export ECLIPSE_TARGET_IP=<ip>` |
| ssh asks for a password | The image's root password is `root`. Re-run `qnx/eclipse.sh vm` to install the key |
| Tests fail only on QNX | Paste the output to Claude: this is the first time the QNX-native code runs |
| Very slow VM | `/dev/kvm` is missing (see step 2) |
| `tracelogger: not found` | The default image may not include it: `scp $QNX_TARGET/x86_64/usr/sbin/tracelogger` to the target |
