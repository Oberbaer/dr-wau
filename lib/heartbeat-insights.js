'use strict';
const { timestamp, profileForDevice, relevantCapability, evaluateHeartbeat } = require('./heartbeat');
const { isZoneExcluded, zoneMap } = require('./zone-exclusions');

function rawInsightEvidence(response, log, device, profile, now) {
  // Numeric Insights are resampled into regular buckets, including unchanged old values.
  // Neither bucket t nor lastValue.t proves that a device sent a new report.
  if (!response || response.step !== undefined || response.start !== undefined || response.end !== undefined) return [];
  const capability = log.ownerId || String(log.id).slice(`homey:device:${device.id}:`.length);
  if (!relevantCapability(capability, device.capabilitiesObj?.[capability], profile)) return [];
  const owner = String(device.driverId || device.driverUri || '').split(':').slice(0, 3).join(':');
  const entries = Array.isArray(response.values) ? response.values : [];
  const evidence = [];
  for (const entry of entries) {
    if (entry?.v == null || entry.originUri !== owner || entry.originUserId || entry.originClientId) continue;
    const time = timestamp(entry.t, now);
    if (time !== null) evidence.push({ capability, timestamp: time, verifiedRawEvent: true });
  }
  return evidence;
}

async function collectHeartbeatInsights(api, devices, config, now, zonesRaw = {}, maxRequests = 24, learningState = null) {
  const evidence = {};
  const summary = { requests: 0, errors: 0, skipped: 0, aggregatedIgnored: 0 };
  if (!api.insights?.getLogs || !api.insights?.getLogEntries) return { evidence, summary: { ...summary, unavailable: true } };
  const zones = zoneMap(zonesRaw);
  const candidates = Object.values(devices || {}).filter(device => (device.capabilities || Object.keys(device.capabilitiesObj || {})).some(id => /^(measure_battery|alarm_battery|alarm_contact)(\.|$)/.test(id))
    && !(config.ignoredDeviceIds || []).includes(device.id)
    && !isZoneExcluded(device.zone, zones, config.ignoredZoneIds)
    && (learningState !== null || evaluateHeartbeat(device, config, now).status !== 'active'));
  if (!candidates.length) return { evidence, summary };
  let logs;
  try { logs = await api.insights.getLogs({ $cache: false, $updateCache: false, $timeout: 8000 }); }
  catch (_) { return { evidence, summary: { ...summary, errors: 1, unavailable: true } }; }
  const logsByDevice = new Map();
  for (const log of Object.values(logs || {})) {
    if (log.type !== 'boolean') continue;
    if (!logsByDevice.has(log.ownerUri)) logsByDevice.set(log.ownerUri, []);
    logsByDevice.get(log.ownerUri).push(log);
  }
  const queries = [];
  for (const device of candidates) {
    const profile = profileForDevice(device, config.deviceProfiles?.[device.id]);
    if (profile.kind === 'unmonitorable') continue;
    for (const log of logsByDevice.get(`homey:device:${device.id}`) || []) {
      const cap = log.ownerId || String(log.id).slice(`homey:device:${device.id}:`.length);
      const last = timestamp(device.capabilitiesObj?.[cap]?.lastUpdated, now);
      const contact = /^alarm_contact(\.|$)/.test(cap);
      const history = learningState?.devices?.[device.id];
      const bootstrap = contact && !['medium', 'high'].includes(history?.activity?.confidence);
      if (relevantCapability(cap, device.capabilitiesObj?.[cap], profile)) queries.push({ log, device, profile, bootstrap,
        priority: bootstrap && last !== null && now - last >= 72 * 3600000 ? 1 : 0 });
    }
  }
  if (queries.length > maxRequests) {
    const offset = Math.floor(now / Math.max(1, (config.checkHours || 6) * 3600000)) * maxRequests % queries.length;
    queries.push(...queries.splice(0, offset));
    // Reserve room for routine samples so old, under-observed contacts cannot starve them.
    const urgent = queries.filter(item => item.priority).slice(0, Math.ceil(maxRequests / 2));
    const selected = new Set(urgent);
    queries.splice(0, queries.length, ...urgent, ...queries.filter(item => !selected.has(item)));
  }
  summary.skipped = Math.max(0, queries.length - maxRequests);
  let cursor = 0;
  async function worker() {
    while (cursor < Math.min(queries.length, maxRequests)) {
      const { log, device, profile, bootstrap } = queries[cursor++];
      summary.requests++;
      try {
        const response = await api.insights.getLogEntries({ id: log.id, resolution: bootstrap ? 'last30Days' : 'last24Hours',
          $cache: false, $updateCache: false, $timeout: 8000 });
        if (response?.step !== undefined) summary.aggregatedIgnored++;
        const events = rawInsightEvidence(response, log, device, profile, now);
        if (!evidence[device.id]) evidence[device.id] = events;
        else for (const event of events) evidence[device.id].push(event);
      } catch (_) { summary.errors++; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, queries.length) }, worker));
  return { evidence, summary };
}

module.exports = { rawInsightEvidence, collectHeartbeatInsights };
