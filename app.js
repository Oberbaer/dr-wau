'use strict';

const Homey = require('homey');
const { HomeyAPI } = require('homey-api');
const { analyzeSnapshot, applyFindingAnnotations, findingId, compactFlow } = require('./lib/analyzer');
const { evaluateBatteryDevices, isWatchedDevice, markDelivered, normalizeConfig, notificationRoutes } = require('./lib/battery-watchdog');
const { isZoneExcluded, zoneMap } = require('./lib/zone-exclusions');
const { collectHeartbeatInsights } = require('./lib/heartbeat-insights');
const { updateLearningState } = require('./lib/device-learning');
const { isVacationActive, vacationExpiryDelay } = require('./lib/vacation');
const { notificationPrefix } = require('./lib/watchdog-messages');
const { fromReport, fromDevices, backupHealth, casesFromBackup, groupProblems, updateHistory, displayProblems } = require('./lib/problem-center');
const { diagnoseContext, readResources } = require('./lib/context-diagnostics');
const production = require('./lib/production-monitor');
const BackupApp = require('./backup/app');
const migration = require('./lib/config-migration');

const REPORT_SETTING = 'latest_report_v1';
const ANNOTATIONS_SETTING = 'finding_annotations_v1';
const PRIORITIES = new Set(['auto', 'critical', 'high', 'medium', 'low', 'unimportant']);
const STATUSES = new Set(['open', 'acknowledged', 'expected', 'resolved']);
const WATCHDOG_CONFIG_SETTING = 'battery_watchdog_config_v1';
const LEGACY_WATCHDOG_STATE_SETTING = 'battery_watchdog_state_v1';
const WATCHDOG_STATE_SETTING = 'battery_watchdog_state_v2';
const WATCHDOG_STATUS_SETTING = 'battery_watchdog_status_v1';
const LEARNING_SETTING = 'device_learning_state_v1';
const OBSERVATIONS_SETTING = 'device_observations_v1';
const CASE_HISTORY_HEALTH = 'diagnosis_health_history_v1';
const CASE_HISTORY_DEVICES = 'diagnosis_device_history_v1';
const DIAGNOSIS_DELIVERY = 'diagnosis_delivery_v1';
const DAY = 24 * 3600000;
const FRESH_READ = { $cache: false, $updateCache: false, $timeout: 10000 };

function restoreBaseReport(report) {
  if (!report) return null;
  const unique = new Map();
  for (const finding of [...(report.findings || []), ...(report.ignoredFindings || [])]) {
    const clean = { ...finding };
    delete clean.annotation;
    delete clean.effectiveSeverity;
    delete clean.ignored;
    clean.id = clean.id || findingId(clean);
    unique.set(clean.id, clean);
  }
  return {
    ...report,
    score: report.originalScore || report.score,
    findings: [...unique.values()],
    ignoredFindings: undefined,
    management: undefined,
    originalScore: undefined,
  };
}

class DrWauApp extends Homey.App {
  async onInit() {
    this.latestBaseReport = restoreBaseReport(this.homey.settings.get(REPORT_SETTING));
    this.findingAnnotations = this.homey.settings.get(ANNOTATIONS_SETTING) || {};
    this.scanPromise = null;
    this.watchdogPromise = null;
    this.watchdogConfig = normalizeConfig(this.homey.settings.get(WATCHDOG_CONFIG_SETTING) || { timeline: false });
    this.watchdogStatus = this.homey.settings.get(WATCHDOG_STATUS_SETTING) || null;
    this.learningState = this.homey.settings.get(LEARNING_SETTING) || { schema: 1, devices: {} };
    this.vacationExpiryStopped = false;
    await this.expireVacationIfDue();
    this.scheduleVacationExpiry();

    try {
      this.api = await HomeyAPI.createAppAPI({ homey: this.homey });
    } catch (error) {
      this.error('Could not initialize Homey Web API:', error);
      this.api = null;
    }

    this.homey.flow.getActionCard('run_health_scan').registerRunListener(async () => {
      await this.runScan('flow');
      return true;
    });

    this.homey.flow.getActionCard('run_battery_watchdog').registerRunListener(async () => {
      return (await this.runBatteryWatchdog('flow')).ok;
    });
    this.homey.flow.getActionCard('watchdog_vacation_on').registerRunListener(async () => { await this.setVacation(true); return true; });
    this.homey.flow.getActionCard('watchdog_vacation_off').registerRunListener(async () => { await this.setVacation(false); return true; });
    this.homey.flow.getConditionCard('watchdog_vacation_active').registerRunListener(async () => isVacationActive(this.watchdogConfig.vacation));

    this.watchdogWarningTrigger = this.homey.flow.getTriggerCard('battery_watchdog_warning');

    this.homey.flow.getConditionCard('health_score_below').registerRunListener(async ({ score }) => {
      if (!this.latestBaseReport) await this.runScan('flow-condition');
      return Number(this.getReport()?.score?.overall ?? 100) < Number(score);
    });

    try {
      await BackupApp.prototype.onInit.call(this);
    } catch (error) {
      this.onUninit();
      throw error;
    }
    this.scheduleBatteryWatchdog();
    this.log('Dr. Wau initialized');
  }

  onUninit() {
    this.vacationExpiryStopped = true;
    if (this.watchdogTimer) this.homey.clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    if (this.vacationTimer) this.homey.clearTimeout(this.vacationTimer);
    this.vacationTimer = null;
    BackupApp.prototype.onUninit.call(this);
  }

