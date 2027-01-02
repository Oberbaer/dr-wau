'use strict';

module.exports = {
  async exportMigration({ homey }) { return homey.app.exportMigration(); },
  async previewMigration({ homey, body }) { return homey.app.previewMigration(body?.document); },
  async importMigration({ homey, body }) { return homey.app.importMigration(body); },
  async getReport({ homey }) {
    return {
      report: homey.app.getReport(),
      annotations: homey.app.getFindingManagement(),
    };
  },

  async runScan({ homey }) {
    return {
      report: await homey.app.runScan('settings'),
      annotations: homey.app.getFindingManagement(),
    };
  },
  async previewScan({ homey }) {
    return homey.app.previewScan();
  },

  async updateFinding({ homey, body }) {
    return homey.app.updateFindingAnnotation(body);
  },

  async getWatchdog({ homey }) {
    return homey.app.getWatchdogOverview();
  },

  async updateWatchdog({ homey, body }) {
    return homey.app.updateWatchdogConfig(body);
  },

  async runWatchdog({ homey }) {
    return homey.app.runBatteryWatchdog('settings');
  },

  async testWatchdogNotification({ homey }) {
    return homey.app.sendWatchdogTestNotification();
  },

  async importAutomationHealth({ homey, body }) {
    return homey.app.importLegacyData(body);
  },

  async previewWatchdog({ homey }) {
    return homey.app.previewBatteryWatchdog();
  },
  async setVacation({ homey, body }) {
    return homey.app.setVacation(body?.enabled === true, body?.until || null);
  },
  async updateDeviceProfile({ homey, body }) {
    return homey.app.updateDeviceProfile(body?.id, body?.changes || {});
  },
  ...require('./backup/api'),
};
