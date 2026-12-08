/**
 * Backe & Co. — recebe os leads do site (Cloudflare Worker) e grava na planilha.
 *
 * Como instalar: veja docs/google-sheets/README.md.
 *
 * Segurança:
 * - O token NÃO fica neste código. Ele fica em Configurações do projeto → Propriedades do script,
 *   com o nome SHEETS_WEBHOOK_TOKEN, e precisa ser igual ao secret SHEETS_WEBHOOK_TOKEN do Worker.
 * - Sem o token certo, nada é gravado.
 * - As respostas nunca devolvem dados do lead.
 */

const SHEET_NAME = 'Leads';
const TOKEN_PROPERTY = 'SHEETS_WEBHOOK_TOKEN';
const RETENTION_DAYS = 180; // mesmo prazo da Política de Privacidade e do banco (LEAD_RETENTION_DAYS)

// Mesma ordem de SHEETS_FIELDS em worker/src/sheets.js (um teste automático confere).
const FIELDS = ['dataHora', 'nome', 'whatsapp', 'email', 'empresa', 'segmento', 'faturamento', 'interesse', 'origem', 'pagina', 'status', 'id'];
const HEADERS = [
  'Data/hora (Brasília)',
  'Nome',
  'WhatsApp',
  'E-mail',
  'Empresa',
  'Segmento',
  'Faturamento',
  'Interesse',
  'Origem/UTM',
  'Página',
  'Status',
  'ID do lead',
];
const ID_COLUMN = FIELDS.indexOf('id') + 1;

/** Recebe o POST do Worker: { token, lead: { dataHora, nome, ..., id } }. */
function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const expected = PropertiesService.getScriptProperties().getProperty(TOKEN_PROPERTY);
    if (!expected || !safeEqual_(String(body.token || ''), expected)) {
      return json_({ ok: false, error: 'unauthorized' });
    }

    const lead = body.lead;
    if (!lead || !/^\d+$/.test(String(lead.id || ''))) {
      return json_({ ok: false, error: 'invalid_payload' });
    }

    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      const sheet = getSheet_();
      // O Worker pode reenviar o mesmo lead (cron). Se o ID já existe, não duplica nem apaga o que a equipe editou.
      if (findLeadRow_(sheet, lead.id)) return json_({ ok: true, duplicate: true });

      const row = FIELDS.map(function (key) {
        return clean_(lead[key]);
      });
      const target = sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length);
      target.setNumberFormat('@'); // texto puro: WhatsApp não vira número nem notação científica
      target.setValues([row]);
      return json_({ ok: true });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    console.error('backe_sheets_error', err && err.message); // sem dados do lead no log
    return json_({ ok: false, error: 'server_error' });
  }
}

/** Teste rápido no navegador: abre a URL /exec e deve mostrar {"ok":true,"service":"backe-leads"}. */
function doGet() {
  return json_({ ok: true, service: 'backe-leads' });
}

/**
 * Apaga linhas com mais de 180 dias (LGPD: mesmo prazo do banco).
 * Rode instalarLimpezaDiaria() uma vez para agendar esta limpeza todo dia de madrugada.
 */
function limparLeadsAntigos() {
  const sheet = getSheet_();
  const last = sheet.getLastRow();
  if (last < 2) return;
  const limite = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const datas = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (let i = datas.length - 1; i >= 0; i -= 1) {
    const data = parseDataHora_(datas[i][0]);
    if (data && data < limite) sheet.deleteRow(i + 2);
  }
}

function instalarLimpezaDiaria() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) {
      return t.getHandlerFunction() === 'limparLeadsAntigos';
    })
    .forEach(function (t) {
      ScriptApp.deleteTrigger(t);
    });
  ScriptApp.newTrigger('limparLeadsAntigos').timeBased().everyDays(1).atHour(3).create();
}

/* ── auxiliares ── */

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function findLeadRow_(sheet, id) {
  const last = sheet.getLastRow();
  if (last < 2) return null;
  return sheet
    .getRange(2, ID_COLUMN, last - 1, 1)
    .createTextFinder(String(id))
    .matchEntireCell(true)
    .findNext();
}

/** Texto limpo e sem fórmulas: um valor que começa com = + - @ vira texto (evita injeção de fórmula). */
function clean_(value) {
  const text = String(value === null || value === undefined ? '' : value).slice(0, 500);
  return /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
}

/** "dd/mm/aaaa hh:mm:ss" (horário de Brasília) → Date. */
function parseDataHora_(value) {
  if (value instanceof Date) return value;
  const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  return new Date(m[3] + '-' + m[2] + '-' + m[1] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + '-03:00');
}

function safeEqual_(a, b) {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
