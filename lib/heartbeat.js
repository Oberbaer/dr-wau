'use strict';

const HOUR = 3600000;
const { problemMessage } = require('./watchdog-messages');
const PROFILES = ['auto', 'contact', 'motion', 'safety', 'button', 'sensor', 'vacuum', 'generic', 'mains', 'router', 'seasonal', 'unmonitorable'];
const PROFILE_LABELS = { contact: 'Kontakt / Ereignissensor', motion: 'Bewegungsmelder', safety: 'Rauch-/Wassermelder', button: 'Taster / Fernbedienung', sensor: 'Messwertsensor', vacuum: 'Staubsauger', generic: 'Allgemeines Gerät', mains: 'Netzbetrieben', router: 'Zigbee-Router', seasonal: 'Saisonales Gerät', unmonitorable: 'Nicht per Timestamp überwachbar' };

function timestamp(value, now = Date.now()) {
  let parsed;
  if (typeof value === 'number' && Number.isFinite(value)) parsed = value < 1e11 ? value * 1000 : value;
  else if (typeof value === 'string' && /^\d{10}(?:\d{3})?$/.test(value)) return timestamp(Number(value), now);
  else if (typeof value === 'string') {
    const parts = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/);
    if (!parts) return null;
    const [, year, month, day, hour, minute, second] = parts.map(Number);
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59 || second > 59) return null;
    parsed = Date.parse(value);
  }
  else return null;
  return Number.isFinite(parsed) && parsed >= Date.UTC(2000, 0, 1) && parsed <= now ? parsed : null;
}

function profileForDevice(device, override = {}) {
  let kind = override.profile;
  const capabilities = device.capabilities || Object.keys(device.capabilitiesObj || {});
  if (!PROFILES.includes(kind) || kind === 'auto') {
    if (/homey:manager:vdevice|com\.swttt\.devicegroups/.test(device.driverId || device.driverUri || '')) kind = 'unmonitorable';
    else if (device.class === 'vacuumcleaner') kind = 'vacuum';
    else if (['remote', 'button'].includes(device.class)) kind = 'button';
    else if (capabilities.some(id => /^(alarm_smoke|alarm_water|alarm_co)(\.|$)/.test(id))) kind = 'safety';
    else if (capabilities.includes('alarm_contact')) kind = 'contact';
    else if (capabilities.includes('alarm_motion')) kind = 'motion';
    else if (String(device.settings?.zb_device_type).toLowerCase() === 'router') kind = 'router';
    else if (capabilities.some(id => /^measure_(temperature|humidity|moisture|pressure|luminance|co2|pm25|power|voltage)(\.|$)/.test(id))) kind = 'sensor';
    else if (device.energy?.batteries === false || ['socket', 'light', 'heater'].includes(device.class)) kind = 'mains';
    else kind = 'generic';
  }
  return { kind, label: PROFILE_LABELS[kind], eventDriven: ['contact', 'motion', 'safety', 'button'].includes(kind), staleHours: override.staleHours || null };
}

function evaluateActivity(evidence, decision, vacation, now) {
  if (decision.learningModel !== 'activity') return null;
  const history = decision.learning?.rawEvents || decision.learning?.events || [];
  const at = Math.max(0, ...history.filter(item => item.source === 'interaction').map(item => timestamp(item.at, now) || 0),
    ...evidence.filter(item => /^(capability|insights):alarm_contact(?:\.|$)/.test(item.source)).map(item => item.timestamp));
  const ageHours = at ? (now - at) / HOUR : null;
  const threshold = vacation?.warningAfterHours ?? decision.warningAfterHours;
  const baseline = decision.learning?.activity;
  const base = { timestamp: at ? new Date(at).toISOString() : null, ageHours, warningAfterHours: threshold,
    confidence: decision.prolongedActivityOnly ? 'limited' : baseline?.confidence || 'insufficient',
    longestNormalPauseHours: decision.prolongedActivityOnly ? baseline.longestRecentPauseHours : baseline?.maxNormalPauseHours ?? null };
  if (decision.mode === 'disabled' || vacation?.rule === 'pause') return { ...base, status: 'paused' };
  if (!at || !threshold || !['learned', 'manual'].includes(decision.mode)) return { ...base, status: 'unknown' };
  if (ageHours < threshold) return { ...base, status: 'normal' };
  const reference = decision.mode === 'manual' ? 168 : decision.prolongedActivityOnly ? 336 : 36;
  const ratio = Math.max(1, threshold / reference);
  const severity = ageHours >= 720 * ratio ? 'critical' : ageHours >= 336 * ratio ? 'high'
    : ageHours >= 168 * ratio || decision.mode === 'manual' ? 'warning' : 'low';
  const days = Math.floor(ageHours / 24);
  const duration = days ? `${days} ${days === 1 ? 'Tag' : 'Tagen'}` : `${Math.floor(ageHours)} Stunden`;
  const message = `Seit ${duration} keine Kontaktänderung.${decision.activityDescription ? ` ${decision.activityDescription}` : ' Die eigene Warnschwelle wurde überschritten.'} Bitte Sensor und Batterie prüfen.`;
  return { ...base, status: 'unusual', severity, message,
    problem: { type: 'activity', fingerprint: `contact_inactivity_${severity}`, severity, message } };
}

