/* db.js — persistência local-first do Elo CRM.
 * A operação do vendedor não depende do Apps Script. O navegador mantém
 * listas, contatos, histórico e operações pendentes no IndexedDB.
 */

const LocalDB = (() => {
  const db = new Dexie('EloCRM_DB');
  db.version(1).stores({
    lists: '++id, uuid, name, createdAt, updatedAt, synced',
    contacts: '++id, uuid, listId, listName, name, phone, status, lastCalledAt, synced, [listId+status]',
    history: '++id, uuid, contactId, phone, status, timestamp, synced',
    userSettings: '&key',
    operations: '++id, opId, type, synced, createdAt',
  });

  let readyPromise;
  let activeUserId = null;

  const nowISO = () => new Date().toISOString();
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `elo_${Date.now()}_${Math.random().toString(16).slice(2)}`);

  function ready() {
    if (!readyPromise) readyPromise = db.open();
    return readyPromise;
  }

  async function getSetting(key, fallback = null) {
    await ready();
    const item = await db.userSettings.get(key);
    return item ? item.value : fallback;
  }

  async function setSetting(key, value) {
    await ready();
    await db.userSettings.put({ key, value });
    return value;
  }

  async function removeSetting(key) {
    await ready();
    return db.userSettings.delete(key);
  }

  async function queueOperation(type, payload) {
    await ready();
    const item = { opId: uuid(), type, payload, createdAt: nowISO(), synced: false };
    await db.operations.add(item);
    return item;
  }

  async function createListWithContacts(name, rawContacts) {
    await ready();
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Informe um nome para a lista.');

    const list = {
      uuid: uuid(),
      name: cleanName,
      createdAt: nowISO(),
      updatedAt: nowISO(),
      synced: false,
      count: rawContacts.length,
    };
    const contacts = rawContacts.map((source) => ({
      uuid: uuid(),
      listId: list.uuid,
      listName: cleanName,
      name: String(source.nome || '').trim(),
      phone: String(source.telefone || '').trim(),
      email: String(source.email || '').trim(),
      company: String(source.empresa || '').trim(),
      city: String(source.cidade || '').trim(),
      role: String(source.cargo || '').trim(),
      notes: String(source.observacoes || '').trim(),
      status: 'pending',
      lastCalledAt: null,
      callCount: 0,
      nextReturnDate: '',
      nextReturnTime: '',
      summary: '',
      createdAt: nowISO(),
      updatedAt: nowISO(),
      synced: false,
    })).filter((contact) => contact.name && contact.phone);

    if (!contacts.length) throw new Error('Nenhum contato válido foi encontrado.');
    list.count = contacts.length;

    await db.transaction('rw', db.lists, db.contacts, db.operations, async () => {
      await db.lists.add(list);
      await db.contacts.bulkAdd(contacts);
      await db.operations.add({
        opId: uuid(),
        type: 'upsertList',
        payload: { list },
        createdAt: nowISO(),
        synced: false,
      });
      await db.operations.add({
        opId: uuid(),
        type: 'upsertContacts',
        payload: { contacts },
        createdAt: nowISO(),
        synced: false,
      });
    });

    return { list, contacts };
  }

  async function getLists() {
    await ready();
    const lists = await db.lists.orderBy('createdAt').reverse().toArray();
    const contacts = await db.contacts.toArray();
    return lists.map((list) => {
      const rows = contacts.filter((contact) => contact.listId === list.uuid);
      const done = rows.filter((contact) => contact.status && contact.status !== 'pending').length;
      const pct = rows.length ? Math.round((done / rows.length) * 100) : 0;
      return {
        ...list,
        nome: list.name,
        qtd: rows.length,
        feitos: done,
        pct,
        status: pct === 100 ? 'Finalizada' : pct === 0 ? 'Não iniciada' : 'Em andamento',
      };
    });
  }

  async function getListContacts(listId) {
    await ready();
    return db.contacts.where('listId').equals(listId).sortBy('name');
  }

  async function getNextContact(listId, excludeIds = []) {
    await ready();
    const contacts = await db.contacts.where('[listId+status]').equals([listId, 'pending']).sortBy('id');
    return contacts.find((contact) => !excludeIds.includes(contact.uuid)) || null;
  }

  async function updateContact(contactId, patch, operationType = null) {
    await ready();
    const current = await db.contacts.get(contactId);
    if (!current) return null;
    const updated = { ...current, ...patch, updatedAt: nowISO(), synced: false };
    await db.contacts.put(updated);
    if (operationType) await queueOperation(operationType, { contact: updated });
    return updated;
  }

  async function saveCall(contact, entry) {
    await ready();
    const timestamp = entry.timestamp || nowISO();
    const history = {
      uuid: uuid(),
      contactId: contact.uuid,
      phone: contact.phone,
      status: entry.status,
      notes: String(entry.resumo || '').trim(),
      duration: Number(entry.duration || 0),
      timestamp,
      nextReturnDate: entry.proximaData || '',
      nextReturnTime: entry.proximaHora || '',
      userId: activeUserId || '',
      synced: false,
    };
    const contactPatch = {
      status: entry.status,
      lastCalledAt: timestamp,
      callCount: (Number(contact.callCount) || 0) + 1,
      nextReturnDate: entry.proximaData || '',
      nextReturnTime: entry.proximaHora || '',
      summary: String(entry.resumo || '').trim(),
    };

    await db.transaction('rw', db.contacts, db.history, async () => {
      await db.contacts.update(contact.id, { ...contactPatch, updatedAt: nowISO(), synced: false });
      await db.history.add(history);
    });
    return history;
  }

  async function getHistory(contactUuid) {
    await ready();
    const rows = await db.history.where('contactId').equals(String(contactUuid)).toArray();
    return rows.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  async function getAgenda() {
    await ready();
    const contacts = await db.contacts.toArray();
    return contacts
      .filter((contact) => contact.nextReturnDate)
      .sort((a, b) => `${a.nextReturnDate} ${a.nextReturnTime || '00:00'}`.localeCompare(`${b.nextReturnDate} ${b.nextReturnTime || '00:00'}`));
  }

  async function getReports(period = 'daily') {
    await ready();
    const days = { daily: 1, weekly: 7, monthly: 30 }[period] || 1;
    const cutoff = Date.now() - days * 86400000;
    const history = (await db.history.toArray()).filter((item) => new Date(item.timestamp).getTime() >= cutoff);
    const reunioes = history.filter((item) => item.status === 'Reunião agendada').length;
    const vendas = history.filter((item) => item.status === 'Venda realizada').length;
    return {
      ligacoes: history.length,
      reunioes,
      vendas,
      conversao: history.length ? Math.round((vendas / history.length) * 100) : 0,
    };
  }

  async function getAchievements() {
    const history = await db.history.toArray();
    const total = history.length;
    const meetings = history.filter((item) => item.status === 'Reunião agendada').length;
    return [
      { titulo: 'Primeira reunião', progresso: meetings >= 1 ? 'desbloqueada' : 'bloqueada', unlocked: meetings >= 1 },
      { titulo: '100 ligações', progresso: total >= 100 ? 'desbloqueada' : `${total} / 100`, unlocked: total >= 100 },
      { titulo: '500 ligações', progresso: total >= 500 ? 'desbloqueada' : `${total} / 500`, unlocked: total >= 500 },
      { titulo: '10 reuniões', progresso: meetings >= 10 ? 'desbloqueada' : `${meetings} / 10`, unlocked: meetings >= 10 },
    ];
  }

  async function renameList(listId, newName) {
    await ready();
    const list = await db.lists.get(listId);
    if (!list) return;
    const cleanName = String(newName || '').trim();
    if (!cleanName) throw new Error('Informe um nome válido.');
    await db.transaction('rw', db.lists, db.contacts, async () => {
      await db.lists.update(list.id, { name: cleanName, updatedAt: nowISO(), synced: false });
      const contacts = await db.contacts.where('listId').equals(list.uuid).toArray();
      await Promise.all(contacts.map((contact) => db.contacts.update(contact.id, { listName: cleanName, updatedAt: nowISO(), synced: false })));
    });
    return queueOperation('renameList', { listId: list.uuid, oldName: list.name, newName: cleanName });
  }

  async function deleteList(listId) {
    await ready();
    const list = await db.lists.get(listId);
    if (!list) return;
    await db.transaction('rw', db.lists, db.contacts, async () => {
      await db.contacts.where('listId').equals(list.uuid).delete();
      await db.lists.delete(list.id);
    });
    return queueOperation('deleteList', { listId: list.uuid, listName: list.name });
  }

  async function resetList(listId) {
    await ready();
    const list = await db.lists.get(listId);
    if (!list) return;
    const contacts = await db.contacts.where('listId').equals(list.uuid).toArray();
    await db.transaction('rw', db.contacts, async () => {
      await Promise.all(contacts.map((contact) => db.contacts.update(contact.id, {
        status: 'pending', lastCalledAt: null, callCount: 0, nextReturnDate: '', nextReturnTime: '', summary: '', updatedAt: nowISO(), synced: false,
      })));
    });
    return queueOperation('resetList', { listId: list.uuid });
  }

  async function saveConfig(config) {
    const current = (await getSetting('config', {})) || {};
    const next = { ...current, ...config, updatedAt: nowISO() };
    await setSetting('config', next);
    await queueOperation('upsertConfig', { config: next });
    return next;
  }

  async function getPendingBatch() {
    await ready();
    const [lists, contacts, history, operations] = await Promise.all([
      db.lists.where('synced').equals(false).toArray(),
      db.contacts.where('synced').equals(false).toArray(),
      db.history.where('synced').equals(false).toArray(),
      db.operations.where('synced').equals(false).sortBy('createdAt'),
    ]);
    return { lists, contacts, history, operations };
  }

  async function markBatchSynced(batch) {
    await ready();
    await db.transaction('rw', db.lists, db.contacts, db.history, db.operations, async () => {
      if (batch.lists?.length) await db.lists.bulkPut(batch.lists.map((item) => ({ ...item, synced: true })));
      if (batch.contacts?.length) await db.contacts.bulkPut(batch.contacts.map((item) => ({ ...item, synced: true })));
      if (batch.history?.length) await db.history.bulkPut(batch.history.map((item) => ({ ...item, synced: true })));
      if (batch.operations?.length) await db.operations.bulkPut(batch.operations.map((item) => ({ ...item, synced: true })));
    });
  }

  async function setActiveUser(userId) {
    activeUserId = userId || null;
    return activeUserId;
  }

  async function clearLocalData() {
    await ready();
    await db.transaction('rw', db.lists, db.contacts, db.history, db.operations, async () => {
      await Promise.all([db.lists.clear(), db.contacts.clear(), db.history.clear(), db.operations.clear()]);
    });
  }

  return {
    db, ready, uuid, nowISO, getSetting, setSetting, removeSetting, setActiveUser, clearLocalData,
    queueOperation, createListWithContacts, getLists, getListContacts, getNextContact,
    updateContact, saveCall, getHistory, getAgenda, getReports, getAchievements,
    renameList, deleteList, resetList, saveConfig, getPendingBatch, markBatchSynced,
  };
})();
