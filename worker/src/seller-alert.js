/**
 * Aviso de lead novo no WhatsApp da equipe comercial.
 *
 * Regras (AGENTS.md, seção 3):
 * - Só roda dentro do LeadAutomationWorkflow, depois que o lead está salvo no D1 e distribuído.
 * - Falha aqui nunca afeta a resposta ao visitante nem o envio ao lead: o erro fica só no D1.
 * - O telefone de quem recebe o aviso vem da tabela `sellers` no D1. Nunca do repositório.
 * - Os logs nunca levam dados pessoais: só o id do lead e o motivo técnico.
 *
 * O aviso usa um template aprovado na Meta (META_WHATSAPP_SELLER_TEMPLATE_NAME), com 4 variáveis:
 * {{1}} nome, {{2}} WhatsApp, {{3}} empresa e {{4}} interesse.
 *
 * Este módulo não importa nada da Cloudflare, para poder ser testado em Node (tests/seller-alert.test.ts).
 */

/* A Meta recusa variáveis de template com quebra de linha, tabulação ou mais de 4 espaços seguidos. */
const META_PARAM_UNSAFE = /[\n\r\t]+| {4,}/g;
const MAX_PARAM_LENGTH = 120;

const templateParam = (value, fallback) => {
  const text = String(value ?? "").replace(META_PARAM_UNSAFE, " ").trim().slice(0, MAX_PARAM_LENGTH);
  return text || fallback;
};

export const formatAlertPhone = (value) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits ? `+${digits}` : "não informado";
};

/** Envio de templates ao lead (boas-vindas e follow-up). Fica desligado com META_WHATSAPP_SEND_TO_LEADS = "false". */
export const isLeadMessagingEnabled = (env) => Boolean(env.META_WHATSAPP_TEMPLATE_NAME) &&
  String(env.META_WHATSAPP_SEND_TO_LEADS ?? "true").trim().toLowerCase() !== "false";

export const isSellerAlertEnabled = (env) => Boolean(env.META_WHATSAPP_SELLER_TEMPLATE_NAME);

export const buildSellerAlertRequest = (leadPayload, sellerPhone, env) => {
  if (!env.META_WHATSAPP_SELLER_TEMPLATE_NAME) throw new Error("Seller alert template is not configured.");
  if (!sellerPhone) throw new Error("Seller has no phone.");
  const lead = leadPayload?.lead || {};
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: String(sellerPhone).replace(/\D/g, ""),
    type: "template",
    template: {
      name: env.META_WHATSAPP_SELLER_TEMPLATE_NAME,
      language: { code: env.META_WHATSAPP_TEMPLATE_LANGUAGE || "pt_BR" },
      components: [{ type: "body", parameters: [
        { type: "text", text: templateParam(lead.name, "sem nome") },
        { type: "text", text: formatAlertPhone(lead.phone) },
        { type: "text", text: templateParam(lead.companyName, "não informada") },
        { type: "text", text: templateParam(lead.serviceInterest, "não informado") },
      ] }],
    },
  };
};

/**
 * Vendedor ativo atribuído ao lead, com telefone. Retorna null se não houver.
 * Leads com mais de 24 horas não geram aviso: evita uma enxurrada de avisos antigos
 * quando a automação é ligada pela primeira vez e o Cron inicia os leads pendentes.
 */
export const loadAssignedSeller = async (db, leadId) => {
  const seller = await db.prepare(
    `SELECT s.id, s.phone FROM leads l JOIN sellers s ON s.id = l.seller_id
     WHERE l.id = ? AND s.active = 1 AND l.created_at >= datetime('now', '-1 day')`
  ).bind(leadId).first();
  return seller?.phone ? seller : null;
};

/** Registra o aviso em lead_messages com message_type 'seller_alert', separado das mensagens ao lead. */
export const recordSellerAlert = (db, leadId, templateName, messageId) => db.prepare(
  `INSERT OR IGNORE INTO lead_messages (lead_id, direction, message_type, template_name, meta_message_id, status)
   VALUES (?, 'outbound', 'seller_alert', ?, ?, 'sent')`
).bind(leadId, templateName, messageId).run();

export const recordSellerAlertFailure = (db, leadId, templateName, error) => db.prepare(
  `INSERT INTO lead_messages (lead_id, direction, message_type, template_name, status, error_message)
   VALUES (?, 'outbound', 'seller_alert', ?, 'failed', ?)`
).bind(leadId, templateName, String(error?.message || "Seller alert failed").slice(0, 500)).run();
