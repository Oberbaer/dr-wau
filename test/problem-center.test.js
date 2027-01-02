'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeSnapshot } = require('../lib/analyzer');
const { evaluateBattery, evaluateMeasurementFreshness } = require('../lib/heartbeat');
const { fromReport, fromDevices, groupProblems, updateHistory, backupHealth, casesFromBackup } = require('../lib/problem-center');
const { normalizeRules, diagnoseContext } = require('../lib/context-diagnostics');

const now = Date.parse('2026-12-23T12:00:00Z');
const at = new Date(now).toISOString();
const date = hours => new Date(now - hours * 3600000).toISOString();
const device = { id: 'sensor', available: false, name: 'Test sensor', zone: 'room' };

test('one unavailable device groups the diagnostics and 30 distinct active Flow references', () => {
  const normalFlows = Array.from({ length: 31 }, (_, index) => ({ id: `flow-${index}`, name: index === 30 ? 'ALT_Backup' : `Flow ${index}`,
    enabled: index !== 30, trigger: { id: 'homey:device:sensor:changed' }, actions: [{ id: 'homey:manager:flow:noop' }] }));
  const report = analyzeSnapshot({ normalFlows, devices: [device], zones: [{ id: 'room', name: 'Test room' }], generatedAt: at });
  const detections = fromDevices([{ ...device, heartbeat: { problem: { type: 'availability' } }, battery: {}, measurement: {} }], {}, report, at);
  const [unavailable] = groupProblems([...fromReport(report), ...detections]).filter(row => row.kind === 'unavailable_device');
  assert.equal(unavailable.affected.length, 30);
  assert.equal(unavailable.priority, 'critical');
  assert.equal(unavailable.room, 'Test room');
  assert.ok(unavailable.details.some(detail => detail.flow?.archived && detail.priority === 'info'));
});

test('case history identifies worsening, incomplete coverage and independently confirmed recovery', () => {
  const start = [{ id: 'problem', priority: 'medium' }];
  const previous = updateHistory({}, start, date(5));
  const worse = updateHistory(previous, [{ ...start[0], priority: 'high' }], date(2));
  assert.equal(worse.problem.phase, 'worsened');
  assert.equal(worse.problem.repeats, 2);
  assert.equal(worse.problem.firstSeen, date(5));
  assert.equal(updateHistory(worse, [], date(1)).problem.phase, 'unverified');
  assert.equal(updateHistory(worse, [], at, () => true).problem.phase, 'resolved');
});

test('per-capability ranges and jumps coexist with newer unrelated measurements', () => {
  const sensor = { id: 'values', lastSeenAt: at, capabilitiesObj: {
    measure_humidity: { value: 104, lastUpdated: date(100) }, measure_temperature: { value: 36, lastUpdated: date(0.5) },
    measure_power: { value: -80, lastUpdated: date(0.25) },
  } };
  const readings = evaluateMeasurementFreshness(sensor, now, 72, {}, { measure_temperature: [{ at: Date.parse(date(1)), value: 20 }] }).readings;
  assert.deepEqual(readings.map(row => row.flags), [['range', 'stale'], ['jump'], []]);
});

test('battery alarm overrides cached 100 percent and trends require real timestamped samples', () => {
  const caps = { measure_battery: { value: 100, lastUpdated: date(2000) }, alarm_battery: { value: true, lastUpdated: date(2) } };
  assert.equal(evaluateBattery({ capabilitiesObj: caps }, {}, now).contradiction, true);
  assert.equal(evaluateBattery({ capabilitiesObj: caps }, {}, now).status, 'critical');
  assert.equal(evaluateBattery({ capabilitiesObj: caps }, {}, now).remainingDays, null);
  caps.alarm_battery.value = false;
  caps.measure_battery = { value: 50, lastUpdated: date(1) };
  const samples = [1, 4, 9].map((days, index) => ({ at: Date.parse(date(days * 24)), value: 52 + index * 6 }));
  const next = evaluateBattery({ capabilitiesObj: caps }, {}, now, { measure_battery: samples });
  assert.ok(next.remainingDays > 0);
});

test('backup failure retains the older successful receipt', () => {
  const backup = backupHealth({ enabled: true, time: '02:02', weekdays: ['3'], targetId: 'target', attempts: 3,
    attemptDate: '2026-12-23', lastStatus: 'error', lastRun: date(24), lastAttempt: date(8) }, now, true);
  assert.equal(backup.status, 'error');
  assert.equal(backup.lastSuccess, date(24));
  assert.equal(casesFromBackup(backup, at)[0].priority, 'high');
});

test('a configured contradiction needs a known pairing, timestamps, and elapsed grace time', () => {
  const rules = normalizeRules([{ id: 'example', name: 'Contact and lock', graceMinutes: 15,
    when: { device: 'door', capability: 'alarm_contact', value: true },
    expect: { device: 'lock', capability: 'locked', value: false } }]);
  const lock = { name: 'Synthetic lock', capabilitiesObj: { locked: { value: true, lastUpdated: date(2) } } };
  const door = { name: 'Synthetic contact', capabilitiesObj: { alarm_contact: { value: true, lastUpdated: date(0.1) } } };
  assert.equal(diagnoseContext({ lock, door }, {}, {}, rules, now, () => false).findings.length, 0);
  door.capabilitiesObj.alarm_contact.lastUpdated = date(0.5);
  assert.equal(diagnoseContext({ lock, door }, {}, {}, rules, now, () => false).findings.length, 1);
  assert.equal(diagnoseContext({ lock, door }, {}, {}, [], now, () => false).findings.length, 0);
});
