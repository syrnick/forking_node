'use strict';
// CPU available to this process tree, for dynamic scaling: how many cores the
// container may use (cgroup quota, CPU affinity) and how many of them are idle.
//
// Two views, and the smaller headroom wins:
// - the cgroup (v2 cpu.max + cpu.stat, or v1 cfs quota + cpuacct.usage): the
//   container's quota minus what it uses, so a container never scales past
//   its limit;
// - the host (/proc/stat, over the CPUs this process may run on): idle CPU,
//   so a worker isn't added when other processes or containers already use
//   the cores (steal counts as busy).
// Without a quota only the host view applies; without /proc (not Linux) both
// are null and the caller decides.

const { readFileSync } = require('fs');
const { availableParallelism } = require('os');

function read(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

// The cgroup's CPU limit in cores and a reader of its usage in seconds, or null.
function cgroup() {
  // v2: "max 100000" or "<quota> <period>"; usage_usec in cpu.stat.
  const max = read('/sys/fs/cgroup/cpu.max');
  if (max !== null) {
    const [quota, period] = max.trim().split(/\s+/);
    return {
      version: 2,
      limitCores: quota === 'max' ? null : Number(quota) / Number(period),
      usageSec: () => {
        const m = /^usage_usec (\d+)/m.exec(read('/sys/fs/cgroup/cpu.stat') || '');
        return m ? Number(m[1]) / 1e6 : null;
      },
    };
  }
  // v1: the cpu and cpuacct controllers, mounted together or apart.
  for (const dir of ['/sys/fs/cgroup/cpu,cpuacct', '/sys/fs/cgroup/cpu']) {
    const quota = read(`${dir}/cpu.cfs_quota_us`);
    if (quota === null) continue;
    const period = Number(read(`${dir}/cpu.cfs_period_us`));
    const acct = read('/sys/fs/cgroup/cpuacct/cpuacct.usage') !== null ?
      '/sys/fs/cgroup/cpuacct/cpuacct.usage' : `${dir}/cpuacct.usage`;
    return {
      version: 1,
      limitCores: Number(quota) > 0 && period > 0 ? Number(quota) / period : null,
      usageSec: () => {
        const v = read(acct);
        return v === null ? null : Number(v) / 1e9;
      },
    };
  }
  return null;
}

// The CPUs this process may run on (Cpus_allowed_list), or null.
function allowedCpus() {
  const m = /^Cpus_allowed_list:\s*(\S+)/m.exec(read('/proc/self/status') || '');
  if (!m) return null;
  const set = new Set();
  for (const part of m[1].split(',')) {
    const [a, b = a] = part.split('-').map(Number);
    for (let i = a; i <= b; i++) set.add(i);
  }
  return set;
}

// CPU times from /proc/stat over the allowed CPUs (a cpuset: only those
// count): { busy, total } in jiffies, and the number of CPUs summed.
function hostTimes(allowed) {
  const s = read('/proc/stat');
  if (s === null) return null;
  let busy = 0;
  let total = 0;
  let cpus = 0;
  for (const m of s.matchAll(/^cpu(\d+) (.*)$/gm)) {
    if (allowed && !allowed.has(Number(m[1]))) continue;
    // user nice system idle iowait irq softirq steal (guest time is in user).
    const f = m[2].trim().split(/\s+/).slice(0, 8).map(Number);
    const t = f.reduce((a, b) => a + b, 0);
    total += t;
    busy += t - f[3] - (f[4] || 0);
    cpus++;
  }
  return cpus ? { busy, total, cpus } : null;
}

// Returns sample(): { capacityCores, usedCores, headroomCores, hostIdleCores,
// cgroupUsedCores } over the time since the previous call (null fields when
// unknown). The first call only sets the baseline.
function createCpuSampler() {
  const cg = cgroup();
  const allowed = allowedCpus();
  const cpus = availableParallelism();
  const capacityCores = Math.min(cpus, cg?.limitCores ?? Infinity);
  let prev = null;
  return function sample() {
    const now = performance.now();
    const host = hostTimes(allowed);
    const cgUsage = cg ? cg.usageSec() : null;
    const cur = { now, host, cgUsage };
    const p = prev;
    prev = cur;
    const out = {
      capacityCores, usedCores: null, headroomCores: null, hostIdleCores: null, cgroupUsedCores: null,
    };
    if (!p) return out;
    const sec = (now - p.now) / 1000;
    if (host && p.host && host.total > p.host.total) {
      const busyShare = (host.busy - p.host.busy) / (host.total - p.host.total);
      out.hostIdleCores = Math.max(0, (1 - busyShare) * host.cpus);
    }
    if (cgUsage !== null && p.cgUsage !== null && sec > 0) {
      out.cgroupUsedCores = Math.max(0, (cgUsage - p.cgUsage) / sec);
    }
    const quotaLeft = cg?.limitCores && out.cgroupUsedCores !== null ?
      Math.max(0, cg.limitCores - out.cgroupUsedCores) : null;
    const views = [out.hostIdleCores, quotaLeft].filter((v) => v !== null);
    if (views.length) out.headroomCores = Math.min(...views);
    out.usedCores = out.cgroupUsedCores ??
      (out.hostIdleCores !== null ? Math.max(0, (host?.cpus ?? cpus) - out.hostIdleCores) : null);
    return out;
  };
}

module.exports = { createCpuSampler };
