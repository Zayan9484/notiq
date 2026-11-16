// Opens the side panel when the toolbar icon is clicked. Deliberately has no message listeners, so
// capture segments can only be received by an open side panel (capture stops if the panel closes).
// When CueNote is installed or updated, it is added to the YouTube, Meet and Moodle tabs already open (no reload).
import { addToOpenTabs } from './inject.js';

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  addToOpenTabs().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});
