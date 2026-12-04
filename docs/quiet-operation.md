# Quiet worker operation

The Ubuntu baseline imports `tasks/quiet.yml`. `ansible/ubuntu/quiet.yml`
applies only this policy to existing workers. Unknown hardware keeps its policy.
The adapter validates all required CPU interfaces before any writes.

| Tested hardware                       | Policy                                                                             | Owner                       |
| ------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------- |
| MS-A2, Ryzen 9 9955HX, amd-pstate-epp | powersave governor, balance_power EPP, hardware minimum frequency, boost available | homelab-quiet-amd.service   |
| Mac14,13, M2 Max, apple-cpufreq       | schedutil on every frequency domain; original limits                               | homelab-quiet-apple.service |

These are boot-time oneshot services without polling. Hardware and the kernel
respond to work and return to idle automatically. Repeat provisioning repairs
runtime drift. AMD power-profiles-daemon is stopped, disabled and masked to
ensure a single owner; this also removes its desktop power-profile selector.
Existing TuneD, TLP, auto-cpufreq or system76-power ownership is refused. Apple
power-profiles-daemon has a placeholder driver on the tested hardware and does
not manage its frequency domains.

Thermal limits, boost maxima, CPU idle states, PCIe policy, networking, GPU and
fan control are unchanged. No packages, firmware tools, PPT overrides,
undervolts, fixed fan speeds or thermal-protection changes are introduced.

## Measurements and limits

The audited workers run Ubuntu 26.04.1. Both MS-A2s have AMI BIOS 1.03 and kernel
7.0.0-44. The Studio has U-Boot 2025.10-1 and Asahi kernel 7.3.0-1001.
Each round used 20 seconds of background activity, 40 seconds of GCC compilation
with up to 16 processes, and 30 seconds of recovery, sampling sensors every
second. This is a synthetic compilation benchmark, not an application build or
long thermal soak. Other developer jobs continued; these are not controlled
idle conditions.

| Worker        | Compile units/s before → after | Compile power before → after | Background busy % before → after |
| ------------- | ------------------------------ | ---------------------------- | -------------------------------- |
| MS-A2 A       | 26.12 → 26.20                  | 90.61 → 90.78 W CPU package  | 2.08 → 1.85                      |
| MS-A2 B       | 29.41 → 29.50                  | 90.80 → 90.53 W CPU package  | 1.18 → 1.27                      |
| M2 Max Studio | 32.69 → 32.75                  | 56.74 → 56.93 W SMC AC input | 1.70 → 0.33                      |

The table uses a repeated AMD comparison after background activity fell. Initial
AMD runs were confounded by changing VM and Bun/Node development activity; one
initial comparison suggested a 12.7% slowdown, which the repeat did not
reproduce. Both repeated AMD compile results differ by about +0.3%, and full-load
package power remains around 91 W. Background windows still have different CPU
activity and thermal histories, so small power differences cannot be attributed
to policy. AMD package power excludes peripherals and cannot be compared directly
with Studio AC input.

A rejected AMD power-saver trial disabled boost and reduced compilation to
14.45/16.42 units/s (43–45% slower), despite lowering package power to
28.68/33.28 W. It is not deployed.

Studio background AC input averaged 10.34 → 9.33 W with different CPU activity;
recovery averaged 10.10 W in both rounds. Both fans remained around 994–997 RPM.
Its exposed SMC temperature is **NAND**, not CPU temperature; CPU headroom and
throttling cannot be established from it. AMD exposes no fan RPM or PWM.
With the retained policy, AMD peak Tctl was 94.9/87.9°C and peak CCD readings
were 98.2/97.2°C. Check the hotter worker's rack airflow and cooling condition.
**No acoustic improvement is claimed:** no sound meter was available.

