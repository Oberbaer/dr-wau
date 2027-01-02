'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateBatteryDevices, markDelivered } = require('../lib/battery-watchdog');
const { updateLearningState } = require('../lib/device-learning');
const { collectHeartbeatInsights } = require('../lib/heartbeat-insights');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const lastActivity = Date.parse('2026-11-03T16:41:17Z');
const now = lastActivity + 50 * DAY;
const driver = 'homey:app:com.xiaomi-mi';
const device = { id: 'synthetic-aqara-contact', driverId: `${driver}:sensor_magnet.aq2`, class: 'sensor', available: true,
  capabilities: ['alarm_contact', 'measure_battery'], capabilitiesObj: {
    alarm_contact: { value: false, lastUpdated: new Date(lastActivity).toISOString() },
    measure_battery: { value: 100, lastUpdated: '2023-06-10T18:18:20Z' },
  } };
const log = { id: `homey:device:${device.id}:alarm_contact`, ownerUri: `homey:device:${device.id}`, ownerId: 'alarm_contact', type: 'boolean' };
const events = Array.from({ length: 42 }, (_, index) => ({
  t: new Date(lastActivity - (20 - Math.floor(index / 2)) * DAY - (index % 2 === 0 ? 2 * 60000 : 0)).toISOString(),
  v: index % 2 === 0, originUri: driver,
}));

test('Aqara-shaped history detects 50 days of unusual inactivity with no native timestamp and cached 100%', async () => {
  const c = { timeline: true, repeatHours: 72 };
  const { evidence } = await collectHeartbeatInsights({ insights: { getLogs: async () => ({ log }),
    getLogEntries: async ({ resolution }) => { assert.equal(resolution, 'last30Days'); return { values: events }; } } }, [device], c, now);
  const learned = updateLearningState({}, [device], c, evidence, now);
  const first = evaluateBatteryDevices([device], {}, c, now, {}, evidence, learned);
  const [reading] = first.assessments;
  assert.equal(reading.profile.learning.confidence, 'high');
  assert.equal(reading.heartbeat.activity.severity, 'critical');
  assert.equal(reading.heartbeat.lastNativeAt, null);
  assert.equal(reading.battery.level, 100);
  assert.equal(reading.battery.stale, true);
  assert.match(first.pending[0].message, /Seit 50 Tagen keine Kontaktänderung/);
  assert.doesNotMatch(first.pending[0].message, /offline|defekt|Funkstille/i);
  markDelivered(first.state, [first.pending[0].key], now, ['timeline']);
  const withHeartbeat = { ...device, lastSeenAt: now + HOUR };
  const quiet = evaluateBatteryDevices([withHeartbeat], first.state, c, now + HOUR, {}, {}, JSON.parse(JSON.stringify(learned)));
  assert.equal(quiet.assessments[0].heartbeat.status, 'active');
  assert.equal(quiet.assessments[0].heartbeat.activity.severity, 'critical');
  assert.equal(quiet.pending.length, 0);
  const monthLater = updateLearningState(learned, [withHeartbeat], c, {}, now + 90 * DAY);
  assert.equal(monthLater.devices[device.id].activity.blockCount, 21);
  assert.equal(monthLater.devices[device.id].activity.confidence, 'high');
});

test('scarce historical contact use stays uncertain and vacation pauses only the activity warning', () => {
  const evidence = { [device.id]: events.slice(-2).map(row => ({ capability: 'alarm_contact', timestamp: Date.parse(row.t), verifiedRawEvent: true })) };
  const sparse = updateLearningState({}, [device], {}, evidence, now);
  const result = evaluateBatteryDevices([device], {}, {}, now, {}, evidence, sparse);
  assert.equal(result.assessments[0].heartbeat.activity.status, 'unknown');
  assert.deepEqual(result.pending, []);
  const vacation = evaluateBatteryDevices([device], {}, { vacation: { enabled: true } }, now, {}, {}, sparse);
  assert.equal(vacation.assessments[0].heartbeat.activity.status, 'paused');
});
