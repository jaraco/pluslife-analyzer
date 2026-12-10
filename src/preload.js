'use strict';

// Minimal, safe bridge exposed to the upstream page's main world so the injected
// automation can persist small bits of state (last test type, download folder)
// and signal test completion, without granting the remote page any Node access.
const { contextBridge, ipcRenderer } = require('electron');

// Enable the app's expert mode before its scripts run, so the "Export raw data
// as JSON" control exists on the results screen. The app reads this localStorage
// flag in its connectedCallback; preload runs at document-start, ahead of that.
if (process.argv.includes('--pluslife-expert')) {
  try {
    localStorage.setItem('expert-mode', 'true');
  } catch {
    /* localStorage may be unavailable on some internal pages */
  }
}

// Pin the page to English.
//
// The app became bilingual (en/de) in October 2026. Left to itself it picks the
// language from localStorage 'locale', else from navigator.language -- so on a
// German-configured Mac it renders German, and the automation, which finds
// "Connect via Bluetooth", "Continue" and "Reconnect" by their English labels,
// silently stops driving anything. Pinning the key the app reads itself (it also
// sets documentElement.lang from it, which is what Shoelace localizes against)
// keeps those labels predictable no matter how the host is configured.
//
// The save-on-completion export is deliberately not in that list: it matches on
// "JSON", which every locale's label contains.
try {
  localStorage.setItem('locale', 'en');
} catch {
  /* as above */
}

contextBridge.exposeInMainWorld('plBridge', {
  getConfig: () => ipcRenderer.invoke('pluslife:getConfig'),
  setConfig: (patch) => ipcRenderer.invoke('pluslife:setConfig', patch),
  // Signal that a test finished; main snapshots the page and arms the JSON save.
  testComplete: (meta) => ipcRenderer.invoke('pluslife:testComplete', meta),
  // Start/stop the native keep-awake assertion as a test starts/ends.
  setKeepAwake: (on) => ipcRenderer.invoke('pluslife:setKeepAwake', on),
  // Cancel a device chooser the page can no longer abandon on its own.
  cancelBluetoothChooser: () => ipcRenderer.invoke('pluslife:cancelBluetoothChooser'),
});
