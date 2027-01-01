'use strict';
/* MeusAgentes IA — backend (Railway)
   Fluxo: cadastro (apelido+senha) -> conta PENDENTE -> Mercado Pago -> webhook aprovado
          -> conta ATIVA + código de afiliado + R$ 50 de bônus + comissão (R$ 5) para quem indicou.
   Os valores aparecem na hora, mas só podem ser sacadas 7 dias depois da compra (garantia). */

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const CFG = {
  jwt: process.env.JWT_SECRET || '',
  site: (process.env.SITE_URL || '').replace(/\/$/, ''),
  mpToken: process.env.MP_ACCESS_TOKEN || '',
  mpSecret: process.env.MP_WEBHOOK_SECRET || '',
  mpModo: (process.env.MP_MODE || 'orders').toLowerCase(),
  mpApi: process.env.MP_API_BASE || 'https://api.mercadopago.com',
  preco: parseFloat(process.env.PRECO || '19.90'),               // plano completo (chegou por link de afiliado)
  precoBasico: parseFloat(process.env.PRECO_BASICO || '7.00'),    // plano básico (chegou direto)
  adminUser: (process.env.ADMIN_USER || '').toLowerCase(),
  adminPass: process.env.ADMIN_PASS || '',
  bonus: 50,
  precoUpgrade: parseFloat(process.env.PRECO_UPGRADE || '12.90'), // quem tem o plano básico paga a diferença para o combo completo
  comissaoUpgrade: 7,    // completa os R$ 10 do combo para quem indicou (já recebeu R$ 3 na venda do plano básico)
  comissao: 5,           // venda do combo completo: R$ 5 por indicação confirmada
  precoPromo: parseFloat(process.env.PRECO_PROMO || '9.90'),      // home: preço de lançamento (30 min)
  comissaoBasico: 3,     // venda do plano Agentes + Painel (R$ 7)
  precoCheio: parseFloat(process.env.PRECO_CHEIO || '97.00'),     // home: preço depois que o contador de 10 min zera
  precoSuperCheio: parseFloat(process.env.SUPER_PRECO_CHEIO || '47.00'), // superagente: idem
  precoSuper: parseFloat(process.env.SUPER_PRECO || '7.00'),     // página /superagente.html (venda avulsa do Super Agente)
  linkSuper: process.env.SUPER_LINK || 'https://udhkefu3wpbckbbkrvqd5z.streamlit.app/',
  minSaque: 200,
  garantiaDias: 7,
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''), // URL deste servidor (para o webhook)
};

