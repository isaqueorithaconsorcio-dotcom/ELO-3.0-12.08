/*
 * Code.gs — backend do Elo CRM local-first.
 *
 * Cada vendedor usa uma planilha própria e uma implantação própria deste script.
 * O navegador trabalha no IndexedDB; este endpoint recebe apenas lotes assíncronos.
 * Para habilitar a planilha master, substitua MASTER_SHEET_ID pelo ID correto.
 */

const MASTER_SHEET_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_MASTER';
const SESSION_TTL_SECONDS = 21600;
const PASSWORD_SALT = 'elo-crm-v1';

function doGet() {
  return jsonResponse({ result: 'Elo API local-first ativa.' });
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const action = body.action;
    const payload = body.payload || {};
    const publicActions = { login, setupAccount };
    let result;
    if (publicActions[action]) {
      result = publicActions[action](payload);
    } else {
      const session = requireSession(body.token);
      const handlers = { ping, syncBatch };
      if (!handlers[action]) throw new Error('Ação desconhecida: ' + action);
      result = handlers[action](payload, session, body);
    }
    return jsonResponse({ result });
  } catch (err) {
    return jsonResponse({ error: err && err.message ? err.message : String(err) });
  }
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function userSS() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function masterSS() {
  if (!MASTER_SHEET_ID || MASTER_SHEET_ID.indexOf('COLE_AQUI') === 0) return null;
  return SpreadsheetApp.openById(MASTER_SHEET_ID);
}

function nowISO() {
  return new Date().toISOString();
}

function getOrCreateSheet(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
  } else {
    ensureHeaders(sheet, headers);
  }
  return sheet;
}

function ensureHeaders(sheet, requiredHeaders) {
  const lastColumn = Math.max(sheet.getLastColumn(), 1);
  const current = sheet.getRange(1, 1, 1, lastColumn).getValues()[0].map(String);
  const headers = current.filter((value) => value !== '');
  let changed = false;
  requiredHeaders.forEach((header) => {
    if (headers.indexOf(header) === -1) { headers.push(header); changed = true; }
  });
  if (changed || !headers.length) sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  return headers;
}

function formatCellValue(value) {
  if (!(value instanceof Date)) return value;
  const timezone = Session.getScriptTimeZone();
  const dateOnly = value.getHours() === 0 && value.getMinutes() === 0 && value.getSeconds() === 0;
  return Utilities.formatDate(value, timezone, dateOnly ? 'yyyy-MM-dd' : "yyyy-MM-dd'T'HH:mm:ss");
}

function sheetObjects(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  const data = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
  const headers = data.shift().map(String);
  return data.map((row) => {
    const object = {};
    headers.forEach((header, index) => { object[header] = formatCellValue(row[index]); });
    return object;
  });
}

function normalize(value) {
  return String(value == null ? '' : value).trim();
}

function normalizeLogin(value) {
  return normalize(value).toLowerCase();
}

function normalizePhone(value) {
  return normalize(value).replace(/\D/g, '');
}

function hashPassword(password) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, PASSWORD_SALT + '|' + String(password || ''), Utilities.Charset.UTF_8);
  return bytes.map((byte) => {
    const value = byte < 0 ? byte + 256 : byte;
    return ('0' + value.toString(16)).slice(-2);
  }).join('');
}

function usersSheet() {
  return getOrCreateSheet(userSS(), 'Usuarios', ['id', 'login', 'senhaHash', 'nome', 'ativo', 'criadoEm', 'atualizadoEm']);
}

function findUser(login) {
  const sheet = usersSheet();
  return sheetObjects(sheet).find((user) => normalizeLogin(user.login) === normalizeLogin(login) && String(user.ativo).toLowerCase() !== 'false') || null;
}

function createSession(user) {
  const token = Utilities.getUuid();
  CacheService.getScriptCache().put('session_' + token, JSON.stringify({ userId: user.id, login: user.login, nome: user.nome }), SESSION_TTL_SECONDS);
  return { token, userId: user.id, login: user.login, nome: user.nome, expiresIn: SESSION_TTL_SECONDS };
}

function requireSession(token) {
  if (!token) throw new Error('Sessão não informada. Entre novamente.');
  const value = CacheService.getScriptCache().get('session_' + token);
  if (!value) throw new Error('Sessão expirada. Entre novamente.');
  return JSON.parse(value);
}

