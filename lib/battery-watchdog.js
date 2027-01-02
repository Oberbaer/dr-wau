'use strict';
const { isZoneExcluded, zoneMap } = require('./zone-exclusions');
const { PROFILES, profileForDevice, evaluateHeartbeat, evaluateMeasurementFreshness, evaluateBattery, extendSamples } = require('./heartbeat');
const { profileDecision } = require('./device-learning');
const { normalizeVacation, vacationDecision } = require('./vacation');
const { normalizeRules } = require('./context-diagnostics');

const DEFAULT_CONFIG = Object.freeze({
  enabled: false, checkHours: 6, staleHours: 24, repeatHours: 24,
  timeline: true, flowTrigger: false, pushUserIds: [], ignoredDeviceIds: [], ignoredZoneIds: [],
  batteryLowPercent: 20, batteryCriticalPercent: 5, deviceProfiles: {}, vacation: { enabled: false, until: null },
});

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function normalizeConfig(input = {}) {
  const low = clampNumber(input.batteryLowPercent, DEFAULT_CONFIG.batteryLowPercent, 1, 100);
  const profiles = input.deviceProfiles && typeof input.deviceProfiles === 'object' && !Array.isArray(input.deviceProfiles) ? input.deviceProfiles : {};
  return {
    enabled: input.enabled === true,
    production: input.production === true,
    checkHours: clampNumber(input.checkHours, DEFAULT_CONFIG.checkHours, 1, 168),
    staleHours: clampNumber(input.staleHours, DEFAULT_CONFIG.staleHours, 1, 720),
    repeatHours: clampNumber(input.repeatHours, DEFAULT_CONFIG.repeatHours, 1, 168),
    timeline: input.timeline !== false,
    flowTrigger: typeof input.flowTrigger === 'boolean' ? input.flowTrigger : input.pushAll === true,
    pushUserIds: [...new Set(Array.isArray(input.pushUserIds) ? input.pushUserIds.map(String).filter(Boolean) : [])],
    ignoredDeviceIds: [...new Set(Array.isArray(input.ignoredDeviceIds) ? input.ignoredDeviceIds.map(String).filter(Boolean) : [])],
    ignoredZoneIds: [...new Set(Array.isArray(input.ignoredZoneIds) ? input.ignoredZoneIds.map(String).filter(Boolean) : [])],
    batteryLowPercent: low,
    batteryCriticalPercent: clampNumber(input.batteryCriticalPercent, DEFAULT_CONFIG.batteryCriticalPercent, 0, low),
    vacation: normalizeVacation(input.vacation),
    correlationRules: normalizeRules(input.correlationRules),
    notifyNewFlowProblems: input.notifyNewFlowProblems === true,
    digest: ['daily', 'weekly'].includes(input.digest) ? input.digest : 'off',
    deviceProfiles: Object.fromEntries(Object.entries(profiles).slice(0, 2000).filter(([id, value]) => !['__proto__', 'constructor', 'prototype'].includes(id) && value && typeof value === 'object')
      .map(([id, value]) => [id, { profile: PROFILES.includes(value.profile) ? value.profile : 'auto',
        ...(value.staleHours !== undefined && value.staleHours !== null && value.staleHours !== '' ? { staleHours: clampNumber(value.staleHours, DEFAULT_CONFIG.staleHours, 1, 720) } : {}),
        ...(value.warningAfterHours !== undefined && value.warningAfterHours !== null && value.warningAfterHours !== '' ? { warningAfterHours: clampNumber(value.warningAfterHours, DEFAULT_CONFIG.staleHours, 1, 720) } : {}),
        ...(['manual', 'event_only', 'disabled'].includes(value.mode) ? { mode: value.mode } : !value.mode && (value.profile && value.profile !== 'auto' || value.staleHours) ? { mode: 'manual' } : {}),
        confirmation: value.confirmation === 'confirmed' || (!value.mode && (value.profile && value.profile !== 'auto' || value.staleHours)) ? 'confirmed' : 'unconfirmed',
        vacationMode: ['auto', 'normal', 'extend', 'pause'].includes(value.vacationMode) ? value.vacationMode : 'auto',
        vacationFactor: clampNumber(value.vacationFactor, 2, 1, 8) }])),
  };
}

const values = input => Array.isArray(input) ? input : Object.values(input || {});
function notificationRoutes(config) {
  return [
    ...(config.timeline ? ['timeline'] : []),
    ...(config.flowTrigger ? ['flow'] : []),
    ...(config.pushUserIds || []).map(id => `push:${id}`),
  ];
}
function isBatteryDevice(device) {
  const capabilities = Array.isArray(device?.capabilities) ? device.capabilities : Object.keys(device?.capabilitiesObj || {});
  return capabilities.some(id => /^(measure_battery|alarm_battery)(\.|$)/.test(id));
}

function isWatchedDevice(device, config) {
  return isBatteryDevice(device) || device.available === false || device.lastSeenAt != null
    || !['generic', 'unmonitorable'].includes(profileForDevice(device, config.deviceProfiles?.[device.id]).kind);
}

