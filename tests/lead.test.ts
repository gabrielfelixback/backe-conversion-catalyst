import { describe, it, expect, vi } from 'vitest';
import {
  buildPayload,
  normalizePhone,
  maskPhone,
  readUtm,
  submitLead,
  deliverLead,
  validateStep1,
  validateStep2,
  whatsappLeadText,
  EMPTY_FORM,
  GENERIC_ERROR,
  type LeadForm,
  type PageContext,
} from '../src/lib/lead';
// JS literal copiado do bundle de produção
import { makeLegacy } from './legacy-bundle-snippet.js';

const NOW = new Date('2026-11-12T15:00:00.000Z');
const UA = 'Mozilla/5.0 (Teste)';

function fakeEnv(search: string) {
  const store = new Map<string, string>();
  const sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  const window = {
    location: { search, origin: 'https://backe.com.br', pathname: '/' },
    sessionStorage,
  };
  return { window, document: { title: 'BACKE.co — Teste' }, navigator: { userAgent: UA }, sessionStorage };
}

const filled: LeadForm = {
  nome: '  Maria Souza ',
  email: ' Maria@Empresa.COM ',
  whatsapp: '(61) 99224-0234',
  empresa: '@empresa',
  nicho: 'E-commerce',
  faturamento: 'R$ 50.000 - R$ 150.000/mês',
  interesse: 'Tráfego Pago',
  website: '',
};

describe('contrato do payload — idêntico ao site em produção', () => {
  const cases: Array<[string, LeadForm, string]> = [
    ['completo + UTMs', filled, '?utm_source=ig&utm_medium=paid&utm_campaign=bf&utm_term=x&utm_content=y'],
    ['sem UTMs, interesse padrão', { ...filled, interesse: 'Diagnóstico gratuito' }, ''],
    ['telefone já com 55', { ...filled, whatsapp: '+55 61 99224-0234' }, '?utm_source=google'],
    ['telefone fixo 10 dígitos', { ...filled, whatsapp: '6132224444' }, ''],
    ['empresa e interesse vazios', { ...filled, empresa: ' ', interesse: '' }, ''],
  ];

  for (const [name, form, search] of cases) {
    it(name, () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const env = fakeEnv(search);
      // o código legado usa globais `window`, `document`, `navigator`
      vi.stubGlobal('window', env.window);
      vi.stubGlobal('document', env.document);
      vi.stubGlobal('navigator', env.navigator);
      const legacy = makeLegacy(env.window, env.document, env.navigator);
      const expected = legacy.payload(legacy.normalize(form), 'tok-123');

      const ctx: PageContext = {
        origin: 'https://backe.com.br',
        pathname: '/',
        title: 'BACKE.co — Teste',
        userAgent: UA,
        utm: readUtm(search, env.sessionStorage),
        now: NOW,
      };
      const actual = buildPayload(form, 'tok-123', ctx);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });
  }

  it('normalização de telefone igual à legada', () => {
    const legacy = makeLegacy({}, {}, {});
    for (const p of ['61992240234', '(61) 9922-4023', '5561992240234', '+1 415 555 0100', '123']) {
      expect(normalizePhone(p)).toBe(legacy.phone(p));
    }
  });
});

describe('UTMs', () => {
  it('persiste na sessão e reaproveita em páginas sem UTM', () => {
    const env = fakeEnv('');
    readUtm('?utm_source=meta&utm_campaign=x', env.sessionStorage);
    expect(readUtm('', env.sessionStorage)).toEqual({
      source: 'meta',
      medium: null,
      campaign: 'x',
      term: null,
      content: null,
    });
  });
  it('não quebra sem storage', () => {
    expect(readUtm('').source).toBeNull();
  });
});

describe('validação', () => {
  it('etapa 1 exige nome e WhatsApp válido', () => {
    expect(validateStep1(EMPTY_FORM)).toEqual({ nome: 'Informe seu nome.', whatsapp: 'Informe seu WhatsApp.' });
    expect(validateStep1({ ...EMPTY_FORM, nome: 'Jo', whatsapp: '9999' }).whatsapp).toMatch(/válido/);
    expect(validateStep1({ ...EMPTY_FORM, nome: 'Jo', whatsapp: '(61) 99224-0234' })).toEqual({});
  });
  it('etapa 2 exige e-mail válido, empresa, nicho e faturamento', () => {
    const e = validateStep2({ ...EMPTY_FORM, email: 'x@' });
    expect(Object.keys(e).sort()).toEqual(['email', 'empresa', 'faturamento', 'nicho']);
    expect(validateStep2(filled)).toEqual({});
  });
  it('máscara de telefone', () => {
    expect(maskPhone('61992240234')).toBe('(61) 99224-0234');
    expect(maskPhone('6132224444')).toBe('(61) 3222-4444');
    expect(maskPhone('61')).toBe('(61');
    expect(maskPhone('abc')).toBe('');
  });
});

