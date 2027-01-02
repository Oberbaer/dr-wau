'use strict';

const { localDay } = require('../backup/lib/scheduler');
const { notificationRoutes } = require('./battery-watchdog');
const { groupProblems, fromReport, casesFromBackup } = require('./problem-center');
const { readResources } = require('./context-diagnostics');
const { zoneMap, isZoneExcluded } = require('./zone-exclusions');

const KEY = 'production_monitor_v1';
const HOUR = 3600000;
const FRESH = { $cache: false, $updateCache: false, $timeout: 10000 };
const levels = ['critical', 'high', 'medium', 'low'];
const labels = { critical: 'kritisch', high: 'hoch', medium: 'mittel', low: 'niedrig' };
const repeat = { critical: 24, high: 72, medium: 168, low: 168 };
const open = row => !['resolved', 'unverified', 'ignored', 'expected', 'acknowledged'].includes(row.phase);
const due = (previous, now, hours) => !previous || now - previous >= hours * HOUR;

function messagePlan(receipt, rows, now) {
  const day = localDay(now);
  const active = rows.filter(open);
  const opening = !receipt.opened;
  const daily = day.minutes >= 18 * 60 && receipt.daily !== day.date;
  const weekly = daily && day.weekday === '0' && receipt.weekly !== day.date;
  const selected = rows.filter(row => {
    const sent = receipt.cases?.[row.id];
    if (row.phase === 'resolved') return sent && !sent.resolved;
    if (!open(row)) return false;
    if (opening) return true;
    if (row.priority === 'low') return weekly;
    if (row.priority === 'medium' && !daily) return false;
    return !sent || sent.resolved || levels.indexOf(row.priority) < levels.indexOf(sent.priority)
      || due(sent.at, now, repeat[row.priority]);
  });
  if (!opening && !selected.length && !weekly) return { daily, weekly, day };
  const counts = levels.map(key => active.filter(row => row.priority === key).length+' '+labels[key]).join(', ');
  const recovered = selected.filter(row => row.phase === 'resolved');
  const examples = selected.filter(open).sort((a,b) => levels.indexOf(a.priority)-levels.indexOf(b.priority))
    .slice(0,3).map(row => [row.target, row.title?.de].filter(Boolean).join(' – '));
  const title = opening ? 'Eröffnungsbericht' : weekly ? 'Wochenbericht' : daily ? 'Tagesbericht' : 'Aktuelle Meldungen';
  const parts = [title, 'Offen: '+counts, ...examples];
  if (recovered.length) parts.push('Bestätigt behoben ('+recovered.length+'): '+recovered.slice(0,3).map(row=>row.target).join(', '));
  return { selected, daily, weekly, day, text: ('Dr. Wau · '+parts.join(' · ')).slice(0,850) };
}

async function deliver(app, state, rows, now) {
  const context = {};
  for (const route of notificationRoutes(app.watchdogConfig)) {
    const receipt = state.routes[route] ||= { cases: {} };
    if (receipt.retryAt > now) continue;
    const plan = messagePlan(receipt, rows, now);
    if (plan.text) {
      try {
        if (await app.deliverWatchdogRoute(route, plan.text, context) === false) continue;
      } catch {
        state.stats.deliveryErrors++;
        receipt.retryAt = now + 15 * 60000;
        await app.homey.settings.set(KEY, state);
        continue;
      }
      receipt.opened ||= now;
      receipt.lastSent = now;
      for (const row of plan.selected) receipt.cases[row.id] = { at: now, priority: row.priority, resolved: row.phase === 'resolved' };
      state.stats.deliveries++;
    }
    if (plan.daily) receipt.daily = plan.day.date;
    if (plan.weekly) receipt.weekly = plan.day.date;
    for (const [id, entry] of Object.entries(receipt.cases)) if (now-entry.at > 90*24*HOUR) delete receipt.cases[id];
    await app.homey.settings.set(KEY, state);
  }
}

function activeCases(app, state, now) {
  const settings = app.homey.settings;
  const history = settings.get('diagnosis_health_history_v1') || {};
  const rows = new Map();
  function add(row) {
    const annotation = app.findingAnnotations?.[row.id] || row.annotation;
    if (row.ignored || annotation?.ignored || annotation?.priority === 'unimportant' || ['resolved','expected','acknowledged'].includes(annotation?.status)) return;
    const priority = levels.includes(annotation?.priority) ? annotation.priority : row.priority;
    if (levels.includes(priority)) rows.set(row.id,{...row,priority});
  }
  for (const row of Object.values(history.health || {})) if (row.phase === 'resolved') add(row);
  for (const row of groupProblems(fromReport(app.getReport()))) if (!['unavailable_device','inactive_app'].includes(row.kind)) add(row);
  for (const row of Object.values(settings.get('diagnosis_device_history_v1') || {})) if (row.kind !== 'unavailable_device') add(row);
  for (const row of Object.values(history.context || {})) add(row);
  for (const row of Object.values(state.fast || {})) add(row);
  for (const row of Object.values(state.apps || {})) add(row);
  const backup = app.backupDiagnosis(now);
  for (const row of casesFromBackup(backup,new Date(now).toISOString())) add(row);
  if (backup.status === 'ok') add({id:'backup:schedule',target:'Backup Center',priority:'medium',phase:'resolved'});
  return [...rows.values()];
}

