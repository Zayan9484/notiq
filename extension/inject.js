// Adds CueNote's page script (content.js) to tabs that were already open when CueNote was installed, updated or
// switched on, so nobody has to reload a page. content.js runs once per frame and leaves alone frames it is not
// for (another site's embedded player, for example); Chrome skips frames CueNote has no access to.

/** Adds CueNote to every open tab of a site it works on. */
export async function addToOpenTabs() {
  const matches = [...new Set((chrome.runtime.getManifest().content_scripts ?? []).flatMap((c) => c.matches))];
  const tabs = await chrome.tabs.query({ url: matches }).catch(() => []);
  await Promise.all(tabs.map((t) => addToTab(t.id)));
}

/** Adds CueNote to one tab (all of its frames). False if the tab's page is not one CueNote works on. */
export async function addToTab(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
    return true;
  } catch {
    return false;
  }
}