function relevantCapability(id, capability, profile) {
  if (!capability || capability.getable === false || capability.value === null || capability.value === undefined) return false;
  if (typeof capability.value === 'number' && !Number.isFinite(capability.value)) return false;
  if (!['boolean', 'number', 'string'].includes(typeof capability.value) || capability.value === '') return false;
  // Commands, configuration and cached desired states are not sensor reports.
  if (/^(button\.|target_|setpoint_|dim$|onoff$)/.test(id)) return false;
  if (/^(measure_battery|alarm_battery)(\.|$)/.test(id)) return true;
  if (profile.kind === 'unmonitorable') return false;
  if (profile.kind === 'contact') return /^alarm_(contact|motion|water|smoke)(\.|$)/.test(id);
  if (profile.kind === 'motion') return /^alarm_motion(\.|$)/.test(id);
  if (profile.kind === 'safety') return /^alarm_(smoke|water|co)(\.|$)/.test(id);
  if (profile.kind === 'button') return false;
  if (profile.kind === 'vacuum') return ['is_cleaning', 'battery_charging_state', 'clean_time', 'clean_area', 'dock'].includes(id);
  return capability.setable !== true && /^(measure_|meter_|alarm_|status$|state$|battery_charging_state$)/.test(id);
}

function capabilityEvidence(device, profile, now) {
  return Object.entries(device.capabilitiesObj || {}).filter(([id, cap]) => relevantCapability(id, cap, profile))
    .map(([id, cap]) => ({ source: `capability:${id}`, label: `${id}.lastUpdated`, timestamp: timestamp(cap.lastUpdated, now), kind: 'capability', confidence: 'indirect' }))
    .filter(item => item.timestamp !== null);
}

const MEASUREMENT_CAPABILITY = /^measure_(?:temperature|humidity|moisture|soil_moisture|pressure|luminance|co2|pm1|pm25|pm10|voc|noise|illuminance|power|voltage|current|battery)(?:\.|$)/;
const PHYSICAL_RANGES = {
  measure_temperature: [-273.15, Infinity], measure_humidity: [0, 100], measure_battery: [0, 100],
  measure_luminance: [0, Infinity], measure_illuminance: [0, Infinity], measure_co2: [0, Infinity],
  measure_pm1: [0, Infinity], measure_pm25: [0, Infinity], measure_pm10: [0, Infinity],
};
const JUMP_LIMITS = { measure_temperature: 15, measure_humidity: 35, measure_battery: 30, measure_voltage: 80 };

