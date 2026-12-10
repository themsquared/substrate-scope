// Measurement window: Substrate's reservation against the always-on
// equivalent, sampled at a fixed interval over a period you choose.
//
// Pure functions only (no cluster, no I/O) so the arithmetic can be checked
// on its own: `node lib/window.mjs --selftest`.
//
// A sample keeps what was MEASURED (worker pod requests/limits × running
// pods, Substrate control-plane pods, Ready / active agents, actors, slots,
// kubelet usage, and the per-agent requests/limits found in Agent specs).
// The always-on columns are priced from those counts with the assumption in
// force at export time, so a finished window can be re-priced with another
// standard pod size without recording it again.

export const DEFAULT_UNIT = Object.freeze({
  // kagent v0.10.5's default Agent Deployment resources
  // (go/core/internal/controller/translator/agent/deployments.go)
  cpuRequestM: 100, memRequestMi: 384, cpuLimitM: 2000, memLimitMi: 1024,
  source: 'kagent v0.10.5 default always-on Agent Deployment (requests 100m / 384Mi, limits 2000m / 1Gi)',
  fromAgentSpecs: false,
});
const FIELDS = ['cpuRequestM', 'memRequestMi', 'cpuLimitM', 'memLimitMi'];

// "90", "90s", "15m", "4h", "1h30m", "2d" -> ms. A bare number is seconds.
export function parseDuration(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v * 1000 : null;
  const s = String(v).trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) > 0 ? Number(s) * 1000 : null;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  let total = 0, used = '';
  for (const m of s.matchAll(re)) { total += Number(m[1]) * mult[m[2]]; used += m[0]; }
  return used === s && total > 0 ? total : null;
}
export const fmtDuration = ms => {
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
  return h ? `${h}h${m ? `${m}m` : ''}` : m ? `${m}m${r ? `${r}s` : ''}` : `${r}s`;
};

// Validated assumption from user input; unknown keys are ignored, numbers
// must be positive. Returns { unit } or { error }.
export function makeUnit(input = {}, base = DEFAULT_UNIT) {
  const u = { ...base };
  for (const f of FIELDS) if (input[f] !== undefined && input[f] !== '') {
    const n = Number(input[f]);
    if (!Number.isFinite(n) || n <= 0) return { error: `${f} must be a positive number (got ${JSON.stringify(input[f])})` };
    u[f] = n;
  }
  if (input.fromAgentSpecs !== undefined) u.fromAgentSpecs = !!input.fromAgentSpecs;
  const changed = FIELDS.some(f => u[f] !== base[f]);
  if (input.source) u.source = String(input.source).replace(/\s+/g, ' ').trim().slice(0, 200);
  else if (changed) u.source = 'set by operator';
  return { unit: u };
}

// Per-agent always-on price: a field an Agent spec sets wins; the rest come
// from the unit. spec = { cpuRequestM: {sum, n}, ... } summed over agents.
export function alwaysOn(sample, unit) {
  const out = {};
  for (const f of FIELDS) {
    const sp = unit.fromAgentSpecs ? sample.spec?.[f] : null;
    const n = sp?.n ?? 0, sum = sp?.sum ?? 0;
    out[f] = Math.round(sum + Math.max(0, sample.agents - n) * unit[f]);
  }
  return out;
}

export function stats(values) {
  const v = values.filter(x => x != null && Number.isFinite(x));
  if (!v.length) return { avg: null, p95: null, peak: null, min: null, n: 0 };
  const sorted = [...v].sort((a, b) => a - b);
  const p95 = sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)];   // nearest rank
  const avg = v.reduce((s, x) => s + x, 0) / v.length;
  return { avg: round(avg, 1), p95, peak: sorted[sorted.length - 1], min: sorted[0], n: v.length };
}
const round = (x, d = 2) => x == null ? null : Math.round(x * 10 ** d) / 10 ** d;
const ratio = (a, b) => (a != null && b) ? round(a / b, 2) : null;

