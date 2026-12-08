/**
 * Cópia dos leads para a Planilha Google (Apps Script publicado como App da Web).
 *
 * Regras (AGENTS.md, seção 3, regras 2 e 8):
 * - Só roda depois que o lead está salvo no D1. Nunca antes.
 * - Falhas aqui nunca afetam a resposta ao visitante nem o envio à Meta: tudo é chamado
 *   fora do caminho da resposta (ctx.waitUntil / cron) e os erros ficam só no D1.
 * - URL e token são secrets do Worker (SHEETS_WEBHOOK_URL e SHEETS_WEBHOOK_TOKEN). Nunca no código.
 * - Os logs nunca levam dados pessoais: só o id do lead e o motivo técnico.
 *
 * Este módulo não importa nada da Cloudflare, para poder ser testado em Node (tests/sheets.test.ts).
 */

export const SHEETS_MAX_ATTEMPTS = 20;
export const SHEETS_TIMEZONE = "America/Sao_Paulo";
const SHEETS_TIMEOUT_MS = 15000;
const SHEETS_BATCH_SIZE = 25;
const MAX_CELL_LENGTH = 500;

/** Ordem exata das colunas da planilha (o Apps Script grava nesta ordem). */
export const SHEETS_FIELDS = [
  "dataHora",
  "nome",
  "whatsapp",
  "email",
  "empresa",
  "segmento",
  "faturamento",
  "interesse",
  "origem",
  "pagina",
  "status",
  "id",
];

const STATUS_LABELS = {
  received: "Novo",
  processing: "Novo",
  meta_sent: "WhatsApp automático enviado",
  meta_failed: "Novo (WhatsApp automático pendente)",
};

const log = (level, event, details = {}) => {
  const logger = level === "error" ? console.error : console.log;
  logger(JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...details }));
};

/** Só aceita o endereço de um App da Web do Google Apps Script, sempre em HTTPS. */
export const parseSheetsUrl = (value) => {
  try {
    const url = new URL(String(value || "").trim());
    return url.protocol === "https:" && url.hostname === "script.google.com" ? url.toString() : null;
  } catch {
    return null;
  }
};

export const isSheetsConfigured = (env) =>
  Boolean(parseSheetsUrl(env.SHEETS_WEBHOOK_URL) && String(env.SHEETS_WEBHOOK_TOKEN || "").trim());