function login(payload) {
  const loginValue = normalizeLogin(payload.login);
  const password = String(payload.password || '');
  if (!loginValue || !password) throw new Error('Informe login e senha.');
  const user = findUser(loginValue);
  if (!user || user.senhaHash !== hashPassword(password)) throw new Error('Login ou senha inválidos.');
  return createSession(user);
}

function setupAccount(payload) {
  const loginValue = normalizeLogin(payload.login);
  const password = String(payload.password || '');
  const name = normalize(payload.nome);
  if (!loginValue || !password || !name) throw new Error('Nome, login e senha são obrigatórios.');
  if (password.length < 6) throw new Error('A senha precisa ter pelo menos 6 caracteres.');
  const sheet = usersSheet();
  const existing = sheetObjects(sheet);
  if (existing.some((user) => normalizeLogin(user.login) === loginValue)) throw new Error('Este login já existe nesta planilha.');
  if (existing.some((user) => String(user.ativo).toLowerCase() !== 'false')) throw new Error('Esta planilha já possui um vendedor cadastrado.');
  const user = { id: Utilities.getUuid(), login: loginValue, senhaHash: hashPassword(password), nome: name, ativo: true, criadoEm: nowISO(), atualizadoEm: nowISO() };
  appendObjectsInBlock(sheet, [user], 'id');
  return createSession(user);
}

function ping() {
  return { ok: true, serverTime: nowISO() };
}

function appendObjectsInBlock(sheet, objects, key) {
  if (!objects || !objects.length) return 0;
  const headers = ensureHeaders(sheet, Object.keys(objects[0]));
  const existing = sheetObjects(sheet);
  const indexByKey = {};
  existing.forEach((row, index) => { if (key && row[key] !== undefined) indexByKey[String(row[key])] = index; });
  const rows = existing.map((row) => headers.map((header) => row[header] !== undefined ? row[header] : ''));
  let changed = 0;
  objects.forEach((object) => {
    const row = headers.map((header) => object[header] !== undefined ? object[header] : '');
    const rowIndex = key && object[key] !== undefined ? indexByKey[String(object[key])] : undefined;
    if (rowIndex !== undefined) {
      const current = existing[rowIndex] || {};
      const incomingDate = new Date(object.updatedAt || object.timestamp || object.data || 0).getTime();
      const currentDate = new Date(current.updatedAt || current.timestamp || current.data || 0).getTime();
      if (!currentDate || !incomingDate || incomingDate >= currentDate) rows[rowIndex] = row;
    } else {
      if (key && object[key] !== undefined) indexByKey[String(object[key])] = rows.length;
      rows.push(row);
    }
    changed++;
  });
  sheet.clearContents();
  sheet.getRange(1, 1, rows.length + 1, headers.length).setValues([headers].concat(rows));
  return changed;
}

function deleteByKey(sheet, key, value) {
  const headers = ensureHeaders(sheet, [key]);
  const rows = sheetObjects(sheet).filter((row) => String(row[key]) !== String(value));
  const values = rows.map((row) => headers.map((header) => row[header] !== undefined ? row[header] : ''));
  sheet.clearContents();
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  if (values.length) sheet.getRange(2, 1, values.length, headers.length).setValues(values);
}

const LIST_HEADERS = ['uuid', 'name', 'createdAt', 'updatedAt', 'count', 'usuarioId'];
const CONTACT_HEADERS = ['uuid', 'listId', 'listName', 'name', 'phone', 'email', 'company', 'city', 'role', 'notes', 'status', 'lastCalledAt', 'callCount', 'nextReturnDate', 'nextReturnTime', 'summary', 'createdAt', 'updatedAt', 'usuarioId'];
const HISTORY_HEADERS = ['uuid', 'contactId', 'phone', 'status', 'notes', 'duration', 'timestamp', 'nextReturnDate', 'nextReturnTime', 'usuarioId'];
const MASTER_HEADERS = ['uuid', 'usuarioId', 'usuario', 'lista', 'nome', 'telefone', 'status', 'resumo', 'data', 'proximoRetorno', 'proximaHora', 'reuniao', 'venda', 'tipo'];

