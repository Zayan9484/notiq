// Opens the side panel when the toolbar icon is clicked. Deliberately has no message listeners, so
// capture segments can only be received by an open side panel (capture stops if the panel closes).
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});