// One flat row per sample, always-on priced with `unit`.
export function rows(win, unit) {
  return win.samples.map(s => {
    const ao = alwaysOn(s, unit);
    return {
      time_utc: new Date(s.t).toISOString(),
      elapsed_s: Math.round((s.t - win.startedAt) / 1000),
      worker_pods: s.pods, actor_slots: s.slots, actors_on_workers: s.actors,
      slot_occupancy_pct: s.slots ? round(s.actors / s.slots * 100, 1) : 0,
      agents_ready: s.agents, agents_active: s.activeAgents,
      busy_agent_s: round(s.busyAgentSec, 1), actor_s: round(s.actorSec, 1),
      substrate_cpu_request_m: s.sub.cpuRequestM, substrate_mem_request_mi: s.sub.memRequestMi,
      substrate_cpu_limit_m: s.sub.cpuLimitM, substrate_mem_limit_mi: s.sub.memLimitMi,
      control_plane_cpu_request_m: s.cp?.cpuRequestM ?? null, control_plane_mem_request_mi: s.cp?.memRequestMi ?? null,
      control_plane_cpu_limit_m: s.cp?.cpuLimitM ?? null, control_plane_mem_limit_mi: s.cp?.memLimitMi ?? null,
      always_on_cpu_request_m: ao.cpuRequestM, always_on_mem_request_mi: ao.memRequestMi,
      always_on_cpu_limit_m: ao.cpuLimitM, always_on_mem_limit_mi: ao.memLimitMi,
      used_cpu_m: s.usedCpuM, used_mem_mi: s.usedMemMi,
      queued: s.queued, parked: s.parked,
    };
  });
}

export function summarize(win, unit, now = Date.now()) {
  const r = rows(win, unit);
  const end = win.stoppedAt ?? now;
  const durS = Math.max(0, (end - win.startedAt) / 1000);
  const hours = durS / 3600;
  const col = k => r.map(x => x[k]);
  const pair = (subK, aoK, cpK, scale) => {
    const sub = stats(col(subK)), ao = stats(col(aoK)), cp = stats(col(cpK));
    // a sample without a control-plane reading has no "with control plane"
    // value at all (never Substrate + 0, which would flatter Substrate)
    const subCp = stats(r.map(x => x[subK] == null || x[cpK] == null ? null : x[subK] + x[cpK]));
    return {
      substrate: sub, alwaysOn: ao, controlPlane: cp,
      ratioAvg: ratio(ao.avg, sub.avg), ratioPeak: ratio(ao.peak, sub.peak), ratioP95: ratio(ao.p95, sub.p95),
      substratePlusControlPlane: subCp, ratioAvgWithControlPlane: ratio(ao.avg, subCp.avg),
      // reserved over the window: average × duration (core-hours, GiB-hours)
      substrateHours: sub.avg == null ? null : round(sub.avg * hours / scale, 3),
      substratePlusControlPlaneHours: subCp.avg == null ? null : round(subCp.avg * hours / scale, 3),
      alwaysOnHours: ao.avg == null ? null : round(ao.avg * hours / scale, 3),
    };
  };
  const busyS = r.reduce((s, x) => s + (x.busy_agent_s ?? 0), 0);
  const actorS = r.reduce((s, x) => s + (x.actor_s ?? 0), 0);
  const agents = stats(col('agents_ready'));
  const alwaysOnAgentH = agents.avg == null ? 0 : agents.avg * hours;
  return {
    window: { label: win.label, startedAt: new Date(win.startedAt).toISOString(),
              endedAt: win.stoppedAt ? new Date(win.stoppedAt).toISOString() : null, running: !win.stoppedAt,
              duration: fmtDuration(durS * 1000), durationS: Math.round(durS), intervalS: win.intervalMs / 1000,
              samples: r.length, plannedDuration: win.durationMs ? fmtDuration(win.durationMs) : null,
              stopReason: win.stopReason ?? null, missedSamples: win.missed ?? 0 },
    cpuRequests: pair('substrate_cpu_request_m', 'always_on_cpu_request_m', 'control_plane_cpu_request_m', 1000),
    memRequests: pair('substrate_mem_request_mi', 'always_on_mem_request_mi', 'control_plane_mem_request_mi', 1024),
    cpuLimits: pair('substrate_cpu_limit_m', 'always_on_cpu_limit_m', 'control_plane_cpu_limit_m', 1000),
    memLimits: pair('substrate_mem_limit_mi', 'always_on_mem_limit_mi', 'control_plane_mem_limit_mi', 1024),
    agents: { ready: agents, active: stats(col('agents_active')), actorsOnWorkers: stats(col('actors_on_workers')),
              slotOccupancyPct: stats(col('slot_occupancy_pct')), workerPods: stats(col('worker_pods')) },
    work: {
      // busy = an agent had at least one actor on a worker (integrated at the
      // board's poll rate, not at the sample interval, so short turns count)
      activeAgentHours: round(busyS / 3600, 3),
      actorHours: round(actorS / 3600, 3),
      alwaysOnAgentHours: round(alwaysOnAgentH, 3),
      busyShareOfAlwaysOnPct: alwaysOnAgentH ? round(busyS / 3600 / alwaysOnAgentH * 100, 2) : null,
      integratedSeconds: round(win.integratedSec ?? 0, 1),
    },
    usage: { cpuM: stats(col('used_cpu_m')), memMi: stats(col('used_mem_mi')) },
    busiestAgents: Object.entries(win.perAgentSec ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 15)
      .map(([agent, s]) => ({ agent, busyHours: round(s / 3600, 4), busyPctOfWindow: durS ? round(s / durS * 100, 2) : null })),
  };
}

