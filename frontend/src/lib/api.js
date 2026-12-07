// Backend API client for settings, voices and models. URLs are relative so the
// page works under the host's /plugins/code-live/ proxy prefix.
export function createApi(fetchImpl = (...a) => fetch(...a)) {
  async function call(method, url, body) {
    const res = await fetchImpl(url, {
      method,
      cache: 'no-store',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }
  return {
    getSettings: () => call('GET', 'api/settings'),
    setApiKey: (apiKey) => call('PUT', 'api/settings/api-key', { apiKey }),
    clearApiKey: () => call('DELETE', 'api/settings/api-key'),
    getVoices: () => call('GET', 'api/voices'),
    setVoice: (voice) => call('PUT', 'api/settings/voice', { voice }),
    setCustomPrompt: (customPrompt) => call('PUT', 'api/settings/custom-prompt', { customPrompt }),
    getModels: () => call('GET', 'api/models'),
  };
}
