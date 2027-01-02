'use strict';

const { timestamp, HOUR } = require('./heartbeat');
const { localDay } = require('../backup/lib/scheduler');
const severity = { critical: 5, high: 4, medium: 3, low: 2, info: 1 };
const label = (en, de) => ({ en, de });
const compare = (a, b) => severity[b.priority] - severity[a.priority] || a.id.localeCompare(b.id);
const DAY = 24 * HOUR;
const possibleCauses = {
  activity: label('Changed usage, battery, sensor or event delivery.', 'Geänderte Nutzung, Batterie, Sensor oder Ereignisübertragung.'),
  unavailable_device: label('Power, connectivity or the owning app.', 'Stromversorgung, Verbindung oder zugehörige App.'),
  battery: label('Aging battery, retained value or conflicting driver reports.', 'Alternde Batterie, gespeicherter Wert oder widersprüchliche Treibermeldung.'),
  measurement: label('Stable conditions, driver update policy or sensor issue.', 'Konstante Bedingungen, Meldeverhalten des Treibers oder Sensorproblem.'),
};

function fromReport(report) {
  if (!report) return [];
  return [...(report.findings || []), ...(report.ignoredFindings || [])].map(finding => {
    const cause = finding.cause;
    const kind = cause?.type || finding.code;
    const target = cause?.name || finding.flow?.name || finding.subject;
    const archived = finding.flow?.archived === true;
    return { id: cause ? `${kind}:${cause.id}` : `finding:${finding.id}`, kind, target, room: cause?.room,
      priority: archived ? 'info' : finding.effectiveSeverity || finding.severity,
      title: finding.title, recommendation: finding.recommendation, targetId: cause?.id || finding.flow?.id,
      flow: finding.flow, detail: finding.title, evidence: finding.subject,
      annotation: finding.annotation, ignored: finding.ignored === true || archived, checkedAt: report.generatedAt,
      confidence: finding.confidence, source: 'health' };
  });
}

function fromDevices(assessments, zones, report, at) {
  const found = [];
  const comparable = new Map();
  for (const device of assessments) {
    const { id, name, heartbeat, battery, measurement } = device;
    const base = { targetId: id, target: name, room: zones[device.zone]?.name, checkedAt: at, source: 'watchdog',
      affected: report?.deviceFlows?.[id] || [] };
    const add = (kind, priority, title, recommendation, proof, extra = {}) => found.push({ ...base,
      id: `${kind}:${id}`, kind, priority, title, recommendation, evidence: proof, ...extra });
    if (heartbeat.problem?.type === 'availability') add('unavailable_device', 'critical',
      label('Device unavailable', 'Gerät nicht verfügbar'), label('Check power, range and device app.', 'Stromversorgung, Reichweite und Geräte-App prüfen.'),
      label('Homey reports unavailable.', 'Homey meldet das Gerät als nicht verfügbar.'));
    if (heartbeat.problem?.type === 'communication') add('communication', 'high',
      label('Device has no recent report', 'Seit längerer Zeit keine bestätigte Meldung'),
      label('Check the reported communication time and the sensor.', 'Meldezeitpunkt und Sensor prüfen.'), heartbeat.timestamp);
    const activity = heartbeat.activity;
    if (activity?.problem) add('activity', activity.severity === 'warning' ? 'medium' : activity.severity,
      label('Unusual contact inactivity', 'Ungewöhnlich lange ohne Kontaktänderung'),
      label('Check the contact sensor and its battery.', 'Kontaktsensor und Batterie prüfen.'),
      label(`No contact change for ${Math.floor(activity.ageHours / 24)} days.`, `Seit ${Math.floor(activity.ageHours / 24)} Tagen keine Kontaktänderung.`),
      { confidence: activity.confidence, detail: activity.timestamp });
    if (battery.problem || battery.stale || battery.rapidDrop || battery.jump || battery.alarmChanges >= 2) add('battery',
      battery.status === 'critical' ? 'critical' : battery.status === 'low' || battery.rapidDrop ? 'medium' : 'low',
      battery.contradiction ? label('Battery alarm despite high percentage', 'Batteriealarm trotz hohem Prozentwert') : label('Battery needs review', 'Batterie prüfen'),
      label('Verify a fresh battery reading and battery alarm.', 'Aktuellen Batteriewert und Batteriealarm prüfen.'),
      label(`${battery.level ?? '?'}% · ${battery.timestamp || 'no timestamp'}${battery.alarmWithoutRecentReading ? ' · No recent battery report after alarm' : ''}`,
        `${battery.level ?? '?'} % · ${battery.timestamp || 'kein Zeitstempel'}${battery.alarmWithoutRecentReading ? ' · Nach dem Alarm keine aktuelle Batteriemeldung' : ''}`));
    for (const row of measurement.readings || []) {
      const flags = row.flags.filter(flag => flag !== 'missing');
      if (!flags.length || row.type === 'measure_battery') continue;
      const titles = { stale: label('Old reading', 'Alter Messwert'), range: label('Implausible reading', 'Unplausibler Messwert'), jump: label('Sudden reading change', 'Auffälliger Messwertsprung') };
      const kind = 'measurement';
      add(kind, flags.includes('range') ? 'medium' : 'low', label('Sensor readings need review', 'Sensormesswerte prüfen'),
        label('Compare readings and check when this specific value last changed.', 'Messwerte vergleichen und die letzte Änderung dieser Messgröße prüfen.'),
        `${row.capability} · ${row.value ?? '?'} · ${row.timestamp || '–'}`, { detail: titles[flags[0]], confidence: 'indirect' });
      const peerKey = `${device.zone || ''}|${row.type}|${flags[0]}`;
      if (!comparable.has(peerKey)) comparable.set(peerKey, []);
      comparable.get(peerKey).push({ device, row });
    }
  }
  for (const [key, peers] of comparable) {
    const distinct = new Set(peers.map(({ device }) => device.id));
    if (!peers[0].device.zone || distinct.size < 3) continue;
    const [, type] = key.split('|');
    found.push({ id: `peer:${key}`, kind: 'peer', source: 'watchdog', priority: 'low', checkedAt: at,
      room: zones[peers[0].device.zone]?.name, target: type, confidence: 'hypothesis',
      title: label('Several comparable readings need review', 'Mehrere vergleichbare Messwerte auffällig'),
      recommendation: label('Check whether a common driver or local condition explains the readings.', 'Gemeinsamen Treiber und Umgebungsbedingungen prüfen.'),
      evidence: [...new Set(peers.map(({ device }) => device.name))].join(', ') });
  }
  return found;
}