function evaluateHeartbeat(device, config, now = Date.now(), insights = [], adaptive = null) {
  const profile = profileForDevice(device, config.deviceProfiles?.[device.id]);
  const staleHours = adaptive?.vacation?.warningAfterHours ?? adaptive?.decision?.warningAfterHours ?? profile.staleHours ?? config.staleHours ?? 24;
  const nativeAt = timestamp(device.lastSeenAt, now);
  const native = nativeAt === null ? [] : [{ source: 'native:lastSeenAt', label: 'lastSeenAt', timestamp: nativeAt, kind: 'native', confidence: 'reported' }];
  const capabilities = capabilityEvidence(device, profile, now);
  const secondary = insights.filter(item => item?.verifiedRawEvent === true && timestamp(item.timestamp, now) !== null
    && relevantCapability(item.capability, device.capabilitiesObj?.[item.capability], profile))
    .map(item => ({ source: `insights:${item.capability}`, label: `Insights: ${item.capability} (Rohereignis)`, timestamp: timestamp(item.timestamp, now), kind: 'insights', confidence: 'indirect' }));
  const candidates = [...native, ...capabilities, ...secondary].sort((a, b) => b.timestamp - a.timestamp);
  // A recent native heartbeat wins; a newer real report can rescue an obsolete native field.
  const chosen = nativeAt !== null && now - nativeAt < staleHours * HOUR ? native[0] : candidates[0] || null;
  const ageHours = chosen ? (now - chosen.timestamp) / HOUR : null;
  const fresh = chosen !== null && ageHours < staleHours;
  const activity = adaptive?.decision ? evaluateActivity([...capabilities, ...secondary], adaptive.decision, adaptive.vacation, now) : null;
  const base = { profile, activity, lastNativeAt: nativeAt === null ? null : new Date(nativeAt).toISOString(), staleHours, source: chosen?.source || null, sourceLabel: chosen?.label || 'Keine bestätigte Quelle',
    timestamp: chosen ? new Date(chosen.timestamp).toISOString() : null, ageHours,
    confidence: chosen?.confidence || 'unknown', nativeTimestampAvailable: nativeAt !== null,
    available: typeof device.available === 'boolean' ? device.available : null, timestampMonitorable: nativeAt !== null,
    category: 'NICHT_SICHER_BEWERTBAR', status: 'unknown', problem: null };
  if (device.available === false) return { ...base,
    category: nativeAt !== null && now - nativeAt >= staleHours * HOUR ? 'ECHT_OFFLINE' : 'NICHT_SICHER_BEWERTBAR', status: 'unavailable',
    reason: 'Homey meldet das Gerät als nicht verfügbar. Das belegt keine bestimmte Hardware- oder Funkursache.',
    problem: { type: 'availability', fingerprint: 'unavailable', message: problemMessage('unavailable') } };
  if (profile.kind === 'unmonitorable') return { ...base, status: 'unsupported', category: 'APP_ODER_TREIBER_OHNE_TIMESTAMP', timestampMonitorable: false,
    reason: 'Für dieses Profil ist keine echte Gerätekommunikation per Timestamp überwachbar; Batterie und Homey-Verfügbarkeit werden getrennt geprüft.' };
  if (activity?.problem && !fresh) return { ...base, category: 'UNGEWOEHNLICH_STILL', status: 'inactive',
    reason: activity.message, problem: activity.problem };
  if (fresh) return { ...base, category: chosen.kind === 'native' ? 'LEBENSZEICHEN_OK' : 'KEIN_TIMESTAMP_ABER_AKTIV', status: 'active',
    reason: chosen.kind === 'native' ? 'Aktuelles natives Lebenszeichen vorhanden.' : `Aktuelle Zustands-/Messwertmeldung über ${chosen.label}; kein Ping- oder Funknachweis.`,
    timestampMonitorable: nativeAt !== null };
  if (adaptive?.decision?.mode === 'disabled' || adaptive?.decision?.mode === 'event_only' || adaptive?.vacation?.rule === 'pause') {
    return { ...base, category: 'EREIGNISBASIERT', status: 'events_only', problem: null,
      reason: adaptive?.vacation?.rule === 'pause' ? 'Funkstillewarnung im Urlaubsmodus für dieses Gerät pausiert.' : 'Funkstillewarnung für dieses Gerät deaktiviert; Batterie und Homey-Verfügbarkeit bleiben aktiv.' };
  }
  const configuredHours = config.deviceProfiles?.[device.id]?.warningAfterHours;
  const oldMeasurementOnly = nativeAt === null && !secondary.length && chosen?.kind === 'capability'
    && MEASUREMENT_CAPABILITY.test(chosen.source.slice('capability:'.length)) && !chosen.source.startsWith('capability:measure_battery');
  if (!oldMeasurementOnly && (nativeAt !== null || adaptive?.decision?.learningModel !== 'activity')
    && (adaptive?.decision?.mode === 'learned' || adaptive?.decision?.mode === 'manual' && configuredHours) && adaptive.decision.warningAfterHours && chosen) return { ...base,
    category: 'UNGEWOEHNLICH_STILL', status: 'stale',
    reason: adaptive.decision.mode === 'learned' ? adaptive.decision.learningModel === 'activity'
      ? `${adaptive.decision.activityDescription} Seit der gelernten Grenze fehlt ein bestätigtes Lebenszeichen; ein Offline-Zustand ist nicht bewiesen.`
      : `Dieses Gerät meldete sich bisher normalerweise etwa alle ${adaptive.decision.expectedReportHours?.toFixed(1)} h. Seit der gelernten Grenze fehlt ein bestätigtes Ereignis; ein Offline-Zustand ist nicht bewiesen.`
      : 'Die selbst gesetzte Warnschwelle wurde überschritten. Ein Offline-Zustand ist nicht bewiesen.',
    problem: { type: 'communication', fingerprint: adaptive.decision.mode === 'learned' ? 'learned_silence' : 'manual_silence',
      message: problemMessage(adaptive.decision.mode === 'learned' ? 'learned_silence' : 'manual_silence', { ageHours }) } };
  if (nativeAt !== null) return { ...base, status: 'stale',
    reason: 'Seit der Grenze kein bestätigtes Lebenszeichen; die Ursache und ein tatsächlicher Offline-Zustand sind nicht belegt.',
    problem: { type: 'communication', fingerprint: 'heartbeat_stale', message: problemMessage('heartbeat_stale', { ageHours, sourceLabel: chosen.label }) } };
  if (profile.eventDriven) return { ...base, category: !chosen ? 'NICHT_SICHER_BEWERTBAR' : ['contact', 'motion', 'safety'].includes(profile.kind) ? 'SELTEN_MELDEND' : 'APP_ODER_TREIBER_OHNE_TIMESTAMP', status: 'events_only',
    reason: 'Ein unveränderter Kontakt oder nicht benutzter Taster ist kein Offline-Beweis. Ohne Kommunikations-Timestamp nur Ereignisse, Batterie und Verfügbarkeit prüfbar.' };
  if (chosen && ['sensor', 'vacuum'].includes(profile.kind)) return { ...base, status: 'data_stale',
    reason: 'Die Zustands-/Messwertdaten sind alt. Ein Änderungszeitpunkt ist kein Kommunikations-Timestamp und beweist keinen Offline-Zustand.' };
  const hasValues = Object.values(device.capabilitiesObj || {}).some(cap => cap?.value !== null && cap?.value !== undefined);
  return { ...base, category: hasValues && !chosen ? 'APP_ODER_TREIBER_OHNE_TIMESTAMP' : 'NICHT_SICHER_BEWERTBAR',
    reason: 'Kein belastbarer Lebenszeichen-Zeitpunkt. Gespeicherte Werte und „verfügbar“ allein bestätigen keine aktuelle Kommunikation; keine automatische Fehlerwarnung.' };
}