function criarApp(pool) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: CFG.site ? [CFG.site, CFG.site.replace('://www.', '://')] : true }));
  app.use('/comentarios', express.json({ limit: '400kb' }));
  app.use(express.json({ limit: '20kb' }));
  const q = (sql, p) => pool.query(sql, p);
  // Porteiro do menu ao vivo: só membros ATIVOS (login válido). Confere o status a cada 60s.
  const _ok = new Map();
  async function porteiro(req, res, next) {
    try {
      const t = (req.headers.authorization || '').replace('Bearer ', '');
      const uid = jwt.verify(t, CFG.jwt).uid;
      if (!uid) throw 0;
      const c = _ok.get(uid);
      if (c && Date.now() - c.t < 60000) { if (c.ok) return next(); throw 0; }
      const r = (await q('SELECT status FROM users WHERE id=$1', [uid])).rows[0];
      const ok = !!r && r.status === 'ativo';
      if (_ok.size > 5000) _ok.clear();
      _ok.set(uid, { t: Date.now(), ok });
      if (!ok) throw 0;
      next();
    } catch (_) { res.status(401).json({ erro: 'Área exclusiva para membros. Entre com seu login.' }); }
  }
  require('./feeds')(app, rateLimit, porteiro);   // dados em tempo real do menu (só membros)
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    console.error(e);
    res.status(500).json({ erro: 'Erro interno. Tente novamente.' });
  });
  const addDias = (d, n) => new Date(new Date(d).getTime() + n * 864e5);
  const ipDe = (req) => (req.ip || '').replace('::ffff:', '');

  async function tx(fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      try { await c.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally { c.release(); }
  }
  async function log(quem, acao) { await q('INSERT INTO logs(quem,acao) VALUES($1,$2)', [quem, acao]); }

  /* ---------- auth ---------- */
  const tokenMembro = (u) => jwt.sign({ uid: u.id }, CFG.jwt, { expiresIn: '30d' });
  const tokenAdmin = () => jwt.sign({ admin: true }, CFG.jwt, { expiresIn: '8h' });
  function authMembro(req, res, next) {
    try {
      const t = (req.headers.authorization || '').replace('Bearer ', '');
      req.uid = jwt.verify(t, CFG.jwt).uid;
      if (!req.uid) throw 0;
      next();
    } catch (_) { res.status(401).json({ erro: 'Sessão expirada. Entre novamente.' }); }
  }
  function authAdmin(req, res, next) {
    try {
      const t = (req.headers.authorization || '').replace('Bearer ', '');
      if (!jwt.verify(t, CFG.jwt).admin) throw 0;
      next();
    } catch (_) { res.status(401).json({ erro: 'Não autorizado.' }); }
  }
  const seguro = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  const limiteLogin = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas tentativas. Aguarde alguns minutos.' } });
  const limiteCadastro = rateLimit({ windowMs: 60 * 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas tentativas. Tente mais tarde.' } });

  /* ---------- carteira ---------- */
  async function saldo(userId) {
    const r = await q('SELECT delta, liberado_em FROM ledger WHERE user_id=$1', [userId]);
    const agora = Date.now();
    let total = 0, liberado = 0;
    r.rows.forEach((l) => { total += l.delta; if (new Date(l.liberado_em).getTime() <= agora) liberado += l.delta; });
    return { total, liberado };
  }

  /* ---------- movimentação dos membros (apelido + saldo) ---------- */
  let _mov = { t: 0, itens: [] };
  // versão pública (home): mesmos dados já mascarados, com limite de acessos e cache
  const limiteMov = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { itens: [] } });
  app.get('/movimentacao-publica', limiteMov, wrap(async (req, res) => {
    if (Date.now() - _mov.t > 60000) {
      const r = await q(
        "SELECT u.apelido, SUM(l.delta)::int AS coins, MAX(l.criado_em) AS ultima, " +
        "BOOL_OR(l.delta > 0 AND l.criado_em > now() - interval '3 days') AS sobe, " +
        "(SELECT COALESCE(SUM(s.coins),0)::int FROM saques s WHERE s.user_id=u.id AND s.status='pago') AS sacou, " +
        "(SELECT COUNT(*)::int FROM saques s WHERE s.user_id=u.id AND s.status='pago') AS nsaq, " +
        "(SELECT COALESCE(SUM(g.delta),0) FROM ledger g WHERE g.user_id=u.id AND g.tipo IN ('indicacao','estorno')) > 0 AS vendeu " +
        "FROM users u JOIN ledger l ON l.user_id=u.id " +
        "WHERE u.status='ativo' AND u.codigo IS NOT NULL " +
        "GROUP BY u.id, u.apelido HAVING SUM(l.delta) > 0 " +
        "ORDER BY MAX(l.criado_em) DESC LIMIT 20");
      _mov = { t: Date.now(), itens: r.rows.map((x) => ({
        c: String(x.apelido).slice(0, 30),
        coins: x.coins,
        up: !!x.sobe,
        sacou: x.sacou || 0,
        n: x.nsaq || 0,
        v: !!x.vendeu
      })) };
    }
    res.json({ itens: _mov.itens.slice(0, 12) });
  }));

  /* ---------- Mercado Pago ---------- */
  async function mp(path, opts) {
    const r = await fetch(CFG.mpApi + path, Object.assign({ headers: { Authorization: 'Bearer ' + CFG.mpToken, 'Content-Type': 'application/json' } }, opts));
    if (!r.ok) throw new Error('Mercado Pago ' + r.status + ' ' + (await r.text()).slice(0, 200));
    return r.json();
  }
  const precoDoPlano = (plano) => (plano === 'basico' ? CFG.precoBasico : CFG.preco);
  const precoMinimo = (plano) => Math.min(precoDoPlano(plano), CFG.precoPromo); // aceita o preço promocional também
  const tituloDoPlano = (plano) => (plano === 'basico' ? 'MeusAgentes IA — Agentes + Jogos + Painel de Afiliados (vitalício)' : 'MeusAgentes IA — Combo completo (vitalício)');
  async function criarCheckout(user, up, valorFixo) {
    if (CFG.mpModo === 'preferences') return criarCheckoutPreferences(user, up, valorFixo);
    // API de Orders (Checkout Pro). O aviso de pagamento é configurado no painel do Mercado Pago (Webhooks → evento "Order").
    const preco = (up ? CFG.precoUpgrade : (valorFixo || precoDoPlano(user.plano))).toFixed(2);
    const body = {
      type: 'online',
      processing_mode: 'manual',
      total_amount: preco,
      external_reference: (up ? 'U' : '') + String(user.id),
      payer: { email: user.email || ('cliente' + user.id + '@meusagentesia.com.br') },
      items: [{ title: up ? 'MeusAgentes IA — Upgrade para o Combo completo' : tituloDoPlano(user.plano), unit_price: preco, quantity: 1 }],
      config: { online: {
        success_url: CFG.site + (up ? '/index-socio.html?upgrade=1' : '/ma_membro.html?pago=1'),
        pending_url: CFG.site + (up ? '/index-socio.html?upgrade=pendente' : '/ma_membro.html?pago=pendente'),
        failure_url: CFG.site + '/?pagamento=falhou',
        auto_return: 'approved',
      } },
    };
    const o = await mp('/v1/orders', { method: 'POST', headers: { Authorization: 'Bearer ' + CFG.mpToken, 'Content-Type': 'application/json', 'X-Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) });
    if (!o.checkout_url) throw new Error('Mercado Pago: resposta sem checkout_url');
    return o.checkout_url;
  }
  async function criarCheckoutPreferences(user, up, valorFixo) {
    const pref = await mp('/checkout/preferences', {
      method: 'POST',
      body: JSON.stringify({
        items: [{ title: up ? 'MeusAgentes IA — Upgrade para o Combo completo' : tituloDoPlano(user.plano), quantity: 1, currency_id: 'BRL', unit_price: up ? CFG.precoUpgrade : (valorFixo || precoDoPlano(user.plano)) }],
        external_reference: (up ? 'U' : '') + String(user.id),
        back_urls: { success: CFG.site + (up ? '/index-socio.html?upgrade=1' : '/ma_membro.html?pago=1'), pending: CFG.site + (up ? '/index-socio.html?upgrade=pendente' : '/ma_membro.html?pago=pendente'), failure: CFG.site + '/?pagamento=falhou' },
        auto_return: 'approved',
        notification_url: CFG.publicUrl ? CFG.publicUrl + '/webhook/mercadopago' : undefined,
        statement_descriptor: 'MEUSAGENTESIA',
      }),
    });
    return pref.init_point;
  }

  function gerarCodigo() {
    const al = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = 'MA';
    for (let i = 0; i < 6; i++) s += al[crypto.randomInt(al.length)];
    return s;
  }

  /* Ativa a conta depois do pagamento aprovado. Idempotente: o mesmo pagamento nunca é processado 2x. */
  async function ativar(userId, mpPaymentId, valor, email) {
    return tx(async (c) => {
      const dup = await c.query('SELECT id FROM payments WHERE mp_payment_id=$1', [String(mpPaymentId)]);
      if (dup.rows.length) return { duplicado: true };
      const u = (await c.query('SELECT * FROM users WHERE id=$1', [userId])).rows[0];
      if (!u) return { erro: 'usuario' };
      let codigo = u.codigo;
      if (!codigo) {
        for (let i = 0; i < 10; i++) {
          const cand = gerarCodigo();
          if (!(await c.query('SELECT 1 FROM users WHERE codigo=$1', [cand])).rows.length) { codigo = cand; break; }
        }
      }
      const agora = new Date();
      let refCodigo = null, refId = null;
      if (u.referrer_id) {
        const r = (await c.query('SELECT id, codigo, status FROM users WHERE id=$1', [u.referrer_id])).rows[0];
        if (r && r.status === 'ativo' && r.id !== u.id) { refId = r.id; refCodigo = r.codigo; }
      }
      const pay = (await c.query(
        'INSERT INTO payments(mp_payment_id,user_id,valor,status,ref_codigo) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [String(mpPaymentId), userId, valor, 'aprovado', refCodigo])).rows[0];
      if (u.status === 'pendente') {
        await c.query('UPDATE users SET status=$1, codigo=$2, ativado_em=$3, email=COALESCE($4,email) WHERE id=$5', ['ativo', codigo, agora, email || null, userId]);
        await c.query('INSERT INTO ledger(user_id,delta,tipo,payment_id,motivo,liberado_em) VALUES($1,$2,$3,$4,$5,$6)', [userId, CFG.bonus, 'bonus', pay.id, 'Bônus de boas-vindas', agora]);
      }
      if (refId) {
        await c.query('INSERT INTO ledger(user_id,delta,tipo,payment_id,motivo,liberado_em) VALUES($1,$2,$3,$4,$5,$6)',
          [refId, u.plano === 'basico' ? CFG.comissaoBasico : CFG.comissao, 'indicacao', pay.id, 'Indicação de ' + u.apelido, addDias(agora, CFG.garantiaDias)]);
      }
      return { ok: true, paymentId: pay.id };
    });
  }

  /* Upgrade do plano básico para o combo completo (paga só a diferença). Idempotente. */
  async function ativarUpgrade(userId, mpPaymentId, valor) {
    return tx(async (c) => {
      const dup = await c.query('SELECT id FROM payments WHERE mp_payment_id=$1', [String(mpPaymentId)]);
      if (dup.rows.length) return { duplicado: true };
      const u = (await c.query('SELECT * FROM users WHERE id=$1', [userId])).rows[0];
      if (!u || u.status !== 'ativo') return { erro: 'usuario' };
      const agora = new Date();
      let refId = null, refCodigo = null;
      if (u.referrer_id) {
        const r = (await c.query('SELECT id, codigo, status FROM users WHERE id=$1', [u.referrer_id])).rows[0];
        if (r && r.status === 'ativo' && r.id !== u.id) { refId = r.id; refCodigo = r.codigo; }
      }
      const pay = (await c.query('INSERT INTO payments(mp_payment_id,user_id,valor,status,ref_codigo) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [String(mpPaymentId), userId, valor, 'aprovado', refCodigo])).rows[0];
      await c.query("UPDATE users SET plano='completo' WHERE id=$1", [userId]);
      if (refId && u.plano === 'basico') {
        await c.query('INSERT INTO ledger(user_id,delta,tipo,payment_id,motivo,liberado_em) VALUES($1,$2,$3,$4,$5,$6)',
          [refId, CFG.comissaoUpgrade, 'indicacao', pay.id, 'Upgrade de ' + u.apelido, addDias(agora, CFG.garantiaDias)]);
      }
      return { ok: true };
    });
  }

  /* Estorno / chargeback: cancela a comissão do afiliado (mantendo a mesma data de liberação). */
  async function estornar(mpPaymentId) {
    return tx(async (c) => {
      const p = (await c.query('SELECT * FROM payments WHERE mp_payment_id=$1', [String(mpPaymentId)])).rows[0];
      if (!p || p.status === 'estornado') return { nada: true };
      await c.query('UPDATE payments SET status=$1, estornado_em=$2 WHERE id=$3', ['estornado', new Date(), p.id]);
      if (Math.abs(Number(p.valor) - CFG.precoUpgrade) < 0.01) await c.query("UPDATE users SET plano='basico' WHERE id=$1", [p.user_id]); // era um upgrade
      const cred = (await c.query('SELECT * FROM ledger WHERE payment_id=$1 AND tipo=$2', [p.id, 'indicacao'])).rows[0];
      if (cred) {
        await c.query('INSERT INTO ledger(user_id,delta,tipo,payment_id,motivo,liberado_em) VALUES($1,$2,$3,$4,$5,$6)',
          [cred.user_id, -cred.delta, 'estorno', p.id, 'Compra estornada', cred.liberado_em]);
      }
      return { ok: true };
    });
  }

  async function processarPagamento(mpPaymentId) {
    const pg = await mp('/v1/payments/' + encodeURIComponent(mpPaymentId));
    const refExt = String(pg.external_reference || ''), ehUp = refExt[0] === 'U';
    if (refExt[0] === 'S') return processarSuper(refExt.slice(1), String(pg.id), pg.status === 'approved', pg.status === 'refunded' || pg.status === 'charged_back', Number(pg.transaction_amount));
    const userId = parseInt(ehUp ? refExt.slice(1) : refExt, 10);
    if (!userId) return;
    if (pg.status === 'approved') {
      const plano = ((await q('SELECT plano FROM users WHERE id=$1', [userId])).rows[0] || {}).plano;
      if (Number(pg.transaction_amount) + 0.001 < (ehUp ? CFG.precoUpgrade : precoMinimo(plano))) { await log('sistema', 'Pagamento ' + mpPaymentId + ' com valor abaixo do preço — ignorado'); return; }
      const r = ehUp ? await ativarUpgrade(userId, pg.id, Number(pg.transaction_amount)) : await ativar(userId, pg.id, Number(pg.transaction_amount), pg.payer && pg.payer.email);
      if (r.ok) await log('sistema', 'Pagamento aprovado: conta #' + userId + ' ativada');
    } else if (pg.status === 'refunded' || pg.status === 'charged_back') {
      const r = await estornar(pg.id);
      if (r.ok) await log('sistema', 'Pagamento ' + pg.id + ' estornado');
    }
  }

  // Pedido (API de Orders): confirma direto na API do Mercado Pago, nunca pelo corpo do aviso.
  async function processarPedido(orderId) {
    const o = await mp('/v1/orders/' + encodeURIComponent(orderId));
    const refExt = String(o.external_reference || ''), ehUp = refExt[0] === 'U';
    const t = o.transactions || {};
    const pags = t.payments || [];
    const pag = pags.find((p) => p.status === 'processed') || pags[0];
    const chave = String((pag && pag.id) || o.id);
    const refund = (t.refunds || []).some((r) => r.status === 'processed') || (t.chargebacks || []).length > 0;
    if (refExt[0] === 'S') return processarSuper(refExt.slice(1), chave, o.status === 'processed' && !!pag && pag.status === 'processed', refund, Number((pag && (pag.paid_amount || pag.amount)) || o.total_paid_amount || 0));
    const userId = parseInt(ehUp ? refExt.slice(1) : refExt, 10);
    if (!userId) return;
    if (refund) {
      const r = await estornar(chave);
      if (r.ok) await log('sistema', 'Pedido ' + o.id + ' estornado');
      return;
    }
    if (o.status === 'processed' && pag && pag.status === 'processed') {
      const pago = Number(pag.paid_amount || pag.amount || o.total_paid_amount || 0);
      const plano = ((await q('SELECT plano FROM users WHERE id=$1', [userId])).rows[0] || {}).plano;
      if (pago + 0.001 < (ehUp ? CFG.precoUpgrade : precoMinimo(plano))) { await log('sistema', 'Pedido ' + o.id + ' com valor abaixo do preço — ignorado'); return; }
      const email = o.payer && o.payer.email && !/@meusagentesia\.com\.br$/i.test(o.payer.email) ? o.payer.email : null;
      const r = ehUp ? await ativarUpgrade(userId, chave, pago) : await ativar(userId, chave, pago, email);
      if (r.ok) await log('sistema', 'Pedido aprovado: conta #' + userId + ' ativada');
    }
  }


  /* =================== SUPER AGENTE (venda avulsa, sem conta) =================== */
  const emailOk = (s) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(s) && s.length <= 254;
  function enviarEmail(para, assunto, texto) {
    if (!process.env.RESEND_API_KEY) return Promise.resolve(false);
    return fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM || 'MeusAgentes IA <onboarding@resend.dev>', to: [para], subject: assunto, text: texto }),
    }).then((r) => r.ok).catch(() => false);
  }
  function textoAcessoSuper(nome) {
    return 'Olá, ' + nome + '!\n\nSeu pagamento foi aprovado. Seu acesso ao Super Agente IA:\n\n' + CFG.linkSuper + '\n\nGuarde este e-mail. Se precisar de ajuda, responda a esta mensagem ou escreva para ' + (process.env.SAC_EMAIL || 'sac@meusagentesia.com.br') + '.\n\nGarantia de 7 dias: se não gostar, peça o reembolso nesse prazo.\n\nMeusAgentes IA';
  }
  async function criarCheckoutSuper(ped, valorFixo) {
    const vSuper = valorFixo || CFG.precoSuper;
    const preco = vSuper.toFixed(2);
    const titulo = 'Super Agente IA — +20 agentes (pagamento único)';
    const ref = 'S' + ped.id;
    const ok = CFG.site + '/superagente.html?p=' + ped.token;
    if (CFG.mpModo === 'preferences') {
      const pref = await mp('/checkout/preferences', { method: 'POST', body: JSON.stringify({
        items: [{ title: titulo, quantity: 1, currency_id: 'BRL', unit_price: vSuper }],
        payer: { email: ped.email }, external_reference: ref,
        back_urls: { success: ok, pending: ok, failure: CFG.site + '/superagente.html?falhou=1' },
        auto_return: 'approved',
        notification_url: CFG.publicUrl ? CFG.publicUrl + '/webhook/mercadopago' : undefined,
        statement_descriptor: 'MEUSAGENTESIA',
      }) });
      return pref.init_point;
    }
    const body = {
      type: 'online', processing_mode: 'manual', total_amount: preco, external_reference: ref,
      payer: { email: ped.email },
      items: [{ title: titulo, unit_price: preco, quantity: 1 }],
      config: { online: { success_url: ok, pending_url: ok, failure_url: CFG.site + '/superagente.html?falhou=1', auto_return: 'approved' } },
    };
    const o = await mp('/v1/orders', { method: 'POST', headers: { Authorization: 'Bearer ' + CFG.mpToken, 'Content-Type': 'application/json', 'X-Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) });
    if (!o.checkout_url) throw new Error('Mercado Pago: resposta sem checkout_url');
    return o.checkout_url;
  }
  // Chamado pelo aviso do Mercado Pago (sempre confirmado direto na API do MP, nunca pelo corpo do aviso)
  async function processarSuper(idStr, chave, aprovado, estornado, valor) {
    const id = parseInt(idStr, 10);
    if (!id) return;
    if (estornado) {
      const r = await q("UPDATE super_pedidos SET status='estornado' WHERE id=$1 AND status='pago' RETURNING id", [id]);
      if (r.rows.length) await log('sistema', 'Super Agente: pedido #' + id + ' estornado');
      return;
    }
    if (!aprovado) return;
    if (valor + 0.001 < CFG.precoSuper) { await log('sistema', 'Super Agente: pedido #' + id + ' com valor abaixo do preço — ignorado'); return; }
    const r = await q("UPDATE super_pedidos SET status='pago', pago_em=now(), mp_ref=$2, valor=$3 WHERE id=$1 AND status<>'pago' RETURNING *", [id, String(chave), valor]);
    if (!r.rows.length) return; // já processado
    const p = r.rows[0];
    await log('sistema', 'Super Agente: pedido #' + id + ' pago (' + p.email + ')');
    const enviado = /@/.test(p.email || '') ? await enviarEmail(p.email, 'Seu acesso ao Super Agente IA', textoAcessoSuper(p.nome)) : false;
    if (enviado) await q('UPDATE super_pedidos SET email_enviado=true WHERE id=$1', [id]);
  }
  const limiteSuperCompra = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas tentativas. Tente mais tarde.' } });
  const limiteSuperStatus = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, message: { erro: 'Aguarde um instante.' } });
  const limiteSuperReenvio = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitos pedidos de reenvio. Tente mais tarde.' } });
  app.post('/super/comprar', limiteSuperCompra, wrap(async (req, res) => {
    const b = req.body || {};
    const nome = String(b.nome || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    const senha = String(b.senha || '');
    if (nome.length < 3) return res.status(400).json({ erro: 'Digite seu nome (mínimo 3 letras).' });
    if (senha.length < 6 || senha.length > 72) return res.status(400).json({ erro: 'Crie uma senha de 6 a 72 caracteres.' });
    if (!b.aceite) return res.status(400).json({ erro: 'Marque que você concorda com os Termos e a Privacidade.' });
    const ja = await q("SELECT 1 FROM super_pedidos WHERE usuario=$1 AND status='pago' LIMIT 1", [nome.toLowerCase()]);
    if (ja.rows.length) return res.status(409).json({ erro: 'Esse nome já está em uso. Escolha outro (por exemplo, acrescente seu sobrenome ou um número).' });
    const token = crypto.randomBytes(16).toString('hex');
    const hash = await bcrypt.hash(senha, 10);
    const ped = (await q('INSERT INTO super_pedidos(nome,email,token,senha_hash,usuario) VALUES($1,$2,$3,$4,$5) RETURNING *', [nome, '', token, hash, nome.toLowerCase()])).rows[0];
    ped.email = 'superagente' + ped.id + '@meusagentesia.com.br'; // só para o Mercado Pago; o cliente digita o e-mail dele lá
    let url;
    const vS = b.modo === 'promo' ? (promoValida(b.precoToken) ? CFG.precoSuper : CFG.precoSuperCheio) : CFG.precoSuper;
    try { url = await criarCheckoutSuper(ped, vS); } catch (e) { console.error('super checkout', e.message); return res.status(502).json({ erro: 'Não foi possível abrir o pagamento agora. Tente novamente em instantes.' }); }
    res.json({ url, valor: vS });
  }));
  app.get('/super/status', limiteSuperStatus, wrap(async (req, res) => {
    const t = String(req.query.p || '');
    if (!/^[a-f0-9]{32}$/.test(t)) return res.json({ status: 'invalido' });
    const p = (await q('SELECT status, nome FROM super_pedidos WHERE token=$1', [t])).rows[0];
    if (!p) return res.json({ status: 'invalido' });
    if (p.status === 'pago') return res.json({ status: 'pago', nome: p.nome, link: CFG.linkSuper });
    res.json({ status: p.status });
  }));
  const limiteSuperLogin = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas tentativas. Aguarde alguns minutos.' } });
  app.post('/super/login', limiteSuperLogin, wrap(async (req, res) => {
    const b = req.body || {};
    const usuario = String(b.nome || '').trim().replace(/\s+/g, ' ').slice(0, 40).toLowerCase();
    const senha = String(b.senha || '').slice(0, 72);
    const ruim = () => res.status(401).json({ erro: 'Nome ou senha incorretos, ou compra ainda não aprovada.' });
    if (usuario.length < 3 || !senha) return ruim();
    const ps = (await q("SELECT token, nome, senha_hash FROM super_pedidos WHERE usuario=$1 AND status='pago' AND senha_hash IS NOT NULL ORDER BY id DESC LIMIT 20", [usuario])).rows;
    for (const p of ps) {
      if (await bcrypt.compare(senha, p.senha_hash)) return res.json({ token: p.token, nome: p.nome, link: CFG.linkSuper });
    }
    if (!ps.length) await bcrypt.compare(senha, '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234'); // tempo parecido quando o nome não existe
    return ruim();
  }));
  app.post('/super/reenviar', limiteSuperReenvio, wrap(async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (emailOk(email)) {
      const p = (await q("SELECT nome FROM super_pedidos WHERE email=$1 AND status='pago' ORDER BY id DESC LIMIT 1", [email])).rows[0];
      if (p) await enviarEmail(email, 'Seu acesso ao Super Agente IA', textoAcessoSuper(p.nome));
    }
    res.json({ ok: true }); // resposta igual exista ou não, para não revelar quem comprou
  }));

  /* =================== ROTAS PÚBLICAS =================== */
  app.get('/', (_req, res) => res.json({ ok: true }));

  // Últimas ativações REAIS (só apelido público) — alimenta os avisos "fulano entrou" do site
  let _recentes = { t: 0, dados: [] };
  app.get('/recentes', wrap(async (_req, res) => {
    if (Date.now() - _recentes.t > 15000) {
      const r = await q(
        "SELECT apelido, (referrer_id IS NOT NULL) AS via_afiliado, ativado_em FROM users WHERE status='ativo' AND ativado_em IS NOT NULL AND ativado_em > now() - interval '48 hours' ORDER BY ativado_em DESC LIMIT 8");
      _recentes = { t: Date.now(), dados: r.rows.map(x => ({ nome: String(x.apelido).slice(0, 20), afiliado: !!x.via_afiliado, em: x.ativado_em })) };
    }
    res.set('Cache-Control', 'public, max-age=10');
    res.json(_recentes.dados);
  }));

  app.post('/visita', wrap(async (req, res) => {
    const c = String((req.body && req.body.ref) || '').toUpperCase().slice(0, 12);
    if (/^[A-Z0-9]{4,12}$/.test(c)) await q('INSERT INTO visitas(codigo) VALUES($1)', [c]);
    res.json({ ok: true });
  }));

  // Qual plano/preço vale para quem chegou com este código de afiliado (a página de compra usa para mostrar o valor certo)
  app.get('/plano', wrap(async (req, res) => {
    const ref = String(req.query.ref || '').toUpperCase().trim();
    let plano = 'completo';
    if (/^[A-Z0-9]{4,12}$/.test(ref)) {
      const r = await q("SELECT id FROM users WHERE codigo=$1 AND status='ativo'", [ref]);
      if (r.rows.length) plano = 'completo';
    }
    res.json({ plano, valor: precoDoPlano(plano) });
  }));

  const limiteApelido = rateLimit({ windowMs: 60 * 60 * 1000, max: 80, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas tentativas. Tente mais tarde.' } });
  // Confere, antes do pagamento, se o apelido está livre (conta paga/ativa, ou pendente recente = em uso).
  app.get('/apelido-livre', limiteApelido, wrap(async (req, res) => {
    const al = String(req.query.a || '').trim().toLowerCase();
    if (!/^[a-z0-9_.\-à-ÿ]{3,20}$/.test(al)) return res.status(400).json({ erro: 'Apelido inválido.' });
    const ex = (await q('SELECT status, criado_em FROM users WHERE apelido_lower=$1', [al])).rows[0];
    const livre = !ex || (ex.status === 'pendente' && (Date.now() - new Date(ex.criado_em).getTime()) > 2 * 3600 * 1000);
    res.json({ livre });
  }));

  /* Perfil do quiz guardado na conta (para aparecer em qualquer aparelho). Só aceita campos conhecidos e texto sem tags. */
  function limpaQuiz(z) {
    if (!z || typeof z !== 'object') return null;
    const TEMAS = ['renda', 'tempo', 'sobre', 'carr', 'tec', 'org', 'online', 'emo'];
    const t = (s, n) => String(s == null ? '' : s).replace(/[<>]/g, '').slice(0, n);
    const o = {};
    if (TEMAS.includes(z.c1)) o.c1 = z.c1;
    if (Array.isArray(z.ag)) o.ag = z.ag.slice(0, 6).map((k) => t(k, 24)).filter(Boolean);
    if (Number.isInteger(z.av) && z.av >= 0 && z.av <= 7) o.av = z.av;
    if (z.sx === 'f' || z.sx === 'm') o.sx = z.sx;
    if (z.pn) o.pn = t(z.pn, 80);
    if (z.ps) o.ps = t(z.ps, 400);
    if (Array.isArray(z.r)) o.r = z.r.slice(0, 12).map((k) => t(k, 12));
    if (typeof z.pd === 'string' && z.pd.length <= 8000 && /^(<span style="[^"<>]*">[^<>]*<\/span>)+$/.test(z.pd)) o.pd = z.pd;
    return Object.keys(o).length ? JSON.stringify(o) : null;
  }
  app.get('/versao', (req, res) => res.json({ versao: 'super-agente-7-promo990', quizNaConta: true, superAgente: true }));
  // Abre a janela do bônus: o prazo é contado e conferido aqui no servidor (não dá para burlar mexendo no relógio do celular).
  // Prazo real do preço promocional (home e superagente): 10 min contados e conferidos aqui no servidor.
  app.post('/oferta/preco', wrap(async (req, res) => {
    const MIN = 30;
    res.json({ token: jwt.sign({ k: 'preco' }, CFG.jwt, { expiresIn: MIN * 60 }), restaMs: MIN * 60 * 1000 });
  }));
  const promoValida = (t) => { try { return jwt.verify(String(t || ''), CFG.jwt).k === 'preco'; } catch (e) { return false; } };
  app.post('/oferta/inicio', wrap(async (req, res) => {
    const MIN = 10;
    const token = jwt.sign({ k: 'bonus' }, CFG.jwt, { expiresIn: MIN * 60 });
    res.json({ token, restaMs: MIN * 60 * 1000 });
  }));

  app.post('/cadastro', limiteCadastro, wrap(async (req, res) => {
    const b = req.body || {};
    const apelido = String(b.apelido || '').trim();
    const senha = String(b.senha || '');
    if (!/^[A-Za-z0-9_.\-À-ÿ]{3,20}$/.test(apelido)) return res.status(400).json({ erro: 'Apelido: 3 a 20 letras, números, ponto, traço ou _ (sem espaços).' });
    if (senha.length < 6 || senha.length > 72) return res.status(400).json({ erro: 'A senha precisa ter pelo menos 6 caracteres.' });
    const tel = String(b.tel_fim || '').replace(/\D/g, '');
    if (tel && !/^\d{4}$/.test(tel)) return res.status(400).json({ erro: 'Os 4 últimos números do celular são inválidos.' });
    const al = apelido.toLowerCase();
    const hash = await bcrypt.hash(senha, 10);
    let refId = null;
    const ref = String(b.ref || '').toUpperCase().trim();
    if (/^[A-Z0-9]{4,12}$/.test(ref)) {
      const r = await q("SELECT id FROM users WHERE codigo=$1 AND status='ativo'", [ref]);
      if (r.rows.length) refId = r.rows[0].id;
    }
    // O cliente escolhe o plano na página de compra: basico (R$ 7) ou completo (R$ 19,90). Sem escolha → completo.
    const plano = 'completo'; // preço único R$ 19,90 (o plano de R$ 7 foi encerrado)
    let user;
    const ex = (await q('SELECT * FROM users WHERE apelido_lower=$1', [al])).rows[0];
    if (ex) {
      // Conta pendente (não pagou ainda): se a senha confere, permite tentar pagar de novo.
      if (ex.status === 'pendente' && (await bcrypt.compare(senha, ex.senha_hash))) { user = (await q('UPDATE users SET tel_fim=$1, plano=$2, referrer_id=$3 WHERE id=$4 RETURNING *', [tel, plano, refId, ex.id])).rows[0]; }
      // Conta pendente abandonada (não pagou há mais de 2 horas): o apelido volta a ficar livre, com a nova senha.
      else if (ex.status === 'pendente' && (Date.now() - new Date(ex.criado_em).getTime()) > 2 * 3600 * 1000) { user = (await q('UPDATE users SET senha_hash=$1, tel_fim=$2, plano=$3, referrer_id=$4, criado_em=now() WHERE id=$5 RETURNING *', [hash, tel, plano, refId, ex.id])).rows[0]; }
      else return res.status(409).json({ erro: 'Este apelido já está em uso. Escolha outro.' });
    } else {
      user = (await q('INSERT INTO users(apelido,apelido_lower,senha_hash,referrer_id,ip,tel_fim,plano) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [apelido, al, hash, refId, ipDe(req), tel, plano])).rows[0];
    }
    try { const qz = limpaQuiz(b.quiz); if (qz) await q('UPDATE users SET quiz=$1 WHERE id=$2', [qz, user.id]); } catch (e) { console.error('quiz', e.message); }
    // Bônus de tempo limitado: só vale se o visitante clicou em ativar enquanto o prazo (10 min, emitido por este servidor) ainda estava valendo.
    try { if (b.ofertaToken && jwt.verify(String(b.ofertaToken), CFG.jwt).k === 'bonus') await q('UPDATE users SET bonus_musica=true WHERE id=$1', [user.id]); } catch (e) { /* prazo vencido ou token inválido: sem bônus */ }
    // Home: dentro dos 10 min vale o preço promocional; depois, o preço cheio. Outras páginas (quiz) continuam no preço normal.
    const valor = b.modo === 'home' ? (promoValida(b.precoToken) ? CFG.precoPromo : CFG.precoCheio) : precoDoPlano(plano);
    const url = await criarCheckout(user, false, valor);
    res.json({ url, plano, valor });
  }));

  app.post('/login', limiteLogin, wrap(async (req, res) => {
    const b = req.body || {};
    const u = (await q('SELECT * FROM users WHERE apelido_lower=$1', [String(b.apelido || '').trim().toLowerCase()])).rows[0];
    if (!u || !(await bcrypt.compare(String(b.senha || ''), u.senha_hash))) return res.status(401).json({ erro: 'Apelido ou senha inválidos.' });
    if (u.status === 'bloqueado') return res.status(403).json({ erro: 'Conta bloqueada. Fale com o suporte.' });
    if (u.status === 'pendente') return res.status(402).json({ erro: 'Pagamento ainda não confirmado. Se você já pagou, aguarde alguns minutos.', pendente: true });
    res.json({ token: tokenMembro(u) });
  }));

  app.post('/webhook/mercadopago', wrap(async (req, res) => {
    // 1) valida a assinatura do Mercado Pago (se a chave secreta estiver configurada)
    if (CFG.mpSecret) {
      const sig = String(req.headers['x-signature'] || '');
      const ts = (sig.match(/ts=([^,]+)/) || [])[1];
      const v1 = (sig.match(/v1=([^,]+)/) || [])[1];
      const dataId = String((req.query['data.id'] || (req.body && req.body.data && req.body.data.id) || '')).toLowerCase();
      const manifest = 'id:' + dataId + ';request-id:' + (req.headers['x-request-id'] || '') + ';ts:' + ts + ';';
      const esperado = crypto.createHmac('sha256', CFG.mpSecret).update(manifest).digest('hex');
      if (!ts || !v1 || !seguro(esperado, v1)) return res.status(401).json({ erro: 'assinatura inválida' });
    }
    const tipo = (req.body && req.body.type) || req.query.type || req.query.topic;
    const id = (req.body && req.body.data && req.body.data.id) || req.query['data.id'] || req.query.id;
    res.status(200).json({ ok: true }); // responde rápido; o Mercado Pago reenvia se falhar
    if (tipo === 'order' && id) {
      try { await processarPedido(id); } catch (e) { console.error('webhook order', e.message); }
    } else if (tipo === 'payment' && id) {
      // 2) nunca confia no corpo do aviso: consulta o pagamento direto na API do Mercado Pago
      try { await processarPagamento(id); } catch (e) { console.error('webhook', e.message); }
    }
  }));

  /* =================== ÁREA DO MEMBRO =================== */
  // Upgrade: quem tem o plano básico paga a diferença e passa para o combo completo
  app.post('/upgrade', authMembro, wrap(async (req, res) => {
    const u = (await q('SELECT * FROM users WHERE id=$1', [req.uid])).rows[0];
    if (!u || u.status !== 'ativo') return res.status(403).json({ erro: 'Conta sem acesso.' });
    if (u.plano !== 'basico') return res.status(400).json({ erro: 'Você já tem o combo completo.' });
    const url = await criarCheckout(u, true);
    res.json({ url, valor: CFG.precoUpgrade });
  }));

  app.get('/me', authMembro, wrap(async (req, res) => {
    const u = (await q('SELECT * FROM users WHERE id=$1', [req.uid])).rows[0];
    if (!u || u.status !== 'ativo') return res.status(403).json({ erro: 'Conta sem acesso.' });
    const s = await saldo(u.id);
    const ind = (await q(
      `SELECT u.apelido, u.status AS ustatus, p.status AS pstatus, p.criado_em AS pago_em, l.liberado_em
         FROM users u
         LEFT JOIN payments p ON p.user_id=u.id
         LEFT JOIN ledger l ON l.payment_id=p.id AND l.tipo='indicacao' AND l.user_id=$1
        WHERE u.referrer_id=$1 ORDER BY u.criado_em DESC`, [u.id])).rows;
    const sq = (await q('SELECT * FROM saques WHERE user_id=$1 ORDER BY criado_em DESC', [u.id])).rows;
    const av = (await q('SELECT texto FROM avisos ORDER BY id DESC LIMIT 1')).rows[0];
    const ch = (await q('SELECT * FROM chamados WHERE user_id=$1 ORDER BY criado_em DESC', [u.id])).rows;
    res.json({
      apelido: u.apelido, bonusMusica: !!u.bonus_musica, quiz: (function () { try { return u.quiz ? JSON.parse(u.quiz) : null; } catch (e) { return null; } })(), inicio: u.ativado_em || u.criado_em, plano: u.plano === 'basico' ? 'basico' : 'completo', valorUpgrade: CFG.precoUpgrade, tel_fim: u.tel_fim || '', codigo: u.codigo, link: CFG.site + '/?ref=' + u.codigo,
      coins: s.total, liberado: s.liberado, minSaque: CFG.minSaque, pix: u.pix || '',
      indicacoes: ind.map((i) => ({
        nome: i.apelido,
        status: i.pstatus === 'aprovado' ? 'confirmada' : i.pstatus === 'estornado' ? 'cancelada' : 'pendente',
        liberado_em: i.liberado_em || null,
      })),
      saques: sq.map((x) => ({ id: x.id, coins: x.coins, status: x.status, data: x.criado_em })),
      aviso: av ? av.texto : '',
      chamados: ch.map((x) => ({ id: x.id, categoria: x.categoria, texto: x.texto, status: x.status, resposta: x.resposta, por_ia: !!x.por_ia, data: x.criado_em })),
    });
  }));

  // Aviso por e-mail ao SAC (opcional: precisa de RESEND_API_KEY; sem ela, apenas segue sem enviar)
  function avisarSac(assunto, texto) {
    if (!process.env.RESEND_API_KEY) return;
    fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM || 'MeusAgentes IA <onboarding@resend.dev>', to: [process.env.SAC_EMAIL || 'sac@meusagentesia.com.br'], subject: assunto, text: texto })
    }).catch(() => {});
  }

  app.post('/resgate', authMembro, wrap(async (req, res) => {
    const pix = String((req.body && req.body.pix) || '').trim().slice(0, 120);
    if (pix.length < 5) return res.status(400).json({ erro: 'Informe sua chave Pix.' });
    const r = await tx(async (c) => {
      const u = (await c.query('SELECT * FROM users WHERE id=$1', [req.uid])).rows[0];
      if (!u || u.status !== 'ativo') return { erro: 'Conta sem acesso.' };
      const pend = await c.query("SELECT 1 FROM saques WHERE user_id=$1 AND status='pendente'", [u.id]);
      if (pend.rows.length) return { erro: 'Você já tem um resgate em análise.' };
      const l = (await c.query('SELECT delta, liberado_em FROM ledger WHERE user_id=$1', [u.id])).rows;
      let lib = 0; const agora = Date.now();
      l.forEach((x) => { if (new Date(x.liberado_em).getTime() <= agora) lib += x.delta; });
      if (lib < CFG.minSaque) return { erro: 'Você precisa de ' + CFG.minSaque + ' reais liberados para solicitar o resgate.' };
      await c.query('UPDATE users SET pix=$1 WHERE id=$2', [pix, u.id]);
      const sq = (await c.query('INSERT INTO saques(user_id,coins,pix) VALUES($1,$2,$3) RETURNING id', [u.id, lib, pix])).rows[0];
      await c.query('INSERT INTO ledger(user_id,delta,tipo,motivo) VALUES($1,$2,$3,$4)', [u.id, -lib, 'saque', 'Resgate #' + sq.id]);
      // A carteira recomeça na hora com o bônus de R$ 50.
      await c.query('INSERT INTO ledger(user_id,delta,tipo,motivo) VALUES($1,$2,$3,$4)', [u.id, CFG.bonus, 'bonus', 'Bônus renovado ao solicitar o resgate #' + sq.id]);
      return { ok: true, id: sq.id, coins: lib, apelido: u.apelido };
    });
    if (r.erro) return res.status(400).json(r);
    avisarSac('Novo pedido de resgate #' + r.id, 'Membro: ' + r.apelido + '\nValor: R$ ' + r.coins + ',00\nChave Pix: ' + pix + '\n\nPague pelo painel admin e marque como PAGO.');
    res.json({ ok: true, id: r.id, coins: r.coins });
  }));

  const limiteChamado = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas mensagens. Tente mais tarde.' } });
  const SYS_SUPORTE = `Você é a IA de Suporte do MeusAgentes IA. Responda em português do Brasil, simples, curto (máx. 6 linhas), passo a passo, sem markdown.
FATOS REAIS (use só estes, nunca invente):
- Acesso vitalício por pagamento único: R$ ${CFG.precoBasico.toFixed(2).replace('.', ',')} (23 agentes + painel de afiliado, para quem entra direto no site) ou R$ ${CFG.preco.toFixed(2).replace('.', ',')} (combo completo, para quem entra por link de afiliado), pago pelo Mercado Pago (Pix, cartão ou boleto). Na fatura aparece como MEUSAGENTESIA/Mercado Pago.
- Login: apelido + senha, na página de membro. A sessão dura 30 dias; depois é só entrar de novo (o acesso não expira).
- Afiliados: cada membro tem um link único. Cada venda confirmada rende R$ 5, liberados após 7 dias de garantia. A carteira começa com R$ 50. Saque mínimo: R$ 200, pedido na área do membro; depois do pedido a carteira volta a R$ 50. O pagamento é feito por Pix pela equipe em até 12 horas úteis.
- Telefone Premiado: R$100 por Pix toda semana; sorteio pela Loteria Federal no domingo; o número é os 4 últimos dígitos do telefone; quem ganhar manda "Ganhei!" no WhatsApp (31) 99331-1907 usando o mesmo celular; o telefone precisa estar no nome do dono há 30+ dias.
- Serviços do menu ao vivo podem demorar ou falhar por instabilidade da fonte; orientar a recarregar a página e tentar de novo em alguns minutos.
- A Casa dos Agentes de IA estreia em 1º de janeiro de 2027.
REGRAS: nunca peça telefone completo, senha ou dados de cartão. Não prometa reembolso, prazo ou valor que não esteja acima. Se não souber, ou for caso de cobrança, estorno, conta bloqueada ou problema que sua orientação não resolva, oriente o que for possível e termine a resposta com a palavra [EQUIPE].`;
  app.post('/chamados', limiteChamado, authMembro, wrap(async (req, res) => {
    const cats = ['🔧 Serviço com problema', '🤝 Afiliados', '🐢 Site lento', '🔑 Problema com acesso', '💳 Dúvida sobre pagamento', '💡 Sugestão', '❓ Outros'];
    const cat = String((req.body && req.body.categoria) || '');
    const texto = String((req.body && req.body.texto) || '').trim().slice(0, 1500);
    if (!cats.includes(cat) || texto.length < 5) return res.status(400).json({ erro: 'Escolha o assunto e escreva a mensagem.' });
    const id = (await q('INSERT INTO chamados(user_id,categoria,texto) VALUES($1,$2,$3) RETURNING id', [req.uid, cat, texto])).rows[0].id;
    // resposta automática da IA (se houver chave configurada); sem chave, fica aguardando a equipe
    try {
      let r = await require('./feeds')._iaChat(SYS_SUPORTE, [{ role: 'user', content: 'Assunto: ' + cat + '\nMensagem do membro: ' + texto }]);
      if (r) {
        const equipe = /\[EQUIPE\]/i.test(r);
        r = r.replace(/\[EQUIPE\]/gi, '').trim().slice(0, 1400);
        if (equipe) r += '\n\nNossa equipe também vai analisar o seu caso e responder por aqui.';
        await q("UPDATE chamados SET resposta=$1, por_ia=true, status=$2, respondido_em=$3 WHERE id=$4", [r, equipe ? 'aberto' : 'respondido', new Date(), id]);
      }
    } catch (e) { console.error('IA suporte:', e.message); }
    res.json({ ok: true });
  }));



  /* =================== FUNIL (contagem anônima de etapas) =================== */
  const ETAPAS = ['home', 'inicio', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'cadastro', 'diagnostico', 'oferta', 'compra', 'portal'];
  const limiteEvento = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitos eventos.' } });
  app.post('/evento', limiteEvento, wrap(async (req, res) => {
    const et = String((req.body && req.body.etapa) || ''), sid = String((req.body && req.body.sid) || '');
    if (!ETAPAS.includes(et) || !/^[a-z0-9]{8,32}$/.test(sid)) return res.status(204).end();
    await q('INSERT INTO eventos(sid, etapa) VALUES($1,$2)', [sid, et]);
    res.status(204).end();
  }));
  app.get('/admin/funil', authAdmin, wrap(async (req, res) => {
    const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 7, 1), 365);
    const r = (await q("SELECT etapa, COUNT(DISTINCT sid)::int n FROM eventos WHERE criado > now() - ($1::int * interval '1 day') GROUP BY etapa", [dias])).rows;
    const out = {}; ETAPAS.forEach((e) => { out[e] = 0; }); r.forEach((o) => { out[o.etapa] = o.n; });
    const pagos = (await q("SELECT COUNT(*)::int n FROM users WHERE status='ativo' AND criado_em > now() - ($1::int * interval '1 day')", [dias])).rows[0].n;
    res.json({ dias, etapas: out, pagos });
  }));

  /* =================== COMENTÁRIOS (com moderação) =================== */
  const limiteComent = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitos envios. Tente mais tarde.' } });
  app.post('/comentarios', limiteComent, authMembro, wrap(async (req, res) => {
    const texto = String((req.body && req.body.texto) || '').trim().slice(0, 500);
    let foto = String((req.body && req.body.foto) || '');
    if (texto.length < 5) return res.status(400).json({ erro: 'Escreva pelo menos 5 letras.' });
    if (foto && (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(foto) || foto.length > 280000)) return res.status(400).json({ erro: 'Foto inválida ou muito grande.' });
    const pend = (await q("SELECT COUNT(*)::int n FROM comentarios WHERE user_id=$1 AND status='pendente'", [req.uid])).rows[0].n;
    if (pend >= 3) return res.status(429).json({ erro: 'Você já tem 3 comentários aguardando aprovação.' });
    const u = (await q('SELECT apelido FROM users WHERE id=$1', [req.uid])).rows[0];
    if (!u) return res.status(401).json({ erro: 'Sessão inválida.' });
    await q('INSERT INTO comentarios(user_id,apelido,texto,foto) VALUES($1,$2,$3,$4)', [req.uid, u.apelido, texto, foto || null]);
    res.json({ ok: true });
  }));
  app.get('/comentarios', wrap(async (_req, res) => {
    const r = (await q("SELECT id, apelido, texto, (foto IS NOT NULL) AS tem_foto, criado FROM comentarios WHERE status='aprovado' ORDER BY criado DESC LIMIT 20")).rows;
    res.set('Cache-Control', 'public, max-age=60');
    res.json(r.map((c) => ({ id: c.id, apelido: c.apelido, texto: c.texto, foto: c.tem_foto, data: c.criado })));
  }));
  app.get('/comentarios/:id/foto', wrap(async (req, res) => {
    const r = (await q("SELECT foto FROM comentarios WHERE id=$1 AND status='aprovado' AND foto IS NOT NULL", [parseInt(req.params.id, 10) || 0])).rows[0];
    if (!r) return res.status(404).end();
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.send(Buffer.from(r.foto.split(',')[1], 'base64'));
  }));
  app.get('/meus-comentarios', authMembro, wrap(async (req, res) => {
    const r = (await q('SELECT id, texto, status, criado, (foto IS NOT NULL) AS tem_foto FROM comentarios WHERE user_id=$1 ORDER BY criado DESC LIMIT 20', [req.uid])).rows;
    res.json(r.map((c) => ({ id: c.id, texto: c.texto, status: c.status, foto: c.tem_foto, data: c.criado })));
  }));
  app.get('/admin/comentarios', authAdmin, wrap(async (_req, res) => {
    const r = (await q("SELECT id, apelido, texto, foto, status, criado FROM comentarios WHERE status IN ('pendente','aprovado') ORDER BY (status='pendente') DESC, criado DESC LIMIT 60")).rows;
    res.json(r);
  }));
  app.post('/admin/comentarios/:id', authAdmin, wrap(async (req, res) => {
    const id = parseInt(req.params.id, 10) || 0, ac = String((req.body && req.body.acao) || '');
    if (ac === 'aprovar') await q("UPDATE comentarios SET status='aprovado' WHERE id=$1", [id]);
    else if (ac === 'rejeitar') await q("UPDATE comentarios SET status='rejeitado', foto=NULL WHERE id=$1", [id]);
    else if (ac === 'apagar') await q('DELETE FROM comentarios WHERE id=$1', [id]);
    else return res.status(400).json({ erro: 'Ação inválida.' });
    await log('admin', 'Comentário #' + id + ': ' + ac);
    res.json({ ok: true });
  }));

  /* =================== ADMIN =================== */
  app.post('/admin/login', limiteLogin, wrap(async (req, res) => {
    const b = req.body || {};
    const okU = seguro(String(b.login || '').trim().toLowerCase(), CFG.adminUser);
    const okP = seguro(String(b.senha || ''), CFG.adminPass);
    if (!CFG.adminUser || !CFG.adminPass || !okU || !okP) return res.status(401).json({ erro: 'Login ou senha inválidos.' });
    res.json({ token: tokenAdmin() });
  }));

  app.get('/admin/dados', authAdmin, wrap(async (_req, res) => {
    const users = (await q("SELECT * FROM users WHERE status<>'pendente' ORDER BY id")).rows;
    const todos = (await q('SELECT * FROM users')).rows;
    const porId = {}; todos.forEach((u) => { porId[u.id] = u; });
    const led = (await q('SELECT user_id, delta FROM ledger')).rows;
    const coins = {}; led.forEach((l) => { coins[l.user_id] = (coins[l.user_id] || 0) + l.delta; });
    const pays = (await q('SELECT * FROM payments ORDER BY criado_em DESC')).rows;
    const payDe = {}; pays.forEach((p) => { payDe[p.user_id] = p; });
    const membros = users.map((u) => ({
      id: u.id, nome: u.apelido, email: u.email || '', codigo: u.codigo, criado_em: u.ativado_em || u.criado_em,
      coins: coins[u.id] || 0, bloqueado: u.status === 'bloqueado', pix: u.pix || '', tel_fim: u.tel_fim || '',
      indicacoes: todos.filter((x) => x.referrer_id === u.id).map((x) => {
        const p = payDe[x.id];
        return { nome: x.apelido, data: x.criado_em, ip: x.ip || '', status: p ? (p.status === 'aprovado' ? 'confirmada' : 'cancelada') : 'pendente' };
      }),
    }));
    const vendas = pays.map((p) => ({
      id: p.id, membro: (porId[p.user_id] || {}).apelido || '?', email: (porId[p.user_id] || {}).email || '',
      data: p.criado_em, valor: Number(p.valor), status: p.status === 'aprovado' ? 'aprovado' : 'estornado', ref: p.ref_codigo || '',
    }));
    const sq = (await q('SELECT * FROM saques ORDER BY criado_em DESC')).rows;
    const saques = sq.map((s) => ({
      id: s.id, membro: (porId[s.user_id] || {}).apelido || '?', pix: s.pix, coins: s.coins, data: s.criado_em,
      status: s.status, pago_em: s.pago_em, zerado: true,
    }));
    const ch = (await q('SELECT * FROM chamados ORDER BY criado_em DESC')).rows;
    const chamados = ch.map((c) => ({
      id: c.id, membro: (porId[c.user_id] || {}).apelido || '?', categoria: c.categoria, texto: c.texto, data: c.criado_em,
      status: c.status, resposta: c.resposta, respondido_em: c.respondido_em,
    }));
    const vis = (await q('SELECT codigo, COUNT(*) AS n FROM visitas GROUP BY codigo')).rows;
    const visMap = {}; vis.forEach((v) => { visMap[v.codigo] = Number(v.n); });
    const cliques = users.filter((u) => u.codigo).map((u) => ({
      codigo: u.codigo, nome: u.apelido, visitas: visMap[u.codigo] || 0,
      vendas: pays.filter((p) => p.ref_codigo === u.codigo && p.status === 'aprovado').length,
    }));
    const lg = (await q('SELECT * FROM logs ORDER BY id DESC LIMIT 300')).rows;
    const pendentes = todos.filter((u) => u.status === 'pendente').sort((a, b) => new Date(b.criado_em) - new Date(a.criado_em)).slice(0, 300)
      .map((u) => ({ nome: u.apelido, tel_fim: u.tel_fim || '', data: u.criado_em, via: u.referrer_id ? ((porId[u.referrer_id] || {}).apelido || '') : '' }));
    res.json({ membros, pendentes, vendas, saques, chamados, cliques, logs: lg.map((l) => ({ data: l.criado_em, quem: l.quem, acao: l.acao })) });
  }));

  app.post('/admin/acao', authAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    const nota = async (t) => log('admin', t);
    switch (b.tipo) {
      case 'zerar_coins': case 'exportar_csv': case 'reenviar_acesso': break; // o resgate já debita as coins ao ser pedido
      case 'pagar_saque': {
        const r = await q("UPDATE saques SET status='pago', pago_em=$1 WHERE id=$2 AND status='pendente' RETURNING id", [new Date(), b.id]);
        await nota('Saque #' + b.id + (r.rows.length ? ' pago' : ' (já estava processado)')); break;
      }
      case 'recusar_saque': {
        const s = (await q("SELECT * FROM saques WHERE id=$1 AND status='pendente'", [b.id])).rows[0];
        if (s) {
          await tx(async (c) => {
            await c.query("UPDATE saques SET status='recusado', motivo=$1 WHERE id=$2", [String(b.motivo || '').slice(0, 200), s.id]);
            await c.query('INSERT INTO ledger(user_id,delta,tipo,motivo) VALUES($1,$2,$3,$4)', [s.user_id, s.coins - CFG.bonus, 'ajuste', 'Resgate #' + s.id + ' recusado (bônus de renovação desfeito)']);
          });
          await nota('Saque #' + s.id + ' recusado');
        } break;
      }
      case 'ajustar_coins': {
        const n = parseInt(b.valor, 10);
        if (!n || !b.motivo) return res.status(400).json({ erro: 'valor e motivo' });
        await q('INSERT INTO ledger(user_id,delta,tipo,motivo) VALUES($1,$2,$3,$4)', [b.id, n, 'ajuste', String(b.motivo).slice(0, 200)]);
        await nota('Coins do membro #' + b.id + ' ' + n + ' (' + b.motivo + ')'); break;
      }
      case 'bloquear':
        await q('UPDATE users SET status=$1 WHERE id=$2', [b.valor ? 'bloqueado' : 'ativo', b.id]);
        await nota('Membro #' + b.id + (b.valor ? ' bloqueado' : ' desbloqueado')); break;
      case 'trocar_apelido': {
        const novo = String(b.apelido || '').trim();
        if (!/^[A-Za-z0-9_.\-À-ÿ]{3,20}$/.test(novo)) return res.status(400).json({ erro: 'apelido inválido' });
        const dup = await q('SELECT 1 FROM users WHERE apelido_lower=$1 AND id<>$2', [novo.toLowerCase(), b.id]);
        if (dup.rows.length) return res.status(409).json({ erro: 'apelido em uso' });
        await q('UPDATE users SET apelido=$1, apelido_lower=$2 WHERE id=$3', [novo, novo.toLowerCase(), b.id]);
        await nota('Apelido do membro #' + b.id + ' alterado'); break;
      }
      case 'redefinir_senha': {
        // Gera uma senha provisória. O admin deve repassá-la ao membro por canal seguro (ex.: WhatsApp).
        const prov = crypto.randomBytes(4).toString('hex');
        await q('UPDATE users SET senha_hash=$1 WHERE id=$2', [await bcrypt.hash(prov, 10), b.id]);
        await nota('Senha provisória gerada para o membro #' + b.id);
        return res.json({ ok: true, senhaProvisoria: prov });
      }
      case 'estornar_venda': {
        const p = (await q('SELECT mp_payment_id FROM payments WHERE id=$1', [b.id])).rows[0];
        if (p) await estornar(p.mp_payment_id);
        await nota('Venda #' + b.id + ' estornada manualmente'); break;
      }
      case 'cancelar_indicacao': {
        const r = (await q(
          `SELECT p.mp_payment_id FROM users u JOIN payments p ON p.user_id=u.id
            WHERE u.referrer_id=$1 AND p.status='aprovado' ORDER BY p.criado_em DESC LIMIT 1`, [b.id])).rows[0];
        if (r) await estornar(r.mp_payment_id);
        await nota('Indicação do membro #' + b.id + ' cancelada'); break;
      }
      case 'aviso_geral':
        await q('INSERT INTO avisos(texto) VALUES($1)', [String(b.texto || '').slice(0, 500)]);
        await nota('Aviso geral enviado'); break;
      case 'responder_chamado':
        await q("UPDATE chamados SET resposta=$1, por_ia=false, status='respondido', respondido_em=$2 WHERE id=$3", [String(b.resposta || '').slice(0, 1500), new Date(), b.id]);
        await nota('Chamado #' + b.id + ' respondido'); break;
      default: return res.status(400).json({ erro: 'ação desconhecida' });
    }
    res.json({ ok: true });
  }));

  return { app, _t: { ativar, estornar, saldo, processarPagamento } };
}

module.exports = { criarApp, CFG };

if (require.main === module) {
  const { Pool } = require('pg');
  const fs = require('fs');
  if (!CFG.jwt || CFG.jwt.length < 16) { console.error('Defina JWT_SECRET (texto longo e aleatório).'); process.exit(1); }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL && !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : false });
  pool.query(fs.readFileSync(__dirname + '/schema.sql', 'utf8'))
    .then(() => pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS plano TEXT NOT NULL DEFAULT 'completo'"))
    .then(() => pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_musica BOOLEAN DEFAULT false'))
    .then(() => pool.query("CREATE TABLE IF NOT EXISTS comentarios(id SERIAL PRIMARY KEY, user_id INT, apelido TEXT, texto TEXT, foto TEXT, status TEXT NOT NULL DEFAULT 'pendente', criado TIMESTAMPTZ NOT NULL DEFAULT now())"))
    .then(() => pool.query('CREATE TABLE IF NOT EXISTS eventos(id SERIAL PRIMARY KEY, sid TEXT NOT NULL, etapa TEXT NOT NULL, criado TIMESTAMPTZ NOT NULL DEFAULT now())'))
    .then(() => pool.query('CREATE INDEX IF NOT EXISTS eventos_criado_idx ON eventos(criado)'))
    .then(() => pool.query("CREATE TABLE IF NOT EXISTS super_pedidos(id SERIAL PRIMARY KEY, nome TEXT NOT NULL, email TEXT NOT NULL, token TEXT UNIQUE NOT NULL, status TEXT NOT NULL DEFAULT 'pendente', mp_ref TEXT, valor NUMERIC(10,2), email_enviado BOOLEAN DEFAULT false, criado TIMESTAMPTZ NOT NULL DEFAULT now(), pago_em TIMESTAMPTZ)"))
    .then(() => pool.query('ALTER TABLE super_pedidos ADD COLUMN IF NOT EXISTS senha_hash TEXT'))
    .then(() => pool.query('ALTER TABLE super_pedidos ADD COLUMN IF NOT EXISTS usuario TEXT'))
    .then(() => pool.query('CREATE INDEX IF NOT EXISTS super_pedidos_usuario_idx ON super_pedidos(usuario)'))
    .then(() => pool.query('CREATE INDEX IF NOT EXISTS super_pedidos_email_idx ON super_pedidos(email)'))
    .then(() => pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS quiz TEXT')) // garante a coluna do plano mesmo sem o schema.sql novo
    .then(() => {
    const { app } = criarApp(pool);
    const port = process.env.PORT || 3000;
    app.listen(port, () => console.log('MeusAgentes backend na porta ' + port));
  }).catch((e) => { console.error('Falha ao iniciar:', e); process.exit(1); });
}