  exportMigration() {
    return migration.createExport(migration.readSettings(this.homey.settings), { sourceAppId: migration.APP_ID,
      sourceVersion: this.homey.app?.manifest?.version || require('./package.json').version });
  }

  previewMigration(document) {
    const plan = migration.planMigration(document);
    this.migrationPreview = { token: plan.previewToken, expiresAt: Date.now() + 10 * 60 * 1000 };
    return { summary: plan.summary, previewToken: plan.previewToken };
  }

  async importMigration(body = {}) {
    const plan = migration.planMigration(body.document);
    if (body.confirmed !== true || !this.migrationPreview || this.migrationPreview.expiresAt < Date.now()
      || this.migrationPreview.token !== plan.previewToken || body.previewToken !== plan.previewToken)
      throw Error('Preview this file and explicitly confirm the import first.');
    if (this.migrationImportBusy || this.watchdogPromise || this.scanPromise || this.scheduler?.busy
      || [...(this.jobs?.items?.values() || [])].some(job => job.status === 'running')
      || this.watchdogConfig.enabled || notificationRoutes(this.watchdogConfig).length
      || this.watchdogConfig.vacation.enabled || this.homey.settings.get('schedule')?.enabled)
      throw Error('Stop automatic checks, notifications, vacation, backup schedules and running jobs before importing.');
    this.migrationImportBusy = true;
    try {
      const summary = await migration.applyMigration(this.homey.settings, plan);
      this.watchdogConfig = normalizeConfig(this.homey.settings.get(WATCHDOG_CONFIG_SETTING));
      this.learningState = this.homey.settings.get(LEARNING_SETTING) || { schema: 1, devices: {} };
      this.findingAnnotations = this.homey.settings.get(ANNOTATIONS_SETTING) || {};
      this.writeClient = null;
      this.scheduleBatteryWatchdog();
      this.scheduleVacationExpiry();
      this.migrationPreview = null;
      return { imported: true, summary };
    } finally { this.migrationImportBusy = false; }
  }

  scheduleBatteryWatchdog() {
    if (this.watchdogTimer) this.homey.clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    this.nextWatchdogAt = null;
    if (!this.watchdogConfig.enabled) return;
    const interval = this.watchdogConfig.production ? 60000 : this.watchdogConfig.checkHours * 3600000;
    this.nextWatchdogAt = Date.now() + interval;
    this.watchdogTimer = this.homey.setInterval(() => {
      this.nextWatchdogAt = Date.now() + interval;
      this.runScheduledDiagnostics().catch(error => this.error('Scheduled diagnostics failed:', error));
    }, interval);
  }

  async runScheduledDiagnostics() {
    if (this.scheduler?.busy || this.network?.busy || this.exportBusy || this.productionWork) return;
    if (this.watchdogConfig.production) {
      this.productionWork = production.tick(this);
      try { await this.productionWork; } finally { this.productionWork = null; }
      return;
    }
    try { await this.runBatteryWatchdog('schedule'); }
    finally {
      const last = Date.parse(this.latestBaseReport?.generatedAt);
      if ((!Number.isFinite(last) || Date.now() - last >= DAY) && this.watchdogConfig.enabled && !this.scheduler?.busy) {
        await this.runScan('schedule');
      }
      await this.deliverDiagnosisMessages();
    }
  }

  scheduleVacationExpiry() {
    if (this.vacationTimer) this.homey.clearTimeout(this.vacationTimer);
    this.vacationTimer = null;
    if (this.vacationExpiryStopped) return;
    const delay = vacationExpiryDelay(this.watchdogConfig.vacation, Date.now());
    if (delay === null) return;
    const timer = this.homey.setTimeout(async () => {
      if (this.vacationExpiryStopped || this.vacationTimer !== timer) return;
      this.vacationTimer = null;
      try { await this.expireVacationIfDue(); }
      catch (error) { this.error('Vacation expiry failed:', error); }
      this.scheduleVacationExpiry();
    }, delay);
    this.vacationTimer = timer;
  }

  async expireVacationIfDue(now = Date.now()) {
    if (vacationExpiryDelay(this.watchdogConfig.vacation, now) === 0) await this.setVacation(false);
  }

  async getWatchdogOverview() {
    if (!this.watchdogOverviewPromise) {
      this.watchdogOverviewPromise = this.withDiagnosticWork(() => this.readWatchdogOverview()).finally(() => { this.watchdogOverviewPromise = null; });
    }
    return this.watchdogOverviewPromise;
  }