// A fresh native heartbeat can coexist with old stored sensor measurement values.
// This is a read-only hint, not evidence of a broken radio or an alert.
function evaluateMeasurementFreshness(device, now = Date.now(), reviewAfterHours = 72, override = {}, previous = {}) {
  const kind = profileForDevice(device, override).kind;
  if (['button', 'seasonal', 'unmonitorable'].includes(kind)) return { status: 'not_applicable' };
  const measurements = Object.entries(device.capabilitiesObj || {}).filter(([id, cap]) =>
    MEASUREMENT_CAPABILITY.test(id) && cap && cap.getable !== false && cap.setable !== true &&
    (id.split('.')[0] !== 'measure_battery' || kind === 'sensor')).slice(0, 24);
  if (!measurements.length) return { status: 'not_applicable', readings: [] };
  const readings = measurements.map(([capability, cap]) => {
    const type = capability.split('.')[0];
    const at = timestamp(cap.lastUpdated, now);
    const ageHours = at === null ? null : (now - at) / HOUR;
    const threshold = type === 'measure_battery' ? 90 * 24 : reviewAfterHours;
    const [absoluteMin, absoluteMax] = PHYSICAL_RANGES[type] || [-Infinity, Infinity];
    const min = Math.max(absoluteMin, Number.isFinite(cap.min) ? cap.min : -Infinity);
    const max = Math.min(absoluteMax, Number.isFinite(cap.max) ? cap.max : Infinity);
    const sample = (previous[capability] || []).find(item => item.at < at);
    const value = Number.isFinite(cap.value) ? cap.value : null;
    const inRange = value !== null && value >= min && value <= max;
    const change = inRange && Number.isFinite(sample?.value) && at > sample.at && at - sample.at <= HOUR
      ? value - sample.value : null;
    const flags = [];
    if (value === null || at === null) flags.push('missing');
    if (value !== null && !inRange) flags.push('range');
    if (ageHours !== null && ageHours >= threshold) flags.push('stale');
    if (change !== null && Math.abs(change) >= (JUMP_LIMITS[type] ?? Infinity)) flags.push('jump');
    return { capability, type, value, at, timestamp: at === null ? null : new Date(at).toISOString(), ageHours,
      reviewAfterHours: threshold, flags, change };
  });
  const actionable = readings.filter(row => row.flags.some(flag => flag !== 'missing'));
  const latest = actionable.find(row => row.type !== 'measure_battery') || actionable[0]
    || readings.filter(row => row.at !== null && row.value !== null && (row.type !== 'measure_battery'
      || !readings.some(other => other.type !== 'measure_battery'))).sort((a, b) => b.at - a.at)[0];
  return { ...latest, readings, status: actionable.length ? 'review' : latest ? 'recent' : 'unknown', confidence: 'indirect',
    reason: 'Homey-Messwert-Zeitstempel können bei konstanten Werten alt bleiben. Der Messwert und seine Aktualisierung sind getrennt zu prüfen.' };
}