function syncBatch(payload, session) {
  const lists = Array.isArray(payload.lists) ? payload.lists : [];
  const contacts = Array.isArray(payload.contacts) ? payload.contacts : [];
  const history = Array.isArray(payload.history) ? payload.history : [];
  const operations = Array.isArray(payload.operations) ? payload.operations : [];
  const ss = userSS();
  const listSheet = getOrCreateSheet(ss, 'Listas', LIST_HEADERS);
  const contactSheet = getOrCreateSheet(ss, 'Contatos', CONTACT_HEADERS);
  const historySheet = getOrCreateSheet(ss, 'Historico', HISTORY_HEADERS);
  const configSheet = getOrCreateSheet(ss, 'Config', ['chave', 'valor']);

  const listObjects = lists.map((list) => ({
    uuid: normalize(list.uuid), name: normalize(list.name), createdAt: list.createdAt || nowISO(), updatedAt: list.updatedAt || nowISO(), count: Number(list.count || 0), usuarioId: session.userId,
  })).filter((list) => list.uuid && list.name);
  const contactObjects = contacts.map((contact) => ({
    uuid: normalize(contact.uuid), listId: normalize(contact.listId), listName: normalize(contact.listName), name: normalize(contact.name), phone: normalize(contact.phone), email: normalize(contact.email), company: normalize(contact.company), city: normalize(contact.city), role: normalize(contact.role), notes: normalize(contact.notes), status: normalize(contact.status) || 'pending', lastCalledAt: contact.lastCalledAt || '', callCount: Number(contact.callCount || 0), nextReturnDate: normalize(contact.nextReturnDate), nextReturnTime: normalize(contact.nextReturnTime), summary: normalize(contact.summary), createdAt: contact.createdAt || nowISO(), updatedAt: contact.updatedAt || nowISO(), usuarioId: session.userId,
  })).filter((contact) => contact.uuid && contact.name && contact.phone);
  const historyObjects = history.map((item) => ({
    uuid: normalize(item.uuid), contactId: normalize(item.contactId), phone: normalize(item.phone), status: normalize(item.status), notes: normalize(item.notes), duration: Number(item.duration || 0), timestamp: item.timestamp || nowISO(), nextReturnDate: normalize(item.nextReturnDate), nextReturnTime: normalize(item.nextReturnTime), usuarioId: session.userId,
  })).filter((item) => item.uuid && item.contactId && item.status);

  const countLists = appendObjectsInBlock(listSheet, listObjects, 'uuid');
  const countContacts = appendObjectsInBlock(contactSheet, contactObjects, 'uuid');
  const countHistory = appendObjectsInBlock(historySheet, historyObjects, 'uuid');

  const configOperation = operations.find((operation) => operation.type === 'upsertConfig');
  if (configOperation && configOperation.payload && configOperation.payload.config) {
    const config = configOperation.payload.config;
    const configRows = sheetObjects(configSheet);
    const map = {};
    configRows.forEach((row) => { map[row.chave] = row.valor; });
    Object.keys(config).forEach((key) => { map[key] = config[key]; });
    const values = Object.keys(map).map((key) => [key, map[key]]);
    configSheet.clearContents();
    configSheet.getRange(1, 1, values.length + 1, 2).setValues([['chave', 'valor']].concat(values));
  }

  operations.filter((operation) => operation.type === 'deleteList').forEach((operation) => {
    const listId = operation.payload && operation.payload.listId;
    if (listId) {
      deleteByKey(listSheet, 'uuid', listId);
      const contactsRows = sheetObjects(contactSheet).filter((row) => String(row.listId) !== String(listId));
      rewriteSheet(contactSheet, CONTACT_HEADERS, contactsRows);
    }
  });

  const masterRows = historyObjects.map((item) => {
    const contact = contactObjects.find((row) => row.uuid === item.contactId) || {};
    return { uuid: item.uuid, usuarioId: session.userId, usuario: session.nome, lista: contact.listName || '', nome: contact.name || '', telefone: item.phone, status: item.status, resumo: item.notes, data: item.timestamp, proximoRetorno: item.nextReturnDate, proximaHora: item.nextReturnTime, reuniao: item.status === 'Reunião agendada', venda: item.status === 'Venda realizada', tipo: 'historico' };
  });
  const master = masterSS();
  if (master && masterRows.length) appendObjectsInBlock(getOrCreateSheet(master, 'Registros', MASTER_HEADERS), masterRows, 'uuid');

  return { ok: true, count: countLists + countContacts + countHistory, received: { lists: countLists, contacts: countContacts, history: countHistory, operations: operations.length }, serverTime: nowISO() };
}

function rewriteSheet(sheet, headers, objects) {
  const values = objects.map((row) => headers.map((header) => row[header] !== undefined ? row[header] : ''));
  sheet.clearContents();
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  if (values.length) sheet.getRange(2, 1, values.length, headers.length).setValues(values);
}