function backupHealth(schedule, now, targetPresent) {
  const lastSuccess = timestamp(schedule?.lastRun, now);
  const local = localDay(now);
  const [hours, minutes] = String(schedule?.time || '').split(':').map(Number);
  const expected = Array.from({ length: 8 }, (_, offset) => localDay(now - offset * DAY)).find((day, offset) =>
    schedule?.weekdays?.includes(day.weekday) && (offset > 0 || local.minutes >= hours * 60 + minutes + 60));
  const skipped = schedule?.enabled && expected && (!schedule.attemptDate || schedule.attemptDate < expected.date)
    && (!schedule.lastSuccessDate || schedule.lastSuccessDate < expected.date) && !(lastSuccess !== null && localDay(lastSuccess).date >= expected.date);
  const error = String(schedule?.lastError || '');
  const lastFailure = /memory pressure|speicherdruck|speicherknappheit/i.test(error) ? label('Homey reported memory pressure.', 'Homey meldete Speicherdruck.')
    : /connection|connect|timeout|zeit.?limit|verbindung/i.test(error) ? label('Backup connection failed or timed out.', 'Verbindung zur Sicherung fehlgeschlagen oder Zeitlimit erreicht.')
      : error ? label('Backup Center recorded an error. Open the backup details.', 'Backup Center hat einen Fehler erfasst. Sicherungsdetails öffnen.') : null;
  return { enabled: schedule?.enabled === true, time: schedule?.time || null, status: !schedule?.enabled ? 'disabled'
    : targetPresent === false ? 'missing_target' : skipped ? 'missed' : schedule.lastStatus || 'unverified',
    lastSuccess: lastSuccess === null ? null : new Date(lastSuccess).toISOString(), ageHours: lastSuccess === null ? null : (now - lastSuccess) / HOUR,
    lastAttempt: schedule?.lastAttempt || null, attempts: schedule?.attempts || 0, lastFailure,
    target: !schedule?.targetId || targetPresent === false ? 'missing' : schedule.lastSuccessTarget === schedule.targetId && schedule.lastStatus === 'ok' ? 'last_upload_ok' : 'unverified' };
}

