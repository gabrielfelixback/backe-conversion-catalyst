import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  buildSellerAlertRequest,
  formatAlertPhone,
  isLeadMessagingEnabled,
  isSellerAlertEnabled,
  loadAssignedSeller,
  recordSellerAlert,
  recordSellerAlertFailure,
} from '../worker/src/seller-alert.js';

/* D1 em memória: SQLite do Node com as migrations reais do Worker, na ordem. */
type Row = Record<string, unknown>;
function makeD1() {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync('worker/migrations').sort()) db.exec(readFileSync(`worker/migrations/${file}`, 'utf8'));
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind: (...p: unknown[]) => ((params = p), stmt),
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } }),
      first: async () => (db.prepare(sql).get(...(params as never[])) as Row | undefined) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...(params as never[])) as Row[] }),
    };
    return stmt;
  };
  return { db, d1: { prepare } };
}

const ENV = { META_WHATSAPP_SELLER_TEMPLATE_NAME: 'backe_site_lead_alerta_equipe', META_WHATSAPP_TEMPLATE_LANGUAGE: 'pt_BR' };
const PAYLOAD = { lead: { name: 'Maria\nSouza', phone: '5561992240234', companyName: 'Loja    Azul', serviceInterest: 'Gestão de tráfego' } };

describe('aviso de lead novo para a equipe', () => {
  it('monta o template com nome, WhatsApp, empresa e interesse, sem quebras de linha', () => {
    const body = buildSellerAlertRequest(PAYLOAD, '55 (61) 98264-0887', ENV);
    expect(body.to).toBe('5561982640887');
    expect(body.template.name).toBe('backe_site_lead_alerta_equipe');
    expect(body.template.components[0].parameters.map((p) => p.text)).toEqual([
      'Maria Souza', '+5561992240234', 'Loja Azul', 'Gestão de tráfego',
    ]);
  });

  it('usa textos padrão quando faltam dados opcionais', () => {
    const body = buildSellerAlertRequest({ lead: { name: 'Ana', phone: '' } }, '5561982640887', ENV);
    expect(body.template.components[0].parameters.map((p) => p.text)).toEqual(['Ana', 'não informado', 'não informada', 'não informado']);
    expect(formatAlertPhone(null)).toBe('não informado');
  });

  it('recusa montar o aviso sem template ou sem telefone do vendedor', () => {
    expect(() => buildSellerAlertRequest(PAYLOAD, '5561982640887', {})).toThrow();
    expect(() => buildSellerAlertRequest(PAYLOAD, '', ENV)).toThrow();
  });

  it('liga e desliga o envio ao lead pela variável META_WHATSAPP_SEND_TO_LEADS', () => {
    expect(isLeadMessagingEnabled({ META_WHATSAPP_TEMPLATE_NAME: 'x' })).toBe(true);
    expect(isLeadMessagingEnabled({ META_WHATSAPP_TEMPLATE_NAME: 'x', META_WHATSAPP_SEND_TO_LEADS: 'false' })).toBe(false);
    expect(isLeadMessagingEnabled({ META_WHATSAPP_SEND_TO_LEADS: 'true' })).toBe(false);
    expect(isSellerAlertEnabled(ENV)).toBe(true);
    expect(isSellerAlertEnabled({})).toBe(false);
  });

  it('acha o vendedor ativo do lead recente e registra o aviso no D1', async () => {
    const { db, d1 } = makeD1();
    db.exec("INSERT INTO sellers (name, phone) VALUES ('Equipe', '5561982640887')");
    db.exec("INSERT INTO leads (idempotency_key, status, payload_json, seller_id) VALUES ('a', 'received', '{}', 1)");
    db.exec("INSERT INTO leads (idempotency_key, status, payload_json, seller_id, created_at) VALUES ('b', 'received', '{}', 1, datetime('now', '-3 days'))");
    expect(await loadAssignedSeller(d1, 1)).toMatchObject({ id: 1, phone: '5561982640887' });
    expect(await loadAssignedSeller(d1, 2)).toBeNull();

    await recordSellerAlert(d1, 1, ENV.META_WHATSAPP_SELLER_TEMPLATE_NAME, 'wamid.1');
    await recordSellerAlertFailure(d1, 1, ENV.META_WHATSAPP_SELLER_TEMPLATE_NAME, new Error('boom'));
    const rows = db.prepare("SELECT message_type, status, meta_message_id FROM lead_messages ORDER BY id").all();
    expect(rows).toEqual([
      { message_type: 'seller_alert', status: 'sent', meta_message_id: 'wamid.1' },
      { message_type: 'seller_alert', status: 'failed', meta_message_id: null },
    ]);
  });

  it('não acha vendedor inativo nem sem telefone', async () => {
    const { db, d1 } = makeD1();
    db.exec("INSERT INTO sellers (name, phone, active) VALUES ('Inativo', '5561900000000', 0)");
    db.exec("INSERT INTO sellers (name, phone) VALUES ('Sem fone', NULL)");
    db.exec("INSERT INTO leads (idempotency_key, status, payload_json, seller_id) VALUES ('a', 'received', '{}', 1)");
    db.exec("INSERT INTO leads (idempotency_key, status, payload_json, seller_id) VALUES ('b', 'received', '{}', 2)");
    expect(await loadAssignedSeller(d1, 1)).toBeNull();
    expect(await loadAssignedSeller(d1, 2)).toBeNull();
  });
});