describe('modo WhatsApp direto (sem Worker)', () => {
  it('mensagem leva os dados preenchidos, sem campos vazios', () => {
    expect(whatsappLeadText(filled)).toBe(
      [
        'Olá! Quero meu diagnóstico pelo site da Backe & Co.',
        '',
        'Nome: Maria Souza',
        'WhatsApp: (61) 99224-0234',
        'E-mail: Maria@Empresa.COM',
        'Empresa: @empresa',
        'Segmento: E-commerce',
        'Faturamento: R$ 50.000 - R$ 150.000/mês',
        'Interesse: Tráfego Pago',
      ].join('\n'),
    );
    expect(whatsappLeadText({ ...EMPTY_FORM, nome: 'Jo', whatsapp: '61992240234' })).not.toMatch(/E-mail|Empresa/);
  });
});

describe('envio', () => {
  const ctx: PageContext = {
    origin: 'https://backe.com.br',
    pathname: '/',
    title: 't',
    userAgent: UA,
    utm: { source: null, medium: null, campaign: null, term: null, content: null },
    now: NOW,
  };
  const okFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

  it('sucesso envia POST JSON para o worker', async () => {
    const r = await submitLead(filled, 'tok', ctx, { fetchImpl: okFetch as unknown as typeof fetch });
    expect(r).toEqual({ ok: true });
    const [url, init] = okFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://leads.test.invalid/api/leads'); // VITE_API_URL (vitest.config.ts) + /api/leads
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string).lead.phone).toBe('5561992240234');
  });

  it('honeypot preenchido não faz requisição', async () => {
    const f = vi.fn();
    const r = await submitLead({ ...filled, website: 'spam' }, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch });
    expect(r).toEqual({ ok: false, message: GENERIC_ERROR, retryable: false });
    expect(f).not.toHaveBeenCalled();
  });

  it('sem token do Turnstile não envia', async () => {
    const f = vi.fn();
    const r = await submitLead(filled, '', ctx, { fetchImpl: f as unknown as typeof fetch });
    expect(r.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('formulário inválido não envia', async () => {
    const f = vi.fn();
    const r = await submitLead({ ...filled, email: 'x' }, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch });
    expect(r).toMatchObject({ ok: false, message: 'Informe um e-mail válido.' });
    expect(f).not.toHaveBeenCalled();
  });

  it('erro do worker repassa a mensagem do servidor', async () => {
    const f = async () => new Response(JSON.stringify({ ok: false, message: 'Validação falhou' }), { status: 400 });
    const r = await submitLead(filled, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch });
    expect(r).toEqual({ ok: false, message: 'Validação falhou', retryable: true });
  });

  it('ok:false com HTTP 200 também é erro', async () => {
    const f = async () => new Response(JSON.stringify({ ok: false }), { status: 200 });
    const r = await submitLead(filled, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch });
    expect(r).toEqual({ ok: false, message: GENERIC_ERROR, retryable: true });
  });

  it('resposta não-JSON / 500', async () => {
    const f = async () => new Response('oops', { status: 500 });
    const r = await submitLead(filled, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch });
    expect(r).toEqual({ ok: false, message: GENERIC_ERROR, retryable: true });
  });

  it('sem VITE_API_URL configurada não envia nada e avisa', async () => {
    const f = vi.fn();
    const r = await submitLead(filled, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch, endpoint: '' });
    expect(f).not.toHaveBeenCalled();
    expect(r).toEqual({ ok: false, message: GENERIC_ERROR, retryable: false });
  });

  it('falha de rede', async () => {
    const f = async () => {
      throw new TypeError('Failed to fetch');
    };
    const r = await submitLead(filled, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch });
    expect(r).toEqual({ ok: false, message: GENERIC_ERROR, retryable: true });
  });

  it('timeout aborta e avisa', async () => {
    const f = (_u: string, init: RequestInit) =>
      new Promise<Response>((_, rej) =>
        init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))),
      );
    const r = await submitLead(filled, 'tok', ctx, { fetchImpl: f as unknown as typeof fetch, timeoutMs: 20 });
    expect(r).toMatchObject({ ok: false, retryable: true });
    expect((r as { message: string }).message).toMatch(/demorou/);
  });
});

