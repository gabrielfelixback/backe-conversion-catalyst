-- Estado da cópia de cada lead na Planilha Google (Apps Script).
-- 'pending': ainda não enviado (inclusive leads anteriores a esta migration, que entram na planilha
--            quando SHEETS_WEBHOOK_URL e SHEETS_WEBHOOK_TOKEN forem configurados).
-- 'synced':  gravado na planilha.
-- 'failed':  falhou; o cron reenvia com espera crescente até 20 tentativas.
ALTER TABLE leads ADD COLUMN sheets_status TEXT NOT NULL DEFAULT 'pending' CHECK (sheets_status IN ('pending', 'synced', 'failed'));
ALTER TABLE leads ADD COLUMN sheets_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leads ADD COLUMN sheets_next_attempt_at TEXT;
ALTER TABLE leads ADD COLUMN sheets_synced_at TEXT;
ALTER TABLE leads ADD COLUMN sheets_error TEXT;

CREATE INDEX idx_leads_sheets_retry ON leads (sheets_status, sheets_next_attempt_at);
