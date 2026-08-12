/* api.js — autenticação, transporte mínimo e sincronização em lote. */

const Loader = (() => {
  let active = 0;
  const bar = () => document.getElementById('global-loader');
  const show = () => {
    active++;
    const el = bar();
    if (el && active === 1) { el.classList.remove('done'); el.classList.add('active'); }
  };
  const hide = () => {
    active = Math.max(0, active - 1);
    const el = bar();
    if (el && active === 0) { el.classList.remove('active'); el.classList.add('done'); }
  };
  return { show, hide };
})();

const API = (() => {
  let scriptUrl = localStorage.getItem('elo_script_url') || '';
  let session = null;

  function setScriptUrl(url) {
    scriptUrl = String(url || '').trim().replace(/\/$/, '');
    if (scriptUrl) localStorage.setItem('elo_script_url', scriptUrl);
    else localStorage.removeItem('elo_script_url');
    if (window.LocalDB) LocalDB.setSetting('scriptUrl', scriptUrl).catch(() => {});
  }

  function getScriptUrl() {
    return scriptUrl || localStorage.getItem('elo_script_url') || '';
  }

  function setSession(value) {
    session = value || null;
    if (session) {
      localStorage.setItem('elo_session', JSON.stringify(session));
      if (window.LocalDB) {
        LocalDB.setSetting('session', session).catch(() => {});
        LocalDB.setActiveUser(session.userId).catch(() => {});
      }
    } else {
      localStorage.removeItem('elo_session');
      if (window.LocalDB) LocalDB.removeSetting('session').catch(() => {});
      if (window.LocalDB) LocalDB.setActiveUser(null).catch(() => {});
    }
  }

  function getSession() {
    if (session) return session;
    try { session = JSON.parse(localStorage.getItem('elo_session') || 'null'); } catch { session = null; }
    return session;
  }

  async function call(action, payload = {}, options = {}) {
    const url = getScriptUrl();
    if (!url) throw new Error('URL do Apps Script não configurada.');
    const currentSession = getSession();
    if (options.auth !== false && !currentSession?.token) throw new Error('Sessão expirada. Entre novamente.');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
    Loader.show();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        signal: controller.signal,
        body: JSON.stringify({
          action,
          payload,
          token: currentSession?.token || '',
          requestId: LocalDB.uuid(),
        }),
      });
      if (!res.ok) throw new Error('Falha na comunicação com a planilha (' + res.status + ')');
      const data = await res.json();
      if (data.error) {
        if (/sessão|token|autoriz/i.test(data.error)) setSession(null);
        throw new Error(data.error);
      }
      return data.result;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('Tempo esgotado ao falar com o Apps Script.');
      throw error;
    } finally {
      clearTimeout(timeout);
      Loader.hide();
    }
  }

  async function login({ url, login, password }) {
    setScriptUrl(url);
    const result = await call('login', { login: String(login || '').trim(), password: String(password || '') }, { auth: false });
    setSession(result);
    return result;
  }

  async function setupAccount({ url, login, password, nome }) {
    setScriptUrl(url);
    const result = await call('setupAccount', {
      login: String(login || '').trim(),
      password: String(password || ''),
      nome: String(nome || '').trim(),
    }, { auth: false });
    setSession(result);
    return result;
  }

  async function restoreSession() {
    const storedUrl = await LocalDB.getSetting('scriptUrl', '') || getScriptUrl();
    if (storedUrl) setScriptUrl(storedUrl);
    const stored = await LocalDB.getSetting('session', null);
    if (stored?.token) session = stored;
    else getSession();
    if (!getSession()?.token) return null;
    try {
      await call('ping', {}, { auth: true });
      await LocalDB.setActiveUser(getSession().userId);
      return getSession();
    } catch {
      setSession(null);
      return null;
    }
  }

  return {
    setScriptUrl,
    getScriptUrl,
    getSession,
    setSession,
    call,
    login,
    setupAccount,
    restoreSession,
    syncBatch: (batch) => call('syncBatch', batch),
  };
})();

const SyncEngine = (() => {
  let timer = null;
  let syncing = false;
  let lastResult = null;

  function setIndicator(text, state = '') {
    const el = document.getElementById('sync-status');
    if (!el) return;
    el.textContent = text;
    el.dataset.state = state;
  }

  async function sync(options = {}) {
    if (syncing) return { skipped: true };
    if (!navigator.onLine) {
      setIndicator('Sem conexão', 'offline');
      return { skipped: true };
    }
    if (!API.getSession()?.token) {
      setIndicator('Online — entre para sincronizar', 'online');
      return { skipped: true };
    }
    syncing = true;
    setIndicator('Sincronizando…', 'busy');
    try {
      const batch = await LocalDB.getPendingBatch();
      const hasData = batch.lists.length || batch.contacts.length || batch.history.length || batch.operations.length;
      if (!hasData) {
        lastResult = { count: 0 };
        setIndicator('Online — tudo sincronizado', 'ok');
        return lastResult;
      }
      const result = await API.syncBatch({
        lists: batch.lists,
        contacts: batch.contacts,
        history: batch.history,
        operations: batch.operations,
        clientTime: new Date().toISOString(),
      });
      await LocalDB.markBatchSynced(batch);
      lastResult = result || { count: 0 };
      setIndicator('Online — tudo sincronizado', 'ok');
      if (!options.silent && result?.count) App.toast(`${result.count} registro${result.count > 1 ? 's' : ''} sincronizado${result.count > 1 ? 's' : ''}.`);
      return lastResult;
    } catch (err) {
      const message = String(err?.message || err || '');
      if (!navigator.onLine) setIndicator('Sem conexão', 'offline');
      else if (/URL do Apps Script não configurada/i.test(message)) setIndicator('Online — configure a URL do Apps Script', 'error');
      else if (/sessão|token|login|senha/i.test(message)) setIndicator('Online — faça login novamente', 'error');
      else if (/ação desconhecida|syncBatch|endpoint|implant/i.test(message)) setIndicator('Online — publique o Code.gs novo', 'error');
      else if (/tempo esgotado|timeout|failed to fetch|network/i.test(message)) setIndicator('Online — servidor sem resposta', 'error');
      else setIndicator('Online — falha ao sincronizar', 'error');
      if (!options.silent && window.App) App.toast(navigator.onLine ? 'A internet está disponível, mas o servidor recusou a sincronização. Confira a implantação do Code.gs.' : 'Trabalho salvo neste aparelho. A sincronização será tentada novamente.');
      return { error: err };
    } finally {
      syncing = false;
    }
  }

  function updateConnectionLabel() {
    if (!navigator.onLine) setIndicator('Sem conexão', 'offline');
    else if (!syncing) setIndicator(API.getSession()?.token ? 'Online — pronto para sincronizar' : 'Online — entre para sincronizar', 'online');
  }

  function start() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => sync({ silent: true }), 30000);
    window.addEventListener('online', () => { updateConnectionLabel(); sync({ silent: true }); });
    window.addEventListener('offline', updateConnectionLabel);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') sync({ silent: true });
    });
    updateConnectionLabel();
  }

  return { sync, start, getLastResult: () => lastResult };
})();