  async readWatchdogOverview() {
    const api = await this.ensureApi();
    const [devices, zonesRaw] = await Promise.all([
      api.call({ method: 'GET', path: '/api/manager/devices/device/', $timeout: 10000 }),
      api.zones.getZones(FRESH_READ),
    ]);
    const ignored = new Set(this.watchdogConfig.ignoredDeviceIds);
    const ignoredZones = new Set(this.watchdogConfig.ignoredZoneIds);
    const zones = zoneMap(zonesRaw);
    const evaluation = await this.evaluateWatchdogSnapshot(devices, zonesRaw);
    const assessments = new Map(evaluation.assessments.map(item => [item.id, item]));
    const batteryDevices = Object.values(devices || {}).filter(device => isWatchedDevice(device, this.watchdogConfig)).map(device => ({ id: device.id, name: device.name || device.id, zone: device.zone || null,
      ignored: ignored.has(device.id) || isZoneExcluded(device.zone, zones, ignoredZones),
      assessment: assessments.get(device.id) || null }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const availableZones = Object.values(zones).map(zone => ({ id: zone.id, name: zone.name || zone.id,
      parent: zone.parent?.id || zone.parent || null,
      ignored: isZoneExcluded(zone.id, zones, ignoredZones) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    let users = [], pushUsersError = false;
    try { users = (await this.notificationUsers()).map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (_) { pushUsersError = true; }
    return { config: this.watchdogConfig, status: this.watchdogStatus, batteryDevices, zones: availableZones,
      diagnostics: this.diagnosisOverview(evaluation.assessments, zones),
      correlationDevices: Object.values(devices || {}).map(device => ({ id: device.id, name: device.name,
        capabilities: Object.entries(device.capabilitiesObj || {}).filter(([, cap]) => cap?.getable !== false && ['boolean', 'number', 'string'].includes(typeof cap?.value))
          .map(([id, cap]) => ({ id, type: typeof cap.value })) })),
      users, pushUsersError, pushAuthReady: Boolean(this.writeClient), insightsSummary: evaluation.insightsSummary };
  }

  async updateWatchdogConfig(input = {}) {
    const config = normalizeConfig({ ...this.watchdogConfig, ...input });
    if (config.pushUserIds.length) {
      if (!this.writeClient) throw new Error('Für direkte Pushs zuerst den Homey API Key in der Backup-Verwaltung einrichten (Flow-Recht erforderlich).');
      const knownUsers = new Set((await this.notificationUsers()).map(user => user.id));
      if (config.pushUserIds.some(id => !knownUsers.has(id))) throw new Error('Ein ausgewählter Push-Empfänger ist auf diesem Homey nicht verfügbar.');
    }
    this.watchdogConfig = config;
    await this.homey.settings.set(WATCHDOG_CONFIG_SETTING, this.watchdogConfig);
    this.scheduleBatteryWatchdog();
    this.scheduleVacationExpiry();
    return this.getWatchdogOverview();
  }

  async importLegacyData(input = {}) {
    const report = input.report && typeof input.report === 'object' ? input.report : null;
    const annotations = input.annotations && typeof input.annotations === 'object' && !Array.isArray(input.annotations)
      ? input.annotations : {};
    const state = input.watchdogState && input.watchdogState.schema === 1
      && input.watchdogState.devices && typeof input.watchdogState.devices === 'object'
      ? input.watchdogState : { schema: 1, lastCheckedAt: Date.now(), checkedDevices: 0, devices: {} };
    if (!report) throw new Error('Legacy report is required');
    if (JSON.stringify({ report, annotations }).length > 5000000) throw new Error('Legacy data is too large');

    this.latestBaseReport = restoreBaseReport(report);
    this.findingAnnotations = annotations;
    this.watchdogConfig = normalizeConfig(input.watchdogConfig || {});
    await this.homey.settings.set(REPORT_SETTING, report);
    await this.homey.settings.set(ANNOTATIONS_SETTING, annotations);
    await this.homey.settings.set(LEGACY_WATCHDOG_STATE_SETTING, state);
    await this.homey.settings.set(WATCHDOG_CONFIG_SETTING, this.watchdogConfig);
    this.scheduleBatteryWatchdog();
    this.scheduleVacationExpiry();
    return {
      ok: true,
      reportImported: true,
      annotationsImported: Object.keys(annotations).length,
      watchdogDevicesImported: Object.keys(state.devices).length,
      watchdogEnabled: this.watchdogConfig.enabled,
    };
  }

  async prepareWatchdogPush() {
    const client = this.getWriteClient();
    const users = new Map((await this.notificationUsers()).map(user => [user.id, user]));
    const cardId = 'homey:manager:mobile:push_text';
    await client.flow.getFlowCardAction({ id: cardId });
    return { client, users, cardId };
  }

  async setVacation(enabled, until = null) {
    this.watchdogConfig = normalizeConfig({ ...this.watchdogConfig, vacation: { enabled, until } });
    await this.homey.settings.set(WATCHDOG_CONFIG_SETTING, this.watchdogConfig);
    this.scheduleVacationExpiry();
    return { vacation: this.watchdogConfig.vacation, active: isVacationActive(this.watchdogConfig.vacation) };
  }

  async updateDeviceProfile(id, changes = {}) {
    if (!id || typeof id !== 'string' || id.length > 120) throw new Error('Invalid device');
    const current = this.watchdogConfig.deviceProfiles[id] || {};
    const profiles = { ...this.watchdogConfig.deviceProfiles };
    if (changes.reset === true) delete profiles[id];
    else profiles[id] = { ...current, ...changes };
    this.watchdogConfig = normalizeConfig({ ...this.watchdogConfig, deviceProfiles: profiles });
    if (changes.resetLearning === true) {
      this.learningState = { schema: 1, devices: { ...(this.learningState.devices || {}) } };
      delete this.learningState.devices[id];
      await this.homey.settings.set(LEARNING_SETTING, this.learningState);
      const observations = { ...(this.homey.settings.get(OBSERVATIONS_SETTING) || {}) };
      delete observations[id];
      await this.homey.settings.set(OBSERVATIONS_SETTING, observations);
    }
    await this.homey.settings.set(WATCHDOG_CONFIG_SETTING, this.watchdogConfig);
    return this.getWatchdogOverview();
  }

  async deliverWatchdogRoute(route, text, context = {}) {
    // Settings may change while a scan or a previous batch is awaiting I/O.
    if (!notificationRoutes(this.watchdogConfig).includes(route)) return false;
    if (route === 'timeline') return this.homey.notifications.createNotification({ excerpt: text });
    if (route === 'flow') return this.watchdogWarningTrigger.trigger({ text });
    if (!route.startsWith('push:')) throw new Error('Unknown watchdog notification channel.');
    context.push ||= this.prepareWatchdogPush();
    const { client, users, cardId } = await context.push;
    if (!notificationRoutes(this.watchdogConfig).includes(route)) return false;
    const user = users.get(route.slice(5));
    if (!user) throw new Error('Ein ausgewählter Push-Empfänger ist nicht mehr verfügbar.');
    return client.flow.runFlowCardAction({ id: cardId, args: { user: { id: user.id, name: user.name }, text }, $timeout: 10000 });
  }

  async deliverWatchdogMessage(text) {
    const routes = notificationRoutes(this.watchdogConfig);
    if (!routes.length) return false;
    const context = {};
    const results = await Promise.allSettled(routes.map(route => this.deliverWatchdogRoute(route, text, context)));
    if (results.some(result => result.status === 'rejected')) throw new Error('Mindestens ein Benachrichtigungskanal konnte nicht zustellen. API Key und Empfänger prüfen.');
    return results.some(result => result.value !== false);
  }

  async sendWatchdogTestNotification() {
    if (!await this.deliverWatchdogMessage('✅ Dr. Wau: Testbenachrichtigung erfolgreich ausgelöst.')) {
      throw new Error('Kein Benachrichtigungskanal ausgewählt.');
    }
    return { ok: true };
  }

  async deliverDiagnosisMessages(now = Date.now()) {
    const config = this.watchdogConfig;
    const routes = notificationRoutes(config);
    if (!config.enabled || !routes.length || config.digest === 'off' && !config.notifyNewFlowProblems) return;
    const state = this.homey.settings.get(DIAGNOSIS_DELIVERY) || {};
    const history = this.homey.settings.get(CASE_HISTORY_HEALTH) || {};
    const deviceHistory = this.homey.settings.get(CASE_HISTORY_DEVICES) || {};
    const language = this.homey.i18n?.getLanguage?.() === 'de' ? 'de' : 'en';
    const context = {};
    const stillActive = Object.values(history.health || {}).filter(row => !['resolved', 'unverified'].includes(row.phase));
    const activeKeys = new Set(stillActive.map(row => row.id));
    state.pending = (state.pending || []).filter(row => now - row.at <= 3 * DAY && activeKeys.has(row.id));
    state.digest ||= {};
    for (const route of routes) {
      if (config.notifyNewFlowProblems) {
        const due = state.pending.filter(row => row.routes.includes(route));
        for (let offset = 0; offset < due.length; offset += 3) {
          const batch = due.slice(offset, offset + 3);
          const text = batch.map(row => `${row.target} · ${row.title?.[language] || ''}`).join(' · ').slice(0, 500);
          try {
            if (await this.deliverWatchdogRoute(route, `Dr. Wau · ${language === 'de' ? 'Neue kritische Flow-Befunde' : 'New critical Flow findings'} · ${text}`, context) !== false) {
              for (const row of batch) row.routes = row.routes.filter(item => item !== route);
            }
          } catch (_) { this.error('Diagnostic warning delivery failed'); }
          await this.homey.settings.set(DIAGNOSIS_DELIVERY, state);
        }
      }
      const period = config.digest === 'weekly' ? 7 * DAY : DAY;
      if (config.digest === 'off' || now - (state.digest[route] || 0) < period) continue;
      const rows = new Map([...Object.values(deviceHistory), ...Object.values(history.health || {}), ...Object.values(history.context || {})]
        .filter(row => row.priority !== 'info' && !this.findingAnnotations?.[row.id]?.ignored).map(row => [row.id, row]));
      const open = [...rows.values()].filter(row => !['resolved', 'unverified'].includes(row.phase));
      const critical = open.filter(row => row.priority === 'critical').length;
      const newCount = open.filter(row => now - Date.parse(row.firstSeen) < period).length;
      const recovered = [...rows.values()].filter(row => row.phase === 'resolved' && now - Date.parse(row.resolvedAt) < period).length;
      const score = this.latestBaseReport?.score?.overall ?? '–';
      const backup = this.backupDiagnosis(now);
      const incomplete = !this.latestBaseReport?.changes?.complete || !this.watchdogStatus?.ok || this.watchdogStatus?.nativeTimestampMissing > 0;
      const text = language === 'de'
        ? `Dr. Wau · ${newCount} neu, ${critical} kritisch, ${open.length} offen, ${recovered} behoben · Flow-Score ${score} · Letzte Sicherung ${backup.lastSuccess?.slice(0, 10) || 'unbekannt'}${incomplete ? ' · Überwachung lückenhaft' : ''}`
        : `Dr. Wau · ${newCount} new, ${critical} critical, ${open.length} open, ${recovered} resolved · Flow score ${score} · Last backup ${backup.lastSuccess?.slice(0, 10) || 'unknown'}${incomplete ? ' · Coverage incomplete' : ''}`;
      try {
        if (await this.deliverWatchdogRoute(route, text, context) !== false) state.digest[route] = now;
      } catch (_) { this.error('Diagnostic digest delivery failed'); }
      await this.homey.settings.set(DIAGNOSIS_DELIVERY, state);
    }
  }

  async runBatteryWatchdog(source = 'settings') {
    if (this.watchdogPromise) return this.watchdogPromise;
    this.watchdogPromise = this.withDiagnosticWork(() => this.performBatteryWatchdog(source)).finally(() => { this.watchdogPromise = null; });
    return this.watchdogPromise;
  }

  async performBatteryWatchdog(source) {
    const startedAt = Date.now();
    try {
      await this.expireVacationIfDue(startedAt);
      const api = await this.ensureApi();
      const [devices, zones] = await Promise.all([
        api.call({ method: 'GET', path: '/api/manager/devices/device/', $timeout: 10000 }),
        api.zones.getZones(FRESH_READ),
      ]);
      const evaluation = await this.evaluateWatchdogSnapshot(devices, zones, startedAt, true);
      await this.homey.settings.set(LEARNING_SETTING, this.learningState);
      await this.homey.settings.set(OBSERVATIONS_SETTING, evaluation.observations);
      const context = {};
      let deliveryFailures = 0;
      let deliveredBatches = 0;
      const deliveryByRoute = {};
      for (const route of evaluation.config.production ? [] : notificationRoutes(evaluation.config)) {
        const routeStatus = deliveryByRoute[route] = { delivered: 0, failed: 0, disabled: 0 };
        for (const kind of ['problem', 'recovery']) {
          const rank = { critical: 3, high: 2, warning: 1 };
          const pending = evaluation.pending.filter(item => item.kind === kind && item.routes.includes(route))
            .sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0));
          for (let offset = 0; offset < pending.length; offset += 2) {
            const batch = pending.slice(offset, offset + 2);
            try {
              const delivered = await this.deliverWatchdogRoute(route, `${notificationPrefix(kind, batch.some(item => item.severity === 'critical') ? 'critical' : 'warning')}${batch.map(item => item.message).join('; ')}`, context);
              if (delivered !== false) {
                markDelivered(evaluation.state, batch.map(item => item.key), startedAt, [route]);
                deliveredBatches++;
                routeStatus.delivered++;
                routeStatus.lastDeliveredAt = new Date().toISOString();
              } else routeStatus.disabled++;
            } catch (_) { deliveryFailures++; routeStatus.failed++; }
            await this.homey.settings.set(WATCHDOG_STATE_SETTING, evaluation.state);
          }
        }
      }
      await this.homey.settings.set(WATCHDOG_STATE_SETTING, evaluation.state);
      await this.recordDeviceCases(evaluation.assessments, zoneMap(zones), new Date(startedAt).toISOString());
      this.watchdogStatus = {
        ok: deliveryFailures === 0, source, checkedAt: new Date(startedAt).toISOString(),
        checkedDevices: evaluation.checkedDevices, warnings: evaluation.activeProblems, deliveryFailures, deliveredBatches,
        suppressed: evaluation.suppressed, deliveryByRoute,
        pendingNotifications: evaluation.pending.length, recoveries: evaluation.pending.filter(item => item.kind === 'recovery').length,
        nativeTimestampMissing: evaluation.assessments.filter(item => !item.heartbeat.nativeTimestampAvailable).length,
        insightsSummary: evaluation.insightsSummary,
        ...(deliveryFailures ? { error: 'Benachrichtigung konnte nicht vollständig zugestellt werden. API Key und Empfänger prüfen.' } : {}),
      };
      await this.homey.settings.set(WATCHDOG_STATUS_SETTING, this.watchdogStatus);
      return this.watchdogStatus;
    } catch (error) {
      this.watchdogStatus = { ok: false, source, checkedAt: new Date(startedAt).toISOString(), error: String(error?.message || error).slice(0, 500) };
      await this.homey.settings.set(WATCHDOG_STATUS_SETTING, this.watchdogStatus);
      throw error;
    }
  }

  async evaluateWatchdogSnapshot(devices, zones, now = Date.now(), learn = false) {
    const { evidence, summary } = await collectHeartbeatInsights(await this.ensureApi(), devices, this.watchdogConfig, now, zones, 24, this.learningState);
    const mappedZones = zoneMap(zones);
    const excludedDevices = new Set(this.watchdogConfig.ignoredDeviceIds);
    const excludedZones = new Set(this.watchdogConfig.ignoredZoneIds);
    const eligible = Object.values(devices || {}).filter(device => isWatchedDevice(device, this.watchdogConfig)
      && !excludedDevices.has(device.id) && !isZoneExcluded(device.zone, mappedZones, excludedZones));
    const learning = updateLearningState(this.learningState, eligible, this.watchdogConfig, evidence, now, isVacationActive(this.watchdogConfig.vacation, now));
    if (learn) this.learningState = learning;
    const previous = this.homey.settings.get(WATCHDOG_STATE_SETTING) || this.homey.settings.get(LEGACY_WATCHDOG_STATE_SETTING) || {};
    const observations = this.homey.settings.get(OBSERVATIONS_SETTING) || {};
    return { ...evaluateBatteryDevices(devices, previous, this.watchdogConfig, now, zones, evidence, learning, observations), insightsSummary: summary };
  }

  async previewBatteryWatchdog() {
    if (!this.watchdogPreviewPromise) {
      this.watchdogPreviewPromise = this.withDiagnosticWork(() => this.readWatchdogPreview()).finally(() => { this.watchdogPreviewPromise = null; });
    }
    return this.watchdogPreviewPromise;
  }

  async readWatchdogPreview() {
    const api = await this.ensureApi();
    const [devices, zones] = await Promise.all([
      api.call({ method: 'GET', path: '/api/manager/devices/device/' }), api.zones.getZones(FRESH_READ),
    ]);
    const evaluation = await this.evaluateWatchdogSnapshot(devices, zones);
    return { version: this.homey.app.manifest.version, notificationMode: 'disabled', checkedAt: new Date().toISOString(),
      checkedDevices: evaluation.checkedDevices, warnings: evaluation.activeProblems, assessments: evaluation.assessments, insightsSummary: evaluation.insightsSummary,
      diagnostics: this.diagnosisOverview(evaluation.assessments, zoneMap(zones)) };
  }

  async ensureApi() {
    if (!this.api) this.api = await HomeyAPI.createAppAPI({ homey: this.homey });
    return this.api;
  }

  getReport() {
    return applyFindingAnnotations(this.latestBaseReport, this.findingAnnotations);
  }

  getFindingManagement() {
    const currentIds = new Set((this.latestBaseReport?.findings || []).map((finding) => finding.id));
    return Object.entries(this.findingAnnotations).map(([id, annotation]) => ({
      id,
      ...annotation,
      current: currentIds.has(id),
    })).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  backupDiagnosis(now = Date.now()) {
    const schedule = this.scheduler?.state() || this.homey.settings.get?.('schedule');
    const targets = [...(this.homey.settings.get?.('networkTargets') || []), ...(this.homey.settings.get?.('webdavTargets') || [])];
    return backupHealth(schedule, now, schedule?.targetId ? targets.some(target => target.id === schedule.targetId) : false);
  }

  diagnosisOverview(assessments, zones, now = Date.now()) {
    const at = new Date(now).toISOString();
    const report = this.getReport();
    const backup = this.backupDiagnosis(now);
    const histories = { ...this.homey.settings.get?.(CASE_HISTORY_HEALTH), watchdog: this.homey.settings.get?.(CASE_HISTORY_DEVICES) || {} };
    const items = [...fromReport(report), ...fromDevices(assessments, zones, report, at), ...casesFromBackup(backup, at), ...(report?.diagnostics || [])];
    const problems = displayProblems(items, histories, this.findingAnnotations || {}, now);
    return { problems, backup, inventory: report?.inventory || null, scanAt: report?.generatedAt || null,
      flowCoverage: report ? Object.entries(report.coverage || {}).filter(([, value]) => value.ok === false).map(([key]) => key.split(':')[0]) : null,
      resources: report?.resources || null, nextCheckAt: this.nextWatchdogAt ? new Date(this.nextWatchdogAt).toISOString() : null,
      monitoredDevices: assessments.length, uncertainDevices: assessments.filter(row => row.heartbeat.activity?.status === 'unknown'
        || ['unknown', 'unsupported'].includes(row.heartbeat.status)).length };
  }

  async recordDeviceCases(assessments, zones, at) {
    const current = groupProblems(fromDevices(assessments, zones, this.getReport(), at));
    const byId = new Map(assessments.map(device => [device.id, device]));
    const confirms = old => {
      const currentDevice = byId.get(old.targetId);
      if (!currentDevice) return false;
      const { heartbeat, battery, measurement } = currentDevice;
      if (old.kind === 'unavailable_device') return heartbeat.available === true;
      if (old.kind === 'activity') return heartbeat.activity?.status === 'normal' && Date.parse(heartbeat.activity.timestamp) > Date.parse(old.firstSeen);
      if (old.kind === 'communication') return heartbeat.status === 'active' && Date.parse(heartbeat.timestamp) > Date.parse(old.firstSeen);
      if (old.kind === 'battery') return battery.status === 'ok' && !battery.stale && Boolean(battery.timestamp);
      return old.kind === 'measurement' && measurement.status === 'recent' && measurement.readings.every(row => row.flags.length === 0);
    };
    const history = updateHistory(this.homey.settings.get(CASE_HISTORY_DEVICES) || {}, current, at, confirms);
    await this.homey.settings.set(CASE_HISTORY_DEVICES, history);
  }

  async updateFindingAnnotation(input = {}) {
    const id = String(input.id || '');
    if (!id) throw new Error('Finding id is required');
    const existing = this.findingAnnotations[id];
    const finding = (this.latestBaseReport?.findings || []).find((item) => item.id === id);
    const isCase = input.case === true && /^[\w:|.-]{1,180}$/.test(id);
    if (!existing && !finding && !isCase) throw new Error('Finding is unknown');

    if (input.reset === true) {
      delete this.findingAnnotations[id];
    } else {
      const priority = PRIORITIES.has(input.priority) ? input.priority : 'auto';
      const status = STATUSES.has(input.status) ? input.status : 'open';
      const now = new Date().toISOString();
      this.findingAnnotations[id] = {
        priority,
        status,
        ignored: input.ignored === true,
        note: String(input.note || '').trim().slice(0, 1000),
        firstSeenAt: existing?.firstSeenAt || this.latestBaseReport?.generatedAt || now,
        lastSeenAt: finding ? (this.latestBaseReport?.generatedAt || now) : existing?.lastSeenAt || null,
        updatedAt: now,
        snapshot: finding ? {
          code: finding.code,
          group: finding.group,
          severity: finding.severity,
          title: finding.title,
          subject: finding.subject || '',
        } : existing?.snapshot || { code: 'diagnosis_case', group: 'maintenance', severity: 'info', title: { en: 'Diagnosis case', de: 'Diagnosefall' }, subject: '' },
      };
    }

    await this.homey.settings.set(ANNOTATIONS_SETTING, this.findingAnnotations);
    const report = this.getReport();
    if (report) await this.homey.settings.set(REPORT_SETTING, report);
    return { report, annotations: this.getFindingManagement() };
  }

  async recordAnnotationSightings(report) {
    let changed = false;
    for (const finding of report.findings || []) {
      const annotation = this.findingAnnotations[finding.id];
      if (!annotation) continue;
      annotation.lastSeenAt = report.generatedAt;
      annotation.snapshot = {
        code: finding.code,
        group: finding.group,
        severity: finding.severity,
        title: finding.title,
        subject: finding.subject || '',
      };
      changed = true;
    }
    if (changed) await this.homey.settings.set(ANNOTATIONS_SETTING, this.findingAnnotations);
  }

  withDiagnosticWork(operation) {
    const work = (this.diagnosticTail || Promise.resolve()).then(() => {
      if (this.network?.busy || this.exportBusy) throw Error('Sicherung läuft. Prüfung nach Abschluss erneut versuchen.');
      return operation();
    });
    const tail = work.then(() => {}, () => {});
    this.diagnosticTail = tail;
    void tail.then(() => { if (this.diagnosticTail === tail) this.diagnosticTail = null; });
    return work;
  }

  async runScan(source = 'settings') {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.withDiagnosticWork(() => this.performScan(source)).finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  async previewScan() {
    if (this.scanPromise) return this.scanPromise;
    if (!this.scanPreviewPromise) {
      this.scanPreviewPromise = this.withDiagnosticWork(() => this.performScan('preview', false)).finally(() => { this.scanPreviewPromise = null; });
    }
    return this.scanPreviewPromise;
  }

  async performScan(source, save = true) {
    const api = await this.ensureApi();
    this.backupDiagnostics?.record('automation-scan-start');
    const { report, context } = await this.collectAutomationReport(api, source);
    const coverage = report.coverage;
    report.resources = await readResources(api, this.memoryWarnings || 0, this.latestBaseReport?.resources);
    this.backupDiagnostics?.record('automation-scan-complete', { count: report.findings.length });

    if (!save) return report;
    const priorHistory = this.homey.settings.get?.(CASE_HISTORY_HEALTH) || {};
    const complete = Object.values(coverage).every(value => value.ok);
    const at = report.generatedAt;
    const backup = this.backupDiagnosis();
    const history = {
      health: updateHistory(priorHistory.health, groupProblems(fromReport(report)), at, () => complete),
      backup: updateHistory(priorHistory.backup, casesFromBackup(backup, at), at, () => backup.status === 'ok'),
      context: updateHistory(priorHistory.context, groupProblems(context.findings), at, old => context.observed[old.id] === false),
    };
    report.changes = { complete, new: Object.values(history.health).filter(row => row.phase === 'new' && row.lastSeen === at).length,
      newCritical: Object.values(history.health).filter(row => ['new', 'worsened'].includes(row.phase) && row.priority === 'critical' && row.lastSeen === at).length };
    if (complete) {
      await this.homey.settings.set(CASE_HISTORY_HEALTH, history);
      if (priorHistory.health && this.watchdogConfig.enabled && !this.watchdogConfig.production && this.watchdogConfig.notifyNewFlowProblems) {
        const delivery = this.homey.settings.get(DIAGNOSIS_DELIVERY) || {};
        const routes = notificationRoutes(this.watchdogConfig);
        const changed = groupProblems(fromReport(report)).filter(problem => (problem.flow || problem.affected.length) && !problem.ignored
          && ['new', 'worsened'].includes(history.health[problem.id]?.phase) && problem.priority === 'critical');
        const updated = new Set(changed.map(problem => problem.id));
        delivery.pending = [...(delivery.pending || []).filter(row => !updated.has(row.id)), ...changed.filter(() => routes.length)
          .map(({ id, target, title }) => ({ id, target, title, routes, at: Date.parse(at) }))].slice(-100);
        await this.homey.settings.set(DIAGNOSIS_DELIVERY, delivery);
      }
    }
    await this.recordAnnotationSightings(report);
    this.latestBaseReport = report;
    const managedReport = this.getReport();
    await this.homey.settings.set(REPORT_SETTING, managedReport);
    return managedReport;
  }

  async collectAutomationReport(api, source) {
    const coverage = {};
    const deadline = Date.now() + 150000;

    const read = async (key, operation, fallback = {}) => {
      const startedAt = Date.now();
      try {
        if (startedAt >= deadline) throw Error('Scan time budget exhausted');
        const value = await operation();
        coverage[key] = {
          ok: true,
          durationMs: Date.now() - startedAt,
          count: Object.keys(value || {}).length,
        };
        return value || fallback;
      } catch (error) {
        coverage[key] = {
          ok: false,
          durationMs: Date.now() - startedAt,
          error: Number.isInteger(error?.statusCode) ? `HTTP ${error.statusCode}` : 'Read failed',
        };
        return fallback;
      }
    };

    const flowFolders = await read('flowFolders', () => api.flow.getFlowFolders(FRESH_READ));
    const devices = await read('devices', () => api.devices.getDevices(FRESH_READ));
    const variables = await read('variables', () => api.logic.getVariables(FRESH_READ));
    const apps = await read('apps', () => api.apps.getApps(FRESH_READ));
    const zones = await read('zones', () => api.zones.getZones(FRESH_READ));

    const cardCatalog = {};
    const methods = { trigger: 'getFlowCardTriggers', condition: 'getFlowCardConditions', action: 'getFlowCardActions' };
    for (const [type, method] of Object.entries(methods)) {
      if (typeof api.flow[method] !== 'function') continue;
      const entries = await read(`cards:${type}`, () => api.flow[method](FRESH_READ));
      const ids = new Set(Object.values(entries).map(card => card?.id).filter(id => typeof id === 'string' && id.startsWith('homey:')));
      if (ids.size) cardCatalog[type] = ids;
      else if (coverage[`cards:${type}`].ok) coverage[`cards:${type}`].ok = false;
    }
    this.backupDiagnostics?.record('automation-scan-inventory', { devices: Object.keys(devices).length });

    let flowReader;
    const readFlowCollection = async (type, method) => {
      if (!this.createBackupFlowReader) {
        const rows = await api.flow[method](FRESH_READ);
        return Object.fromEntries(Object.entries(rows).map(([id, row]) => [row.id || id, compactFlow(row, id, type)]));
      }
      flowReader ||= await this.createBackupFlowReader();
      const flows = Object.create(null);
      await flowReader(type, (id, row) => { flows[row.id || id] = compactFlow(row, id, type); });
      return flows;
    };
    const normalFlows = await read('normalFlows', () => readFlowCollection('standard', 'getFlows'));
    const advancedFlows = await read('advancedFlows', () => readFlowCollection('advanced', 'getAdvancedFlows'));
    this.backupDiagnostics?.record('automation-scan-flows', { standardFlows: Object.keys(normalFlows).length, advancedFlows: Object.keys(advancedFlows).length });
    const incomplete = Object.values(advancedFlows).filter((flow) => flow?.id && !flow.cards);
    if (incomplete.length && typeof api.flow.getAdvancedFlow === 'function') {
      let cursor = 0;
      async function worker() {
        while (cursor < incomplete.length) {
          const flow = incomplete[cursor++];
          try {
            if (Date.now() >= deadline) throw Error('Scan time budget exhausted');
            const detail = await api.flow.getAdvancedFlow({ id: flow.id, ...FRESH_READ });
            if (!detail?.id || !detail.cards) throw Error('Advanced Flow graph missing');
            advancedFlows[detail.id] = compactFlow(detail, detail.id, 'advanced');
          } catch (error) {
            coverage[`advancedFlow:${flow.id}`] = {
              ok: false,
              error: Number.isInteger(error?.statusCode) ? `HTTP ${error.statusCode}` : 'Graph read failed',
            };
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, incomplete.length) }, worker));
    }

    const report = analyzeSnapshot({
      normalFlows,
      advancedFlows,
      flowFolders,
      devices,
      variables,
      apps,
      zones,
      cardCatalog,
      ignoredZoneIds: this.watchdogConfig.ignoredZoneIds,
      coverage,
      source,
      generatedAt: new Date().toISOString(),
    });

    const zonesById = zoneMap(zones);
    const ignored = new Set(this.watchdogConfig.ignoredDeviceIds);
    const ignoredZones = new Set(this.watchdogConfig.ignoredZoneIds);
    const context = diagnoseContext(devices, apps, zonesById, this.watchdogConfig.correlationRules || [], Date.parse(report.generatedAt),
      device => ignored.has(device.id) || isZoneExcluded(device.zone, zonesById, ignoredZones));
    const appCrashes = Object.fromEntries(Object.values(apps).filter(app => app?.id && Number.isInteger(app.crashedCount ?? app.crashCount))
      .map(app => [app.id, { count: app.crashedCount ?? app.crashCount, version: app.version || null }]));
    for (const [id, current] of Object.entries(appCrashes)) {
      const previous = this.latestBaseReport?.appCrashes?.[id];
      if (!previous || current.version !== previous.version || current.count <= previous.count) continue;
      context.findings.push({ id: `crashes:${id}`, kind: 'app_crashes', source: 'context', priority: 'high', targetId: id,
        target: apps[id]?.name || id, checkedAt: report.generatedAt, confidence: 'reported', evidence: `${previous.count} → ${current.count}`,
        title: { en: 'Homey app crash count increased', de: 'Homey-App-Absturzzähler ist gestiegen' },
        recommendation: { en: 'Check the app crash diagnostics and when the app stopped.', de: 'Absturzdiagnose und Zeitpunkt des Ausfalls prüfen.' } });
    }
    report.appCrashes = coverage.apps.ok ? appCrashes : this.latestBaseReport?.appCrashes || {};
    report.diagnostics = context.findings;
    return { report, context };
  }
}

for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(BackupApp.prototype))) {
  if (['constructor', 'onInit', 'onUninit'].includes(name)) continue;
  if (Object.prototype.hasOwnProperty.call(DrWauApp.prototype, name)) {
    throw new Error(`Backup integration method conflict: ${name}`);
  }
  Object.defineProperty(DrWauApp.prototype, name, descriptor);
}

module.exports = DrWauApp;