// Every assumption behind the numbers, in words, for the UI and both exports.
export function assumptionLines(win, unit) {
  const b = win.basis ?? {};
  const L = [];
  L.push(`Window: ${win.label ? `"${win.label}", ` : ''}sampled every ${win.intervalMs / 1000}s from ${new Date(win.startedAt).toISOString()}`
    + (win.stoppedAt ? ` to ${new Date(win.stoppedAt).toISOString()}` : ' (still running)') + `; cluster context ${b.context || '(current)'}`
    + (b.kagent ? `, kagent ${b.kagent}` : '') + (b.substrate ? `, Substrate ${b.substrate}` : '') + '.'
    + (win.missed ? ` ${win.missed} sample(s) skipped because the controller inventory was unavailable.` : ''));
  if (b.caller) L.push(`kagent API read as ${b.caller}. A kagent Enterprise controller returns only the actors, workers and WorkerPools the caller's RBAC policies grant, so a grant narrower than the measured pools undercounts both columns.`);
  L.push(`Pools compared: ${(b.pools ?? []).join(', ') || '(none seen)'}${b.excluded?.length ? `; left out (no pod requests set, nothing measured to compare): ${b.excluded.join(', ')}` : ''}.`);
  L.push(`Substrate reservation = each compared WorkerPool's pod template requests (and limits) × its worker pods in the Substrate inventory at that moment.`
    + (b.fallback ? ` No compared pool sets pod requests, so its requests are slots × the always-on unit (a labelled fallback, not a measurement).` : ''));
  if (b.limitsMissing?.length) L.push(`Pools without pod limits contribute 0 to the Substrate limit columns: ${b.limitsMissing.join(', ')}.`);
  const noCp = win.samples.filter(s => !s.cp).length;
  if (noCp) L.push(`Control plane NOT measured in ${noCp} of ${win.samples.length} samples (pods in ${b.controlPlaneNs ?? 'ate-system'} not readable): the "with control plane" figures cover only the other samples${noCp === win.samples.length ? ', so there are none' : ''}.`);
  L.push(`Control plane = requests and limits of the Running pods in namespace ${b.controlPlaneNs ?? 'ate-system'} (ate-api-server, atenet-router, atelet, ...), reported separately and in the "with control plane" ratio. kagent's own controller, UI and database run in both models and are not counted.`);
  L.push(`Always-on equivalent = one pod per Ready Agent in the compared pools, each reserving requests ${unit.cpuRequestM}m CPU / ${unit.memRequestMi}Mi and limits ${unit.cpuLimitM}m / ${unit.memLimitMi}Mi. Source: ${unit.source}.`);
  L.push(unit.fromAgentSpecs
    ? `Per-agent values from Agent specs: ON. Where an Agent sets resources (${(b.specPaths ?? []).join(' or ')}), those win for that agent; the unit above covers the rest. Agents with their own values at the last sample: ${b.specAgents ?? 0} of ${b.agents ?? '?'}.`
    : `Per-agent values from Agent specs: OFF (every agent is priced at the unit).`);
  L.push(`Always-on columns are priced at export time from the recorded agent counts; re-pricing a finished window with another unit does not need a new recording.`);
  L.push(`Agents active = distinct agents with at least one actor on a worker. Active agent-hours integrate that at the board's poll rate (~${b.pollMs ?? 800}ms), not at the sample interval, so short turns count. Always-on agent-hours = Ready agents × window duration.`);
  L.push(`Each actor is booked on a worker at its runtime limits: ${b.booking ?? '?'}. Slot occupancy = actors on workers ÷ actor slots in the compared pools.`);
  L.push(`Averages, p95 (nearest rank) and peaks are over the samples. Core-hours and GiB-hours = average × duration. Ratios = always-on ÷ Substrate.`);
  L.push(b.usageOk === false
    ? `Actual use: unavailable (kubelet stats/summary through the API server node proxy was not readable; needs get on nodes/proxy).`
    : `Actual use = kubelet stats/summary working set and CPU of the worker pods, read through the API server node proxy; context only, not part of the ratio.`);
  return L;
}