describe('opção A: Worker + WhatsApp como rede de segurança', () => {
  const ctx: PageContext = {
    origin: 'https://backe.com.br',
    pathname: '/',
    title: 't',
    userAgent: UA,
    utm: { source: null, medium: null, campaign: null, term: null, content: null },
    now: NOW,
  };
  // VITE_PUBLIC_WHATSAPP_PHONE (vitest.config.ts) + a mesma mensagem do modo WhatsApp
  const expectedUrl = `https://wa.me/5561900000000?text=${encodeURIComponent(whatsappLeadText(filled))}`;
  const asFetch = (f: unknown) => f as typeof fetch;

  it('Worker salvou: também abre o WhatsApp com a mensagem pré-preenchida', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 202 }));
    const r = await deliverLead(filled, 'tok', ctx, { fetchImpl: asFetch(f) });
    expect(f).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ kind: 'saved', whatsappUrl: expectedUrl });
  });

  it('mensagem do WhatsApp é a mesma do modo WhatsApp direto', async () => {
    const f = async () => new Response(JSON.stringify({ ok: true }), { status: 202 });
    const r = await deliverLead(filled, 'tok', ctx, { fetchImpl: asFetch(f) });
    const text = new URL((r as { whatsappUrl: string }).whatsappUrl).searchParams.get('text');
    expect(text).toBe(whatsappLeadText(filled));
  });

  const failures: Array<[string, () => Promise<Response>]> = [
    ['erro 500', async () => new Response('oops', { status: 500 })],
    ['ok:false', async () => new Response(JSON.stringify({ ok: false, message: 'x' }), { status: 400 })],
    ['rate limit 429', async () => new Response(JSON.stringify({ ok: false }), { status: 429 })],
    [
      'falha de rede',
      async () => {
        throw new TypeError('Failed to fetch');
      },
    ],
  ];
  for (const [name, impl] of failures) {
    it(`Worker falhou (${name}): cai no WhatsApp direto`, async () => {
      const r = await deliverLead(filled, 'tok', ctx, { fetchImpl: asFetch(impl) });
      expect(r).toMatchObject({ kind: 'fallback', whatsappUrl: expectedUrl });
    });
  }

  it('timeout do Worker: cai no WhatsApp direto', async () => {
    const f = (_u: string, init: RequestInit) =>
      new Promise<Response>((_, rej) =>
        init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))),
      );
    const r = await deliverLead(filled, 'tok', ctx, { fetchImpl: asFetch(f), timeoutMs: 20 });
    expect(r).toMatchObject({ kind: 'fallback', whatsappUrl: expectedUrl });
  });

  it('sem token do Turnstile: não chama o Worker e vai pelo WhatsApp', async () => {
    const f = vi.fn();
    const r = await deliverLead(filled, '', ctx, { fetchImpl: asFetch(f) });
    expect(f).not.toHaveBeenCalled();
    expect(r).toMatchObject({ kind: 'fallback', whatsappUrl: expectedUrl });
  });

  it('sem VITE_API_URL: vai pelo WhatsApp', async () => {
    const f = vi.fn();
    const r = await deliverLead(filled, 'tok', ctx, { fetchImpl: asFetch(f), endpoint: '' });
    expect(f).not.toHaveBeenCalled();
    expect(r).toMatchObject({ kind: 'fallback', whatsappUrl: expectedUrl });
  });

  it('honeypot preenchido: não envia nem abre o WhatsApp', async () => {
    const f = vi.fn();
    const r = await deliverLead({ ...filled, website: 'spam' }, 'tok', ctx, { fetchImpl: asFetch(f) });
    expect(f).not.toHaveBeenCalled();
    expect(r).toEqual({ kind: 'error', message: GENERIC_ERROR, retryable: false });
  });

  it('formulário inválido: não envia nem abre o WhatsApp', async () => {
    const f = vi.fn();
    const r = await deliverLead({ ...filled, email: 'x' }, 'tok', ctx, { fetchImpl: asFetch(f) });
    expect(f).not.toHaveBeenCalled();
    expect(r).toMatchObject({ kind: 'error', message: 'Informe um e-mail válido.' });
  });
});