AMD C3 and Apple CPU power-down idle states were already enabled, as was AMD
preferred-core scheduling. AMD NVMe APST already allowed 100 ms latency and
audio controllers already used runtime suspension. One SSD had recurring
correctable PCIe receiver errors before tuning, so aggressive ASPM and generic
peripheral autosuspend were not applied. Active VMs, coding sessions, desktop
sharing, Redis and safety monitors were preserved. No unnecessary workload was
established strongly enough to justify termination. The fanless macOS manager
retains its awake policy and its available proxy/monitoring containers.

## Manual firmware and physical work

The audited MS-A2s expose no supported writable firmware fan or platform-power
interface. In a maintenance window, press Delete at startup, then Setup, and
record the previous settings:

1. Advanced → Hardware Monitor → FAN Mode: **Quiet**. Keep CPU, system and
   SSD fan settings on **auto**, with no fixed PWM.
2. Advanced → AMD CBS → CPU Common Options: keep Global C-state Control and
   Core Performance Boost on **Auto**. Idle residency already confirms deep
   states work.
3. If load noise remains unacceptable, separately evaluate Advanced → ACPI
   setting → PowerLimit Setting → **Silent Mode**, or Advanced → AMD CBS →
   SMU Common Options → System Configuration → **55W**. These are alternative,
   unvalidated firmware experiments. Change one setting at a time, measure
   build performance and actual sound, and retain factory thermal/voltage limits.

These labels are documented for BIOS 1.02 in the
[MS-A2 menu reference](https://thedxt.ca/2025/07/minisforum-ms-a2-bios-options/).
The audited machines run 1.03: confirm labels locally. Fan hysteresis is not
exposed through the observed OS ABI or that reference; do not invent register
settings. Apple's SMC retains automatic fan control. Keep rack intake/exhaust
clear, prevent recirculation, inspect dust and check the hotter MS-A2's fan and
heatsink before reducing cooling. Sound improvements require measurement at
the listening position.

## Apply and rollback

From a homelab development checkout, using a normal SSH inventory:

```sh
ansible-playbook -i INVENTORY ansible/ubuntu/quiet.yml --check
ansible-playbook -i INVENTORY ansible/ubuntu/quiet.yml
ansible-playbook -i INVENTORY ansible/ubuntu/quiet-rollback.yml
```

Rollback removes enabled quiet units, restores AMD power-profiles-daemon with
its balanced profile, and restores Apple's previous ondemand governor. No
reboot is required. Also revert the baseline quiet-policy import to retain
rollback through future convergence. Select the released revision through the
fleet's normal package/pin workflow for new provisioning. Enabled units declare
boot persistence; a live reboot test must wait for active development to finish.

See the [kernel AMD EPP reference](https://docs.kernel.org/admin-guide/pm/amd-pstate.html)
for the supported hardware preference mechanism.

## Live acceptance checks

All three workers passed rollback followed by reapply, a second apply with zero
changes, and check mode with zero changes. Installed units passed
`systemd-analyze verify`; every CPU domain subsequently matched the declared
policy. SSH, Tailscale and Docker remained active and each T3 HTTP endpoint
returned 200. Concurrent TypeScript checks and the core/machines test suite
completed on all three workers (718 pass, 3 skip, 0 fail per worker). This does
not establish before/after application-build performance.

No kernel thermal-critical, thermal-shutdown or throttling messages appeared in
the inspected validation window. This is not proof that firmware never throttled:
the audited interfaces did not expose an adequate throttle counter. No reboot
or long-duration thermal soak was performed during active development. Acoustic
acceptance and controlled idle measurements remain outstanding.

After the concurrent development checks, a further 30-second background sample
recorded 2.03% busy / 16.81 W package on MS-A2 A, 1.16% / 13.98 W package on
MS-A2 B, and 1.01% / 9.96 W AC input on the Studio. This confirms return to low
activity in that sample, without establishing quieter sound. The synthetic
measurement can be reproduced explicitly with
`sudo python3 ansible/ubuntu/tests/quiet_measure.py`; it runs approximately
90 seconds and is never run by unit-test discovery. Do not run it to establish
idle power while unrelated jobs are active.