function extendSamples(previous, at, value, limit) {
  if (at === null || value === null || previous[0]?.at >= at) return previous;
  return [{ at, value }, ...previous].slice(0, limit);
}

function evaluateBattery(device, config, now = Date.now(), history = {}) {
  const entries = Object.entries(device.capabilitiesObj || {}).filter(([id, cap]) => /^measure_battery(\.|$)/.test(id)
    && typeof cap?.value === 'number' && Number.isFinite(cap.value) && cap.value >= 0 && cap.value <= 100);
  const lowest = entries.sort((a, b) => a[1].value - b[1].value)[0];
  const level = lowest ? lowest[1].value : null;
  const updatedAt = lowest ? timestamp(lowest[1].lastUpdated, now) : null;
  const alarms = Object.entries(device.capabilitiesObj || {}).filter(([id]) => /^alarm_battery(\.|$)/.test(id));
  const alarm = alarms.some(([, cap]) => cap?.value === true) ? true : alarms.some(([, cap]) => cap?.value === false) ? false : null;
  const alarmAt = Math.max(0, ...alarms.filter(([, cap]) => cap?.value === alarm).map(([, cap]) => timestamp(cap.lastUpdated, now) || 0));
  const stale = updatedAt !== null && now - updatedAt >= 90 * 24 * HOUR;
  const critical = alarm === true || (level !== null && level <= (config.batteryCriticalPercent ?? 5));
  const low = level !== null && level <= (config.batteryLowPercent ?? 20);
  const status = critical ? 'critical' : low ? 'low' : level !== null || alarm === false ? 'ok' : 'unknown';
  const samples = lowest ? extendSamples(history[lowest[0]] || [], updatedAt, level, 12) : [];
  const alarmSamples = extendSamples(history.batteryAlarm || [], alarmAt || null, alarm, 6);
  const changes = samples.slice(0, -1).map((sample, index) => sample.value - samples[index + 1].value);
  const elapsedDays = (samples[0]?.at - samples.at(-1)?.at) / (24 * HOUR);
  const drop = samples.at(-1)?.value - level;
  const dailyDrop = !stale && samples.length >= 4 && elapsedDays >= 7 && drop >= 5
    && changes.every(change => change <= 0) ? drop / elapsedDays : null;
  const previous = samples[1];
  const rapidDrop = !stale && previous && level <= previous.value - 20 && samples[0].at - previous.at <= 3 * 24 * HOUR;
  const jump = !stale && previous && Math.abs(level - previous.value) >= 30 && samples[0].at - previous.at <= 24 * HOUR;
  const alarmChanges = alarmSamples.slice(0, -1).filter((sample, index) => sample.value !== alarmSamples[index + 1].value).length;
  const lastBatteryEvidence = Math.max(alarmAt, updatedAt || 0);
  const text = level !== null ? `Batterie zuletzt ${level} %${stale ? ' (Wert älter als 90 Tage; bestätigen)' : updatedAt === null ? ' (Messzeitpunkt unbekannt)' : ''}` : 'Batteriewert unbekannt';
  return { level, alarm, alarmTimestamp: alarmAt ? new Date(alarmAt).toISOString() : null, capability: lowest?.[0] || null,
    contradiction: alarm === true && level !== null && level > (config.batteryLowPercent ?? 20),
    status, timestamp: updatedAt ? new Date(updatedAt).toISOString() : null, stale, rapidDrop: Boolean(rapidDrop), jump: Boolean(jump),
    remainingDays: dailyDrop && alarm !== true ? Math.max(0, Math.round((level - (config.batteryCriticalPercent ?? 5)) / dailyDrop)) : null,
    alarmChanges, alarmWithoutRecentReading: alarm === true && lastBatteryEvidence > 0 && now - lastBatteryEvidence >= 30 * 24 * HOUR,
    samples, alarmSamples,
    problem: ['critical', 'low'].includes(status) ? { type: 'battery', fingerprint: status, message: `${text}${alarm === true ? ' · Batteriealarm aktiv' : ''}` } : null };
}

module.exports = { HOUR, PROFILES, PROFILE_LABELS, timestamp, profileForDevice, relevantCapability, capabilityEvidence, evaluateHeartbeat, evaluateMeasurementFreshness, evaluateBattery, extendSamples };
