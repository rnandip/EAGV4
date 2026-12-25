// Service worker: schedules refreshes, runs them, and keeps the toolbar badge up to date.
// It stops whenever it is idle, so everything it needs is kept in chrome.storage, never in variables.

import { refreshCatalog } from './lib/refresh.js';
import { chromeStorage, getSettings } from './lib/store.js';

const storage = chromeStorage();
const ALARM = 'refresh';

// Clicking the toolbar icon opens the side panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

chrome.runtime.onInstalled.addListener(async () => {
  await scheduleRefresh();
  const settings = await getSettings(storage);
  if (!settings.tmdbKey) chrome.runtime.openOptionsPage();
  else runRefresh('install');
});

chrome.runtime.onStartup.addListener(scheduleRefresh);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) runRefresh('alarm');
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'refresh') {
    runRefresh('manual').then(sendResponse);
    return true;
  }
  if (msg?.type === 'settings-changed') {
    scheduleRefresh()
      .then(() => runRefresh('settings'))
      .then(sendResponse);
    return true;
  }
  if (msg?.type === 'panel-viewed') {
    storage
      .set({ lastViewedAt: Date.now() })
      .then(updateBadge)
      .then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

async function scheduleRefresh() {
  const { refreshHours } = await getSettings(storage);
  const period = Math.max(1, Number(refreshHours) || 6) * 60;
  const existing = await chrome.alarms.get(ALARM);
  if (!existing || existing.periodInMinutes !== period) {
    await chrome.alarms.create(ALARM, { periodInMinutes: period, delayInMinutes: period });
  }
}

let inFlight = null;

function runRefresh(reason) {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    // Writing progress to storage also keeps the service worker awake during a long refresh.
    const setStatus = (status) => storage.set({ status: { ...status, reason, at: Date.now() } });
    await setStatus({ state: 'refreshing', stage: 'start' });
    try {
      const result = await refreshCatalog({
        storage,
        onProgress: (p) => setStatus({ state: 'refreshing', ...p }),
      });
      await setStatus({ state: 'ok', count: result.count, newCount: result.newCount, warnings: result.errors });
      await updateBadge();
      return { ok: true, ...result };
    } catch (err) {
      console.error('Refresh failed', err);
      await setStatus({ state: 'error', code: err.code || 'ERROR', message: err.message || String(err) });
      return { ok: false, code: err.code, message: err.message };
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

async function updateBadge() {
  const { catalog, lastViewedAt = 0 } = await storage.get(['catalog', 'lastViewedAt']);
  const unseen = (catalog?.items || []).filter((it) => it.isNew && Date.parse(it.firstSeenAt) > lastViewedAt).length;
  await chrome.action.setBadgeBackgroundColor({ color: '#E8590C' });
  await chrome.action.setBadgeText({ text: unseen ? String(Math.min(unseen, 99)) : '' });
}