const csvCell = v => v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
export function toCSV(win, unit, now = Date.now()) {
  const r = rows(win, unit), s = summarize(win, unit, now);
  const head = [
    '# Substrate Scope measurement window: Substrate reservation vs always-on pods',
    ...assumptionLines(win, unit).map(l => `# ${l}`),
    ...summaryLines(s).map(l => `# ${l}`),
    "# Lines starting with # are notes; the table starts at the header row below. To drop the notes: grep -v '^#' window.csv",
  ];
  const cols = r.length ? Object.keys(r[0]) : Object.keys(rows({ ...win, samples: [EMPTY_SAMPLE] }, unit)[0]);
  return [...head, cols.join(','), ...r.map(x => cols.map(c => csvCell(x[c])).join(','))].join('\n') + '\n';
}
export function toJSON(win, unit, now = Date.now()) {
  return { kind: 'substrate-scope-window', version: 1, generatedAt: new Date(now).toISOString(),
           assumptions: { unit, lines: assumptionLines(win, unit), basis: win.basis ?? {} },
           summary: summarize(win, unit, now), samples: rows(win, unit) };
}
const EMPTY_SAMPLE = { t: 0, pods: 0, slots: 0, actors: 0, agents: 0, activeAgents: 0, busyAgentSec: 0, actorSec: 0,
                       sub: {}, cp: {}, spec: {}, usedCpuM: null, usedMemMi: null, queued: 0, parked: 0 };

export function summaryLines(s) {
  const f = (x, u) => x == null ? 'n/a' : `${x}${u}`;
  const line = (name, p, u) => `${name}: Substrate avg ${f(p.substrate.avg, u)} / p95 ${f(p.substrate.p95, u)} / peak ${f(p.substrate.peak, u)}; `
    + `always-on avg ${f(p.alwaysOn.avg, u)} / p95 ${f(p.alwaysOn.p95, u)} / peak ${f(p.alwaysOn.peak, u)}; `
    + `ratio avg ${f(p.ratioAvg, 'x')}, p95 ${f(p.ratioP95, 'x')}, peak ${f(p.ratioPeak, 'x')}; `
    + `with control plane (avg ${f(p.controlPlane.avg, u)}) ratio avg ${f(p.ratioAvgWithControlPlane, 'x')}.`;
  const w = s.work;
  return [
    `Summary over ${s.window.duration} (${s.window.samples} samples at ${s.window.intervalS}s):`,
    line('CPU requests', s.cpuRequests, 'm'),
    line('Memory requests', s.memRequests, 'Mi'),
    line('CPU limits', s.cpuLimits, 'm'),
    line('Memory limits', s.memLimits, 'Mi'),
    `Reserved over the window (requests): Substrate ${f(s.cpuRequests.substrateHours, ' core-h')} (${f(s.cpuRequests.substratePlusControlPlaneHours, ' core-h')} with control plane) vs always-on ${f(s.cpuRequests.alwaysOnHours, ' core-h')}; `
      + `Substrate ${f(s.memRequests.substrateHours, ' GiB-h')} (${f(s.memRequests.substratePlusControlPlaneHours, ' GiB-h')} with control plane) vs always-on ${f(s.memRequests.alwaysOnHours, ' GiB-h')}.`,
    `Work: ${w.activeAgentHours} active agent-hours (${w.actorHours} actor-hours) vs ${w.alwaysOnAgentHours} always-on agent-hours (${f(w.busyShareOfAlwaysOnPct, '%')} of always-on time had work).`,
    `Agents: ${f(s.agents.ready.avg, '')} Ready on average, ${f(s.agents.active.avg, '')} active on average (peak ${f(s.agents.active.peak, '')}); slot occupancy avg ${f(s.agents.slotOccupancyPct.avg, '%')}, peak ${f(s.agents.slotOccupancyPct.peak, '%')}.`,
  ];
}

