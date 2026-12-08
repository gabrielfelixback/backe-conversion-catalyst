import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  SHEETS_FIELDS,
  SHEETS_MAX_ATTEMPTS,
  buildSheetsLead,
  formatSaoPauloDateTime,
  isSheetsConfigured,
  retryPendingSheets,
  sheetsHealth,
  syncLeadToSheets,
} from '../worker/src/sheets.js';

/* D1 em memória: SQLite do Node com as migrations reais do Worker, na ordem. */
type Row = Record<string, unknown>;
function makeD1(migrations = readdirSync('worker/migrations').sort()) {
  const db = new DatabaseSync(':memory:');
  for (const file of migrations) db.exec(readFileSync(`worker/migrations/${file}`, 'utf8'));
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

const PAYLOAD = {
  company: 'Backe & Co.',
  pageUrl: 'https://backe.com.br/',
  utm: { source: 'ig', medium: 'paid', campaign: 'bf', term: null, content: null },
  lead: {
    name: 'Maria Souza',
    email: 'maria@empresa.com',
    phone: '5561992240234',
    message: 'Nicho da empresa: E-commerce\nFaturamento mensal: R$ 50.000 - R$ 150.000/mês',
    serviceInterest: 'Tráfego Pago',
    companyName: '@empresa',
  },
};

function insertLead(db: DatabaseSync, createdAt = '2026-12-08 18:30:05', payload: object = PAYLOAD) {
  const r = db
    .prepare("INSERT INTO leads (idempotency_key, status, payload_json, created_at) VALUES (?, 'received', ?, ?)")
    .run(`k-${Math.random()}`, JSON.stringify(payload), createdAt);
  return Number(r.lastInsertRowid);
}

const URL_OK = 'https://script.google.com/macros/s/TESTE/exec';
const env = (d1: unknown, extra: Row = {}) => ({
  LEADS_DB: d1,
  SHEETS_WEBHOOK_URL: URL_OK,
  SHEETS_WEBHOOK_TOKEN: 'token-de-teste',
  ...extra,
});
const okFetch = () => vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
const sheetsCols = (db: DatabaseSync, id: number) =>
  db.prepare('SELECT sheets_status, sheets_attempts, sheets_error, sheets_next_attempt_at FROM leads WHERE id = ?').get(id) as Row;

describe('planilha: linha montada a partir do lead salvo', () => {
  it('colunas na ordem pedida, horário de Brasília, segmento e faturamento separados', () => {
    const row = { id: 7, status: 'received', created_at: '2026-12-08 18:30:05', payload_json: JSON.stringify(PAYLOAD) };
    const lead = buildSheetsLead(row);
    expect(Object.keys(lead)).toEqual(SHEETS_FIELDS);
    expect(lead).toEqual({
      dataHora: '08/12/2026 15:30:05',
      nome: 'Maria Souza',
      whatsapp: '5561992240234',
      email: 'maria@empresa.com',
      empresa: '@empresa',
      segmento: 'E-commerce',
      faturamento: 'R$ 50.000 - R$ 150.000/mês',
      interesse: 'Tráfego Pago',
      origem: 'utm_source=ig | utm_medium=paid | utm_campaign=bf',
      pagina: 'https://backe.com.br/',
      status: 'Novo',
      id: '7',
    });
  });

  it('sem UTM e sem campos opcionais', () => {
    const payload = { pageUrl: 'https://backe.com.br/', utm: {}, lead: { name: 'Jo', phone: '5561992240234' } };
    const lead = buildSheetsLead({ id: 1, status: 'meta_sent', created_at: '2026-01-01 02:00:00', payload_json: JSON.stringify(payload) });
    expect(lead.origem).toBe('Direto (sem UTM)');
    expect(lead.dataHora).toBe('31/12/2025 23:00:00');
    expect(lead.email).toBe('');
    expect(lead.segmento).toBe('');
    expect(lead.status).toBe('WhatsApp automático enviado');
  });

  it('data inválida não quebra', () => {
    expect(formatSaoPauloDateTime('lixo')).toBe('');
  });

  it('colunas do Worker e do Apps Script são as mesmas, na mesma ordem', () => {
    const gs = readFileSync('docs/google-sheets/apps-script.gs', 'utf8');
    const m = /const FIELDS = (\[[^\]]+\]);/.exec(gs);
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1].replace(/'/g, '"'))).toEqual(SHEETS_FIELDS);
  });
});

describe('planilha: configuração', () => {
  it('só liga com URL do Apps Script em HTTPS e token', () => {
    expect(isSheetsConfigured({ SHEETS_WEBHOOK_URL: URL_OK, SHEETS_WEBHOOK_TOKEN: 't' })).toBe(true);
    expect(isSheetsConfigured({ SHEETS_WEBHOOK_URL: URL_OK })).toBe(false);
    expect(isSheetsConfigured({ SHEETS_WEBHOOK_URL: 'http://script.google.com/x', SHEETS_WEBHOOK_TOKEN: 't' })).toBe(false);
    expect(isSheetsConfigured({ SHEETS_WEBHOOK_URL: 'https://evil.example/exec', SHEETS_WEBHOOK_TOKEN: 't' })).toBe(false);
  });

  it('sem secrets: não chama nada e o lead fica pendente para quando a planilha for ligada', async () => {
    const { db, d1 } = makeD1();
    const id = insertLead(db);
    const f = okFetch();
    const r = await syncLeadToSheets({ LEADS_DB: d1 }, id, f as unknown as typeof fetch);
    expect(r).toMatchObject({ ok: false, skipped: 'not_configured' });
    expect(f).not.toHaveBeenCalled();
    expect(sheetsCols(db, id).sheets_status).toBe('pending');
  });
});

