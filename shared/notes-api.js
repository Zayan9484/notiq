// Client for the CueNote backend: lessons, demo notes, AI segments, exports and sign-in.
// getToken (optional) supplies the employee session token for hosted backends.
// Errors carry .status and .body; a network failure (server unreachable) has .offline = true.
// appName: how the app is named in messages (the desktop app is NOTIQ).
export function createNotesApi(baseUrl = '', { getToken = async () => null, appName = 'CueNote' } = {}) {
  async function request(path, init = {}) {
    const token = await getToken();
    const headers = { ...(init.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    try {
      return await fetch(baseUrl + path, { ...init, headers });
    } catch (err) {
      throw Object.assign(new Error(`Cannot reach the ${appName} server.`), { offline: true, cause: err });
    }
  }
  async function json(res) {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.message ?? body.error ?? `Request failed (${res.status})`), { status: res.status, body });
    return body;
  }
  const getJson = async (path) => json(await request(path));
  const postJson = async (path, payload) => json(await request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }));
  return {
    fetchLesson: (lessonId) => getJson(`/api/lessons/${encodeURIComponent(lessonId)}`),
    fetchAiProviderInfo: (provider) => getJson(`/api/ai-notes-provider${provider ? `?provider=${encodeURIComponent(provider)}` : ''}`),
    fetchNotes: (lessonId, provider) => getJson(`/api/lessons/${encodeURIComponent(lessonId)}/notes${provider ? `?provider=${encodeURIComponent(provider)}` : ''}`),
    health: () => getJson('/api/health'),
    authConfig: () => getJson('/api/auth/config'),
    authExchange: (payload) => postJson('/api/auth/exchange', payload),
    aiStatus: () => getJson('/api/ai/status'),
    aiSegment: (payload) => postJson('/api/ai/segment', payload),
    aiDiagram: (payload) => postJson('/api/ai/diagram', payload),
    aiSummary: (payload) => postJson('/api/ai/summary', payload),
    async exportNotes(doc, format) {
      const res = await request(`/api/export/${format}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(doc),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw Object.assign(new Error(body.message ?? body.error ?? `Export failed (${res.status})`), { status: res.status, body });
      }
      const filename = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? `notes.${format}`;
      return { blob: await res.blob(), filename };
    },
  };
}

export function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