function evaluateBatteryDevices(devicesRaw, stateRaw, configRaw, now = Date.now(), zonesRaw = {}, insightsRaw = {}, learningRaw = {}, observations = {}) {
  const config = normalizeConfig(configRaw);
  const previous = [1, 2].includes(stateRaw?.schema) && stateRaw.devices && typeof stateRaw.devices === 'object' ? stateRaw.devices : {};
  const ignored = new Set(config.ignoredDeviceIds);
  const ignoredZones = new Set(config.ignoredZoneIds);
  const zones = zoneMap(zonesRaw);
  const routes = notificationRoutes(config);
  const devices = values(devicesRaw).filter(device => isWatchedDevice(device, config)
    && !ignored.has(device.id) && !isZoneExcluded(device.zone, zones, ignoredZones));
  const pending = [];
  const suppressed = { noChannel: 0, repeated: 0, reviewOnly: 0, excluded: values(devicesRaw).filter(device => isWatchedDevice(device, config)).length - devices.length };
  const assessments = [];
  const nextObservations = {};
  const state = { schema: 2, lastCheckedAt: now, checkedDevices: devices.length, devices: {} };
  for (const device of devices) {
    const decision = profileDecision(device, config, learningRaw?.devices?.[device.id], now);
    const vacation = vacationDecision(device, decision, config, now);
    const heartbeat = evaluateHeartbeat(device, config, now, insightsRaw[device.id] || [], { decision, vacation });
    const previousSamples = observations[device.id] || {};
    const battery = evaluateBattery(device, config, now, previousSamples);
    const measurement = evaluateMeasurementFreshness(device, now, 72, config.deviceProfiles?.[device.id], previousSamples);
    const samples = Object.fromEntries((measurement.readings || []).filter(row => !['measure_battery'].includes(row.type) && !row.flags.includes('range'))
      .map(row => [row.capability, extendSamples(previousSamples[row.capability] || [], row.at, row.value, 2)]).filter(([, values]) => values.length));
    if (battery.capability && battery.samples.length) samples[battery.capability] = battery.samples;
    if (battery.alarmSamples.length) samples.batteryAlarm = battery.alarmSamples;
    if (Object.keys(samples).length && Object.keys(nextObservations).length < 1000) nextObservations[device.id] = samples;
    delete battery.samples;
    delete battery.alarmSamples;
    const problems = [...new Set([heartbeat.problem, heartbeat.activity?.problem, battery.problem].filter(Boolean))];
    const old = previous[device.id] || {};
    const entry = { problems: {}, unresolved: { ...(old.unresolved || {}) }, recoveries: { ...(old.recoveries || {}) } };
    const heartbeatAt = Date.parse(heartbeat.timestamp);
    const activityAt = Date.parse(heartbeat.activity?.timestamp);
    function confirmedRecovery(type, evidence) {
      if (type === 'communication') return heartbeat.status === 'active' && heartbeatAt > (evidence.afterHeartbeatAt ?? 0);
      if (type === 'activity') return ['normal', 'unknown'].includes(heartbeat.activity?.status) && activityAt > (evidence.afterActivityAt ?? 0);
      if (type === 'availability') return device.available === true;
      if (type !== 'battery' || battery.status !== 'ok') return false;
      if (evidence.alarmActive && battery.alarm !== false) return false;
      if (evidence.numericLow) return battery.level !== null && !battery.stale;
      return battery.alarm === false || (battery.level !== null && !battery.stale);
    }
    const name = String(device.name || device.id).slice(0, 120);
    assessments.push({ id: device.id, name, zone: device.zone || null, heartbeat, battery, measurement, profile: decision, vacation,
      category: battery.status === 'critical' ? 'BATTERIE_KRITISCH' : heartbeat.category });
    for (const problem of problems) {
      delete entry.recoveries[problem.type];
      let prior = old.problems?.[problem.type] || old.unresolved?.[problem.type];
      delete entry.unresolved[problem.type];
      // Migrate only genuine stale-heartbeat warnings. Missing-data alerts are not outages.
      if (!prior && stateRaw?.schema === 1 && problem.type === 'communication' && old.fingerprint && !['unknown', 'measurement_stale'].includes(old.fingerprint)) {
        prior = { fingerprint: problem.fingerprint, notifiedAt: old.notifiedAt, deliveryTimes: old.deliveryTimes || Object.fromEntries(routes.filter(route => !route.startsWith('push:')).map(route => [route, old.notifiedAt || 0])) };
      }
      const same = prior?.fingerprint === problem.fingerprint;
      const activityRanks = ['low', 'warning', 'high', 'critical'];
      const sameOrLower = same || problem.type === 'activity' && prior && activityRanks.indexOf(problem.severity)
        <= activityRanks.indexOf(prior.fingerprint?.replace('contact_inactivity_', ''));
      const deliveryTimes = sameOrLower ? { ...(prior.deliveryTimes || {}) } : {};
      entry.problems[problem.type] = { fingerprint: problem.fingerprint, notifiedAt: same ? prior.notifiedAt || 0 : 0, deliveryTimes,
        ...(problem.type === 'communication' ? { afterHeartbeatAt: Math.max(Number.isFinite(heartbeatAt) ? heartbeatAt : 0, prior?.afterHeartbeatAt ?? 0) } : {}),
        ...(problem.type === 'activity' ? { afterActivityAt: activityAt } : {}),
        ...(problem.type === 'battery' ? {
          alarmActive: battery.alarm === true || (prior?.alarmActive === true && battery.alarm !== false),
          numericLow: (battery.level !== null && battery.level <= config.batteryLowPercent)
            || (prior?.numericLow === true && (battery.level === null || battery.stale)),
        } : {}) };
      const pendingRoutes = problem.severity === 'low' ? [] : routes.filter(route => !deliveryTimes[route] || now - deliveryTimes[route] >= config.repeatHours * 3600000);
      if (problem.severity === 'low') suppressed.reviewOnly++;
      else if (!routes.length) suppressed.noChannel++;
      else if (pendingRoutes.length < routes.length) suppressed.repeated++;
      if (pendingRoutes.length) pending.push({ id: device.id, name, type: problem.type, kind: 'problem',
        severity: problem.severity || (problem.type === 'availability' || problem.type === 'battery' && battery.status === 'critical' ? 'critical' : 'warning'),
        key: `${device.id}|${problem.type}|problem`, message: `${name}: ${problem.message}${problem.type !== 'battery' && battery.level !== null ? ` · Batterie zuletzt ${battery.level} %${battery.stale ? ' (veraltet)' : ''}` : ''}${problem.type === 'activity' && device.available === true ? ' · Homey meldet verfügbar' : ''}`, routes: pendingRoutes });
    }
    for (const [type, prior] of Object.entries({ ...(old.unresolved || {}), ...(old.problems || {}) })) {
      if (entry.problems[type]) continue;
      if (type === 'communication' && prior.fingerprint === 'measurement_stale') {
        delete entry.unresolved[type];
        continue;
      }
      const evidence = type === 'activity' ? { afterActivityAt: prior.afterActivityAt ?? prior.notifiedAt ?? 0 }
        : type === 'communication' ? { afterHeartbeatAt: prior.afterHeartbeatAt ?? prior.notifiedAt ?? 0 }
        : type === 'battery' ? { alarmActive: prior.alarmActive, numericLow: prior.numericLow } : {};
      if (!confirmedRecovery(type, evidence)) { entry.unresolved[type] = prior; continue; }
      delete entry.unresolved[type];
      const recipients = routes.filter(route => prior.deliveryTimes?.[route] > 0);
      if (recipients.length) entry.recoveries[type] = { routes: recipients, deliveryTimes: {}, evidence, message: type === 'availability'
        ? 'Homey meldet wieder verfügbar' : type === 'activity' ? 'Neue Kontaktänderung festgestellt'
          : type === 'battery' ? `Batterieproblem behoben · letzter Wert ${battery.level === null ? 'unbekannt' : `${battery.level} %`}` : `wieder aktuelles Lebenszeichen über ${heartbeat.sourceLabel}` };
    }
    for (const [type, recovery] of Object.entries(entry.recoveries)) {
      // Old persisted battery recoveries lack evidence about which signal cleared.
      const evidence = recovery.evidence || (type === 'battery' ? { numericLow: true } : {});
      if (!confirmedRecovery(type, evidence)) continue;
      const pendingRoutes = (recovery.routes || []).filter(route => routes.includes(route) && !recovery.deliveryTimes?.[route]);
      if (pendingRoutes.length) pending.push({ id: device.id, name, type, kind: 'recovery', key: `${device.id}|${type}|recovery`, message: `${name}: ${recovery.message}`, routes: pendingRoutes });
    }
    if (Object.keys(entry.problems).length || Object.keys(entry.recoveries).length || Object.keys(entry.unresolved).length) state.devices[device.id] = entry;
  }
  return { config, checkedDevices: devices.length, pending, state, assessments, suppressed, observations: nextObservations,
    activeProblems: assessments.filter(item => item.heartbeat.problem || item.heartbeat.activity?.problem || item.battery.problem).length };
}

function markDelivered(state, keys, deliveredAt, routes) {
  for (const key of keys) {
    const [id, type, kind] = key.split('|');
    const device = state.devices[id];
    if (!device) continue;
    const entries = type ? [kind === 'recovery' ? device.recoveries?.[type] : device.problems?.[type]] : Object.values(device.problems || {});
    for (const entry of entries.filter(Boolean)) {
      entry.notifiedAt = deliveredAt;
      entry.deliveryTimes ||= {};
      for (const route of routes || ['timeline']) entry.deliveryTimes[route] = deliveredAt;
    }
  }
  return state;
}

module.exports = { DEFAULT_CONFIG, evaluateBatteryDevices, isBatteryDevice, isWatchedDevice, markDelivered, normalizeConfig, notificationRoutes };
