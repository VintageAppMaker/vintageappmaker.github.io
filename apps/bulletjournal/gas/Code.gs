/**
 * 하루 한 줄 불렛저널 Google Apps Script 동기화 API
 * 배포: 웹 앱, 사용자 본인으로 실행, 액세스 권한은 필요에 맞게 선택
 * Script Properties: SYNC_TOKEN (필수), SPREADSHEET_ID (setupJournalSync 실행 후 자동 저장)
 */
const JOURNAL_SHEET_NAME = 'JournalSync';
const CHUNK_SIZE = 40000; // Sheets 셀 한도 50,000자보다 작게 유지

function setupJournalSync() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('SPREADSHEET_ID');
  if (!id) {
    const spreadsheet = SpreadsheetApp.create('하루 한 줄 불렛저널 동기화');
    id = spreadsheet.getId();
    props.setProperty('SPREADSHEET_ID', id);
  }
  const sheet = getSheet_();
  sheet.getRange(1, 1, 1, 3).setValues([['chunk', 'json', 'updatedAt']]);
  return id;
}

function doGet() {
  return json_({ ok: true, service: 'haru-journal-sync', method: 'POST', actions: ['read', 'write'] });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse(e && e.postData && e.postData.contents || '{}');
    const expected = PropertiesService.getScriptProperties().getProperty('SYNC_TOKEN');
    if (!expected) return json_({ ok: false, error: 'SYNC_TOKEN is not configured' });
    if (!body.token || !constantTimeEquals_(String(body.token), expected)) {
      return json_({ ok: false, error: 'Unauthorized' });
    }
    if (body.action === 'read') {
      const data = readData_();
      const updatedAt = getUpdatedAt_(getSheet_());
      data.updatedAt = updatedAt;
      data.syncBaseAt = updatedAt;
      return json_({ ok: true, data: data, updatedAt: updatedAt });
    }
    if (body.action !== 'sync' && body.action !== 'write') return json_({ ok: false, error: 'Unknown action' });
    if (!isJournal_(body.data)) return json_({ ok: false, error: 'Invalid journal data' });

    lock.waitLock(15000);
    const sheet = getSheet_();
    const serverData = readDataOrNull_(sheet);
    const serverUpdatedAt = getUpdatedAt_(sheet);
    const serverTime = timestamp_(serverUpdatedAt);
    const clientTime = timestamp_(body.data.updatedAt);

    // A client without a sync baseline must first receive the server snapshot.
    // This prevents a newly opened browser from replacing the existing journal.
    const hasClientBaseline = timestamp_(body.data.syncBaseAt) > 0;
    const clientIsNewer = hasClientBaseline && clientTime > serverTime;
    if (body.action === 'sync') {
      if (!serverData || clientIsNewer) {
        const saved = writeData_(sheet, body.data, serverUpdatedAt);
        return json_({ ok: true, decision: 'uploaded', data: saved.data, updatedAt: saved.updatedAt });
      }
      serverData.updatedAt = serverUpdatedAt;
      serverData.syncBaseAt = serverUpdatedAt;
      return json_({
        ok: true,
        decision: clientTime === serverTime ? 'unchanged' : 'downloaded',
        data: serverData,
        updatedAt: serverUpdatedAt
      });
    }

    // Keep older app versions from overwriting a newer server snapshot.
    if (serverData && !clientIsNewer) {
      return json_({ ok: false, error: 'Server has the current baseline. Reload and sync again to receive it.' });
    }
    const saved = writeData_(sheet, body.data, serverUpdatedAt);
    return json_({ ok: true, bytes: saved.bytes, chunks: saved.chunks, updatedAt: saved.updatedAt });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}

function writeData_(sheet, data, previousUpdatedAt) {
  const previousTime = timestamp_(previousUpdatedAt);
  const updatedAt = new Date(Math.max(Date.now(), previousTime + 1)).toISOString();
  const stored = Object.assign({}, data, { updatedAt: updatedAt, syncBaseAt: updatedAt });
  const serialized = JSON.stringify(stored);
  const chunks = [];
  for (let i = 0; i < serialized.length; i += CHUNK_SIZE) chunks.push(serialized.slice(i, i + CHUNK_SIZE));
  const rows = chunks.map((chunk, i) => [i, chunk, updatedAt]);
  sheet.clearContents();
  sheet.getRange(1, 1, 1, 3).setValues([['chunk', 'json', 'updatedAt']]);
  if (rows.length) sheet.getRange(2, 1, rows.length, 3).setValues(rows);
  return { data: stored, bytes: serialized.length, chunks: chunks.length, updatedAt: updatedAt };
}

function getSheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id) throw new Error('Run setupJournalSync() once from the Apps Script editor');
  const spreadsheet = SpreadsheetApp.openById(id);
  return spreadsheet.getSheetByName(JOURNAL_SHEET_NAME) || spreadsheet.insertSheet(JOURNAL_SHEET_NAME);
}

function readData_() {
  const sheet = getSheet_();
  const data = readDataOrNull_(sheet);
  if (!data) throw new Error('No cloud backup exists yet');
  return data;
}

function readDataOrNull_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const chunks = sheet.getRange(2, 1, lastRow - 1, 2).getValues()
    .sort((a, b) => Number(a[0]) - Number(b[0])).map(row => String(row[1]));
  const data = JSON.parse(chunks.join(''));
  if (!isJournal_(data)) throw new Error('Cloud backup is invalid');
  return data;
}

function getUpdatedAt_(sheet) {
  if (sheet.getLastRow() < 2) return '';
  const value = sheet.getRange('C2').getValue();
  return value instanceof Date ? value.toISOString() : String(value || '');
}

function timestamp_(value) {
  const result = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(result) ? result : 0;
}

function isJournal_(data) {
  return !!data && typeof data === 'object' && Array.isArray(data.logs) &&
    Array.isArray(data.habits) && Array.isArray(data.topics);
}

function constantTimeEquals_(a, b) {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function json_(value) {
  return ContentService.createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}