function casesFromBackup(backup, at) {
  if (!['missed', 'missing_target', 'error'].includes(backup.status)) return [];
  const titles = { missed: label('Scheduled backup did not start', 'Geplante Sicherung ausgeblieben'),
    error: label('Scheduled backup failed', 'Geplante Sicherung fehlgeschlagen'),
    missing_target: label('Backup target is missing', 'Sicherungsziel fehlt') };
  return [{ id: 'backup:schedule', kind: 'backup', source: 'backup', target: 'Backup Center', priority: backup.attempts >= 3 ? 'high' : 'medium',
    title: titles[backup.status], evidence: backup.lastFailure || backup.lastAttempt, checkedAt: at,
    recommendation: label('Open Backup Center to inspect the last attempt and target.', 'Letzten Versuch und Ziel im Backup Center prüfen.') }];
}

function groupProblems(items) {
  const groups = new Map();
  for (const item of [...items].sort((a, b) => Number(a.ignored === true) - Number(b.ignored === true) || compare(a, b))) {
    let problem = groups.get(item.id);
    if (!problem) {
      problem = { ...item, possibleCauses: possibleCauses[item.kind], affected: [], details: [] };
      groups.set(item.id, problem);
    }
    problem.room ||= item.room;
    if (item.checkedAt > problem.checkedAt) problem.checkedAt = item.checkedAt;
    if (item.flow?.enabled && !item.flow.archived) problem.affected.push(item.flow);
    if (item.affected) problem.affected.push(...item.affected);
    if (problem.details.length < 60) problem.details.push(item);
  }
  for (const problem of groups.values()) problem.affected = [...new Map(problem.affected.map(flow => [flow.id, flow])).values()];
  return [...groups.values()].sort(compare);
}

function updateHistory(previous = {}, current, at, canResolve = () => false, record = true) {
  const next = {};
  const now = Date.parse(at);
  for (const problem of current) {
    const prior = previous[problem.id];
    const same = prior?.lastSeen === at;
    next[problem.id] = { id: problem.id, firstSeen: prior?.firstSeen || at, lastSeen: at, priority: problem.priority,
      repeats: (prior?.repeats || 0) + (record && !same ? 1 : 0), kind: problem.kind, target: problem.target, targetId: problem.targetId,
      title: problem.title, source: problem.source, phase: !prior || prior.phase === 'resolved' ? 'new'
        : severity[problem.priority] > severity[prior.priority] ? 'worsened' : same ? prior.phase : 'existing' };
  }
  for (const old of Object.values(previous)) {
    if (next[old.id] || now - Date.parse(old.lastSeen) > 90 * DAY) continue;
    next[old.id] = old.phase === 'resolved' ? old : canResolve(old) ? { ...old, phase: 'resolved', resolvedAt: at }
      : { ...old, phase: 'unverified' };
  }
  return Object.fromEntries(Object.values(next).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || compare(a, b)).slice(0, 800).map(row => [row.id, row]));
}

function displayProblems(items, histories, annotations, now) {
  const problems = groupProblems(items).map(problem => {
    const history = histories[problem.source]?.[problem.id];
    const annotation = annotations[problem.id] || problem.annotation;
    return { ...problem, firstSeen: history?.firstSeen || problem.checkedAt, lastSeen: problem.checkedAt,
      durationHours: Math.max(0, (now - Date.parse(history?.firstSeen || problem.checkedAt)) / HOUR), repeats: history?.repeats || 0,
      phase: problem.ignored || annotation?.ignored ? 'ignored' : annotation?.status && annotation.status !== 'open' ? annotation.status : history?.phase || 'new',
      annotation, priority: annotation?.priority && severity[annotation.priority] ? annotation.priority : problem.priority };
  });
  const shown = new Set(problems.map(problem => problem.id));
  for (const history of Object.values(histories)) {
    for (const row of Object.values(history || {})) {
      if (shown.has(row.id)) continue;
      shown.add(row.id);
      problems.push({ ...row, phase: row.phase === 'resolved' ? 'resolved' : 'unverified', details: [], affected: [] });
    }
  }
  return problems.sort(compare);
}

module.exports = { fromReport, fromDevices, backupHealth, casesFromBackup, groupProblems, updateHistory, displayProblems };