// ── self-test: node lib/window.mjs --selftest ───────────────────────────────
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()) && process.argv.includes('--selftest')) {
  const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } };
  assert(parseDuration('90') === 90_000 && parseDuration('1h30m') === 5_400_000 && parseDuration('2d') === 172_800_000, 'parseDuration');
  assert(parseDuration('abc') === null && parseDuration('5x') === null && parseDuration('0') === null, 'parseDuration rejects');
  const st = stats([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 100]);
  assert(st.p95 === 19 && st.peak === 100 && st.avg === 14.5, `stats ${JSON.stringify(st)}`);
  const mk = (i, pods, agents, active, spec) => ({ t: 1_000_000 + i * 60_000, pods, slots: pods * 2, actors: active, agents, activeAgents: active,
    busyAgentSec: active * 60, actorSec: active * 60, sub: { cpuRequestM: pods * 250, memRequestMi: pods * 512, cpuLimitM: pods * 2000, memLimitMi: pods * 2304 },
    cp: { cpuRequestM: 500, memRequestMi: 1024, cpuLimitM: 4000, memLimitMi: 4096 }, spec, usedCpuM: 10, usedMemMi: 100, queued: 0, parked: 0 });
  const win = { label: 't', startedAt: 1_000_000, stoppedAt: 1_000_000 + 600_000, intervalMs: 60_000, integratedSec: 600,
                samples: Array.from({ length: 10 }, (_, i) => mk(i, i < 9 ? 1 : 3, 20, i < 9 ? 1 : 5, { cpuRequestM: { sum: 1000, n: 2 } })),
                perAgentSec: { a: 300, b: 60 } };
  const s = summarize(win, DEFAULT_UNIT);
  assert(s.cpuRequests.alwaysOn.avg === 2000 && s.cpuRequests.substrate.avg === 300, `cpu ${JSON.stringify(s.cpuRequests)}`);
  assert(s.cpuRequests.ratioAvg === 6.67 && s.cpuRequests.substrate.peak === 750, 'ratio / peak');
  assert(s.cpuRequests.ratioAvgWithControlPlane === 2.5, 'with control plane');
  const spec = summarize(win, { ...DEFAULT_UNIT, fromAgentSpecs: true });
  assert(spec.cpuRequests.alwaysOn.avg === 1000 + 18 * 100, 'agent spec pricing');
  assert(s.work.alwaysOnAgentHours === round(20 * 600 / 3600, 3) && s.work.activeAgentHours === round(14 * 60 / 3600, 3), `work ${JSON.stringify(s.work)}`);
  assert(makeUnit({ cpuRequestM: 'x' }).error && makeUnit({ cpuRequestM: 250 }).unit.source === 'set by operator', 'makeUnit');
  const noCp = summarize({ ...win, samples: win.samples.map(x => ({ ...x, cp: null })) }, DEFAULT_UNIT);
  assert(noCp.cpuRequests.ratioAvgWithControlPlane === null && noCp.cpuRequests.substratePlusControlPlaneHours === null, 'no control plane -> null, not Substrate + 0');
  const csv = toCSV(win, DEFAULT_UNIT);
  assert(csv.split('\n').filter(l => l && !l.startsWith('#')).length === 11, 'csv rows');
  console.log('window selftest ok');
}
