'use strict';

const { memoryUsage } = require('../backup/lib/diagnostics');

const { timestamp, HOUR } = require('./heartbeat');
const label = (en, de) => ({ en, de });
const allowedKey = value => typeof value === 'string' && /^[\w:.\-]{1,120}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);

function normalizedSignal(signal) {
  if (!allowedKey(signal?.device) || !allowedKey(signal.capability)) return null;
  const value = signal.value;
  if (!Number.isFinite(value) && typeof value !== 'boolean' && !(typeof value === 'string' && value.trim() && value.length <= 80)) return null;
  return { device: signal.device, capability: signal.capability, value, operator: ['eq', 'ne', 'gt', 'lt'].includes(signal.operator) ? signal.operator : 'eq' };
}

function normalizeRules(input) {
  if (!Array.isArray(input)) return [];
  const result = new Map();
  for (const rule of input.slice(0, 40)) {
    const when = normalizedSignal(rule?.when);
    const expect = normalizedSignal(rule?.expect);
    if (when && expect && allowedKey(rule.id) && (when.device !== expect.device || when.capability !== expect.capability)) {
      result.set(rule.id, { id: rule.id, name: String(rule.name || '').trim().slice(0, 100), enabled: rule.enabled !== false,
        graceMinutes: Math.max(1, Math.min(1440, Number(rule.graceMinutes) || 15)), when, expect });
    }
  }
  return [...result.values()];
}

function matches(actual, condition) {
  const expected = condition.value;
  if (typeof actual !== typeof expected || actual === null) return null;
  if (condition.operator === 'eq') return actual === expected;
  if (condition.operator === 'ne') return actual !== expected;
  if (!Number.isFinite(actual)) return null;
  return condition.operator === 'gt' ? actual > expected : actual < expected;
}

function diagnoseContext(devices, apps, zones, rules, now, excluded) {
  const findings = [];
  const observed = {};
  const checkedAt = new Date(now).toISOString();
  const byApp = new Map();
  for (const device of Object.values(devices)) {
    if (excluded(device) || device.available !== false) continue;
    const app = String(device.driverId || device.driverUri || '').match(/^homey:app:([^:]+)/)?.[1];
    if (!app) continue;
    if (!byApp.has(app)) byApp.set(app, []);
    byApp.get(app).push(device);
  }
  for (const [appId, group] of byApp) {
    if (group.length < 3) continue;
    const name = apps[appId]?.name || appId;
    findings.push({ id: `outage:${appId}`, source: 'context', kind: 'app_outage', targetId: appId, target: name,
      title: label('Several devices of the same app are unavailable', 'Mehrere Geräte derselben App nicht verfügbar'),
      priority: 'medium', confidence: 'hypothesis', checkedAt, evidence: group.map(device => device.name).filter(Boolean).join(', '),
      recommendation: label('Check the app and shared connections. The cause still needs verification.', 'App und gemeinsame Verbindungen prüfen. Die Ursache ist noch offen.') });
  }
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const left = devices[rule.when.device];
    const right = devices[rule.expect.device];
    if (!left || !right || excluded(left) || excluded(right) || left.available === false || right.available === false) continue;
    const a = left.capabilitiesObj?.[rule.when.capability];
    const b = right.capabilitiesObj?.[rule.expect.capability];
    const whenAt = timestamp(a?.lastUpdated, now);
    const expectAt = timestamp(b?.lastUpdated, now);
    if (whenAt === null || expectAt === null || now - Math.min(whenAt, expectAt) > 48 * HOUR
      || now - Math.max(whenAt, expectAt) < rule.graceMinutes * 60000) continue;
    const condition = matches(a.value, rule.when);
    const expectation = matches(b.value, rule.expect);
    if (condition === null || expectation === null) continue;
    const id = `correlation:${rule.id}`;
    observed[id] = condition && !expectation;
    if (!observed[id]) continue;
    findings.push({ id, source: 'context', kind: 'correlation', target: rule.name || `${left.name} · ${right.name}`,
      room: zones[left.zone]?.name, checkedAt, priority: 'medium', confidence: 'configured',
      title: label('Configured state expectation is unmet', 'Konfigurierte Zustandserwartung nicht erfüllt'),
      evidence: `${left.name} · ${rule.when.capability} = ${a.value} (${new Date(whenAt).toISOString()}) / ${right.name} · ${rule.expect.capability} = ${b.value} (${new Date(expectAt).toISOString()})`,
      recommendation: label('Verify the configured condition and check for a manual override.', 'Konfigurierte Bedingung und mögliche manuelle Bedienung prüfen.') });
  }
  return { findings, observed };
}

async function readResources(api, memoryWarnings = 0, previous = null) {
  const collected = {};
  const optionalMetric = operation => {
    try { return operation(); }
    catch (_) { return null; }
  };
  const system = optionalMetric(() => api.system);
  for (const [key, method] of Object.entries({ info: 'getInfo', memory: 'getMemoryInfo', storage: 'getStorageInfo' })) {
    try {
      if (typeof system?.[method] === 'function') collected[key] = await system[method]({ $cache: false, $updateCache: false, $timeout: 5000 });
    }
    catch (_) { collected[key] = null; }
  }
  const number = value => Number.isFinite(value) && value >= 0 ? value : null;
  const own = memoryUsage();
  const cpu = optionalMetric(() => process.cpuUsage());
  const cpuMicros = number(cpu?.user + cpu?.system);
  const at = Date.now();
  const uptime = number(optionalMetric(() => process.uptime()));
  const processStartedAt = uptime === null ? null : Math.round(at - uptime * 1000);
  const sameProcess = processStartedAt !== null && Number.isFinite(previous?.processStartedAt)
    && Math.abs(previous.processStartedAt - processStartedAt) < 1000;
  const deltaCpu = sameProcess && cpuMicros !== null && Number.isFinite(previous.appCpuMicros) ? cpuMicros - previous.appCpuMicros : null;
  const rss = number(own.rss);
  return { at, processStartedAt, appUptimeSeconds: uptime === null ? null : Math.floor(uptime),
    appRssBytes: rss, appHeapBytes: number(own.heapUsed),
    appRssDeltaBytes: sameProcess && rss !== null && Number.isFinite(previous.appRssBytes) ? rss - previous.appRssBytes : null,
    appCpuMicros: cpuMicros, appCpuPercent: deltaCpu !== null && deltaCpu >= 0 && at > previous.at ? Math.round(deltaCpu / ((at - previous.at) * 10)) : null,
    memoryWarnings, homeyUptimeSeconds: number(collected.info?.uptime), homeyCpuPercent: number(collected.info?.cpu?.usage),
    homeyMemoryFreeBytes: number(collected.memory?.free), homeyStorageFreeBytes: number(collected.storage?.free),
    available: Object.keys(collected).filter(key => collected[key] != null) };
}

module.exports = { normalizeRules, diagnoseContext, readResources };