/** D1 grava `datetime('now')` em UTC ("AAAA-MM-DD HH:MM:SS"). A planilha mostra no horário de Brasília. */
export const formatSaoPauloDateTime = (d1DateTime) => {
  const date = new Date(`${String(d1DateTime || "").trim().replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: SHEETS_TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value])
  );
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
};

/** O site envia segmento e faturamento dentro de `lead.message` ("Nicho da empresa: …\nFaturamento mensal: …"). */
const fromMessage = (message, label) => {
  const line = String(message || "")
    .split("\n")
    .find((item) => item.startsWith(`${label}:`));
  return line ? line.slice(label.length + 1).trim() : "";
};

export const formatOrigin = (utm) => {
  const parts = ["source", "medium", "campaign", "term", "content"]
    .filter((key) => utm?.[key])
    .map((key) => `utm_${key}=${utm[key]}`);
  return parts.length ? parts.join(" | ") : "Direto (sem UTM)";
};

const cell = (value) => String(value ?? "").slice(0, MAX_CELL_LENGTH);

/** Monta a linha da planilha a partir do lead salvo no D1 (colunas `id`, `status`, `payload_json`, `created_at`). */
export const buildSheetsLead = (row) => {
  const payload = JSON.parse(row.payload_json);
  const lead = payload.lead || {};
  return {
    dataHora: formatSaoPauloDateTime(row.created_at),
    nome: cell(lead.name),
    whatsapp: cell(lead.phone),
    email: cell(lead.email),
    empresa: cell(lead.companyName),
    segmento: cell(fromMessage(lead.message, "Nicho da empresa")),
    faturamento: cell(fromMessage(lead.message, "Faturamento mensal")),
    interesse: cell(lead.serviceInterest),
    origem: cell(formatOrigin(payload.utm)),
    pagina: cell(payload.pageUrl),
    status: STATUS_LABELS[row.status] || "Novo",
    id: String(row.id),
  };
};

/**
 * POST JSON para o Apps Script. O Apps Script não lê cabeçalhos HTTP, por isso o token vai no corpo.
 * Ele sempre responde 200: só `{"ok": true}` conta como gravado.
 */
export const sendToSheets = async (env, lead, fetchImpl = fetch) => {
  const url = parseSheetsUrl(env.SHEETS_WEBHOOK_URL);
  if (!url || !env.SHEETS_WEBHOOK_TOKEN) throw new Error("Google Sheets is not configured.");
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ token: env.SHEETS_WEBHOOK_TOKEN, lead }),
    redirect: "follow",
    signal: AbortSignal.timeout(SHEETS_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!response.ok || data?.ok !== true) {
    const reason = typeof data?.error === "string" ? `: ${data.error.slice(0, 60)}` : data ? "" : " (resposta não-JSON)";
    throw new Error(`Google Sheets rejected the lead (HTTP ${response.status}${reason}).`);
  }
  return data;
};

/** Reserva o lead por 2 minutos para que o envio imediato e o cron não mandem a mesma linha ao mesmo tempo. */
const claimSheetsSync = async (db, leadId) => {
  const result = await db
    .prepare(
      `UPDATE leads SET sheets_next_attempt_at = datetime('now', '+2 minutes')
       WHERE id = ? AND sheets_status != 'synced' AND sheets_attempts < ?
         AND (sheets_next_attempt_at IS NULL OR sheets_next_attempt_at <= datetime('now'))`
    )
    .bind(leadId, SHEETS_MAX_ATTEMPTS)
    .run();
  return Number(result.meta?.changes || 0) === 1;
};

/**
 * Copia um lead já salvo no D1 para a planilha. Nunca lança: devolve o resultado.
 * Sem secrets configurados, não faz nada e o lead fica 'pending' até a planilha ser ligada.
 */
export const syncLeadToSheets = async (env, leadId, fetchImpl = fetch) => {
  try {
    if (!env.LEADS_DB || !isSheetsConfigured(env)) return { ok: false, skipped: "not_configured" };
    if (!(await claimSheetsSync(env.LEADS_DB, leadId))) return { ok: false, skipped: "not_due" };
    const row = await env.LEADS_DB.prepare("SELECT id, status, payload_json, created_at FROM leads WHERE id = ?")
      .bind(leadId)
      .first();
    if (!row) return { ok: false, skipped: "not_found" };
    try {
      await sendToSheets(env, buildSheetsLead(row), fetchImpl);
    } catch (error) {
      await env.LEADS_DB.prepare(
        `UPDATE leads SET sheets_status = 'failed', sheets_attempts = sheets_attempts + 1, sheets_error = ?,
         sheets_next_attempt_at = datetime('now', '+' || min(60, (sheets_attempts + 1) * 5) || ' minutes')
         WHERE id = ?`
      )
        .bind(String(error?.message || "Google Sheets sync failed").slice(0, 500), leadId)
        .run();
      log("error", "sheets_sync_failed", { leadId, message: error?.message });
      return { ok: false, error: error?.message || "failed" };
    }
    await env.LEADS_DB.prepare(
      `UPDATE leads SET sheets_status = 'synced', sheets_synced_at = datetime('now'), sheets_error = NULL,
       sheets_next_attempt_at = NULL WHERE id = ?`
    )
      .bind(leadId)
      .run();
    return { ok: true };
  } catch (error) {
    // Erro do próprio D1 (ex.: migration 0004 ainda não aplicada). O lead continua salvo; o cron tenta de novo.
    log("error", "sheets_sync_unavailable", { leadId, message: error?.message });
    return { ok: false, error: error?.message || "unavailable" };
  }
};

/** Cron: reenvia o que ainda não chegou à planilha (pendentes e falhas), em lotes pequenos. */
export const retryPendingSheets = async (env, fetchImpl = fetch) => {
  if (!env.LEADS_DB || !isSheetsConfigured(env)) return { processed: 0 };
  try {
    const { results = [] } = await env.LEADS_DB.prepare(
      `SELECT id FROM leads WHERE sheets_status != 'synced' AND sheets_attempts < ?
         AND (sheets_next_attempt_at IS NULL OR sheets_next_attempt_at <= datetime('now'))
       ORDER BY id LIMIT ?`
    )
      .bind(SHEETS_MAX_ATTEMPTS, SHEETS_BATCH_SIZE)
      .all();
    for (const row of results) await syncLeadToSheets(env, row.id, fetchImpl);
    return { processed: results.length };
  } catch (error) {
    log("error", "sheets_retry_unavailable", { message: error?.message });
    return { processed: 0 };
  }
};

/** Contagens para /api/admin/health (sem PII). */
export const sheetsHealth = async (env) => {
  try {
    const counts = await env.LEADS_DB.prepare("SELECT sheets_status, COUNT(*) AS count FROM leads GROUP BY sheets_status").all();
    const exhausted = await env.LEADS_DB.prepare(
      "SELECT COUNT(*) AS count FROM leads WHERE sheets_status != 'synced' AND sheets_attempts >= ?"
    )
      .bind(SHEETS_MAX_ATTEMPTS)
      .first();
    return {
      sheetsConfigured: isSheetsConfigured(env),
      sheetsByStatus: Object.fromEntries((counts.results || []).map((row) => [row.sheets_status, row.count])),
      sheetsExhausted: Number(exhausted?.count || 0),
    };
  } catch {
    return { sheetsConfigured: isSheetsConfigured(env), sheetsByStatus: null, sheetsExhausted: 0 };
  }
};