function availability(devices,zones,config,previous) {
  const rows = {};
  const ignored = new Set(config.ignoredDeviceIds);
  const excluded = new Set(config.ignoredZoneIds);
  for (const device of Object.values(devices)) {
    if (ignored.has(device.id) || isZoneExcluded(device.zone,zones,excluded) || config.deviceProfiles[device.id]?.mode === 'disabled') continue;
    const id = 'unavailable_device:'+device.id;
    if (device.available !== false && !(previous[id] && device.available === true)) continue;
    rows[id] = {id,kind:'unavailable_device',target:device.name,priority:'critical',phase:device.available ? 'resolved' : 'existing',
      title:{de:'Homey meldet das Gerät als nicht verfügbar'}};
  }
  return rows;
}

async function tick(app, now = Date.now()) {
  const state = app.homey.settings.get(KEY) || { stats:{since:now,deliveries:0,deliveryErrors:0,availability:0,devices:0,health:0,errors:0}, routes:{}, samples:[] };
  const stats = state.stats;
  const backup = app.backupDiagnosis(now);
  const backupKey = [backup.status,backup.lastAttempt,backup.lastSuccess].join('|');
  const day = localDay(now);
  const digestDue = day.minutes >= 1080 && notificationRoutes(app.watchdogConfig).some(route=>state.routes[route]?.daily !== day.date);
  const retryDue = Object.values(state.routes).some(route=>route.retryAt && route.retryAt <= now);
  if (!due(stats.lastAvailability,now,.25) && !due(stats.lastDevices,now,1) && !due(stats.lastHealth,now,6)
    && state.backupKey === backupKey && !digestDue && !retryDue) return;
  if (state.retryAfter > now) return;
  const failures = [];
  async function check(name, operation) {
    try { await operation(); }
    catch { failures.push(name); }
  }
  try {
    const api = await app.ensureApi();
    if (due(stats.lastAvailability,now,.25)) await check('availability', async () => {
      await app.withDiagnosticWork(async () => {
        const devices = await api.call({method:'GET',path:'/api/manager/devices/device/',$timeout:10000});
        state.fast = availability(devices,zoneMap(await api.zones.getZones(FRESH)),app.watchdogConfig,state.fast||{});
      });
      stats.lastAvailability = now;
      stats.availability++;
    });
    if (due(stats.lastDevices,now,1)) await check('devices', async () => {
      await app.runBatteryWatchdog('schedule');
      const apps = await api.apps.getApps(FRESH);
      const current = {};
      for (const a of Object.values(apps)) {
        const id='inactive_app:'+a.id;
        const failed=a.enabled!==false && (a.crashed || ['stopped','crashed','error','killed'].includes(a.state));
        if (failed || state.apps?.[id] && a.state==='running') current[id]={id,target:a.name,priority:'high',
          title:{de:'Aktivierte App läuft nicht'},phase:failed?'existing':'resolved'};
      }
      state.apps=current;
      state.resources=await readResources(api,app.memoryWarnings,state.resources);
      stats.lastDevices=now;
      stats.devices++;
    });
    if (due(stats.lastHealth,now,6)) await check('health', async () => {
      const report=await app.runScan('schedule');
      if (!report.changes?.complete) throw Error('Automation Health inventory incomplete');
      stats.lastHealth=now;
      stats.health++;
    });
    if (!app.watchdogConfig.enabled || !app.watchdogConfig.production) return;
    const rows=activeCases(app,state,now);
    stats.open=Object.fromEntries(levels.map(level=>[level,rows.filter(row=>open(row)&&row.priority===level).length]));
    for(const route of Object.values(state.routes)) if(route.retryAt<=now) delete route.retryAt;
    await deliver(app,state,rows,now);
    state.backupKey=backupKey;
    const memory = app.getBackupDiagnostics();
    state.samples.push({at:now,startedAt:memory.startedAt,heap:memory.memory?.heapUsed,warnings:app.memoryWarnings,
      backup:backup.status,lastBackup:backup.lastSuccess,deliveries:stats.deliveries,
      availability:stats.availability,devices:stats.devices,health:stats.health});
    state.samples=state.samples.slice(-196);
    stats.failedChecks=failures;
    if (failures.length) throw Error('Diagnose unvollständig: '+failures.join(', '));
    state.retryAfter=0;
  } catch(error) {
    stats.errors++;
    state.retryAfter=now+5*60000;
    throw error;
  } finally { await app.homey.settings.set(KEY,state); }
}
module.exports={tick,messagePlan,deliver,availability};