describe('planilha: envio depois do lead salvo', () => {
  it('sucesso: POST JSON com token e linha, marca synced', async () => {
    const { db, d1 } = makeD1();
    const id = insertLead(db);
    const f = okFetch();
    const r = await syncLeadToSheets(env(d1), id, f as unknown as typeof fetch);
    expect(r).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(URL_OK);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.token).toBe('token-de-teste');
    expect(body.lead.id).toBe(String(id));
    expect(body.lead.nome).toBe('Maria Souza');
    expect(sheetsCols(db, id).sheets_status).toBe('synced');
  });

  it('já sincronizado não envia de novo', async () => {
    const { db, d1 } = makeD1();
    const id = insertLead(db);
    const f = okFetch();
    await syncLeadToSheets(env(d1), id, f as unknown as typeof fetch);
    await syncLeadToSheets(env(d1), id, f as unknown as typeof fetch);
    await retryPendingSheets(env(d1), f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('envio imediato e cron ao mesmo tempo: só um chega à planilha', async () => {
    const { db, d1 } = makeD1();
    const id = insertLead(db);
    const f = okFetch();
    await Promise.all([
      syncLeadToSheets(env(d1), id, f as unknown as typeof fetch),
      retryPendingSheets(env(d1), f as unknown as typeof fetch),
    ]);
    expect(f).toHaveBeenCalledTimes(1);
  });

  const failures: Array<[string, () => Promise<Response>]> = [
    ['token recusado (ok:false)', async () => new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 200 })],
    ['HTTP 500', async () => new Response('erro', { status: 500 })],
    ['página HTML com 200 (ex.: implantação sem acesso público)', async () => new Response('<html>login</html>', { status: 200 })],
    [
      'falha de rede',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
  ];
  for (const [name, impl] of failures) {
    it(`falha (${name}): não lança, marca failed, agenda nova tentativa e não grava PII no erro`, async () => {
      const { db, d1 } = makeD1();
      const id = insertLead(db);
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await syncLeadToSheets(env(d1), id, vi.fn(impl) as unknown as typeof fetch);
      expect(r.ok).toBe(false);
      const cols = sheetsCols(db, id);
      expect(cols.sheets_status).toBe('failed');
      expect(cols.sheets_attempts).toBe(1);
      expect(cols.sheets_next_attempt_at).toBeTruthy();
      expect(String(cols.sheets_error)).not.toMatch(/Maria|maria@|5561992240234/);
      for (const call of spy.mock.calls) expect(String(call[0])).not.toMatch(/Maria|maria@|5561992240234|token-de-teste/);
      spy.mockRestore();
    });
  }

  it('cron reenvia só o que já venceu a espera', async () => {
    const { db, d1 } = makeD1();
    const id = insertLead(db);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await syncLeadToSheets(env(d1), id, vi.fn(async () => new Response('x', { status: 500 })) as unknown as typeof fetch);
    spy.mockRestore();

    const f = okFetch();
    await retryPendingSheets(env(d1), f as unknown as typeof fetch);
    expect(f).not.toHaveBeenCalled(); // ainda dentro da espera

    db.prepare("UPDATE leads SET sheets_next_attempt_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
    await retryPendingSheets(env(d1), f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(1);
    expect(sheetsCols(db, id).sheets_status).toBe('synced');
  });

  it('cron leva os leads anteriores à planilha quando ela é ligada', async () => {
    const { db, d1 } = makeD1();
    const ids = [insertLead(db), insertLead(db), insertLead(db)];
    const f = okFetch();
    const r = await retryPendingSheets(env(d1), f as unknown as typeof fetch);
    expect(r.processed).toBe(3);
    expect(f).toHaveBeenCalledTimes(3);
    for (const id of ids) expect(sheetsCols(db, id).sheets_status).toBe('synced');
  });

  it(`para de tentar depois de ${SHEETS_MAX_ATTEMPTS} falhas e aparece no health`, async () => {
    const { db, d1 } = makeD1();
    const id = insertLead(db);
    db.prepare("UPDATE leads SET sheets_status = 'failed', sheets_attempts = ? WHERE id = ?").run(SHEETS_MAX_ATTEMPTS, id);
    const f = okFetch();
    await retryPendingSheets(env(d1), f as unknown as typeof fetch);
    expect(f).not.toHaveBeenCalled();
    expect(await sheetsHealth(env(d1))).toMatchObject({ sheetsConfigured: true, sheetsExhausted: 1, sheetsByStatus: { failed: 1 } });
  });

  it('banco sem a migration 0004: não lança (o lead continua salvo)', async () => {
    const { db, d1 } = makeD1(['0001_create_leads.sql', '0002_security_hardening.sql', '0003_lead_automation.sql']);
    const id = insertLead(db);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = okFetch();
    await expect(syncLeadToSheets(env(d1), id, f as unknown as typeof fetch)).resolves.toMatchObject({ ok: false });
    await expect(retryPendingSheets(env(d1), f as unknown as typeof fetch)).resolves.toEqual({ processed: 0 });
    await expect(sheetsHealth(env(d1))).resolves.toMatchObject({ sheetsByStatus: null });
    expect(f).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
