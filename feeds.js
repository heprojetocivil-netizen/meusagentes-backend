// ============================================================
// MeusAgentes IA — Feeds em tempo real para o menu do painel
// GET /feed/:id   (ex.: /feed/economia/taxa-selic?lat=..&lon=..)
// GET /cidades?q=belo  (busca de cidades para tempo/previsão)
// Tudo com cache em memória: o servidor busca de tempos em tempos
// e entrega o mesmo resultado para todos os membros.
// Variáveis opcionais: BRAPI_TOKEN, TMDB_KEY, GROQ_API_KEY (ou ANTHROPIC_API_KEY)
// ============================================================
'use strict';

const UA = 'MeusAgentesIA/1.0 (+https://meusagentesia.com.br)';
const cache = new Map();           // chave -> { t, data }
const MAX_CACHE = 800;

// ---- teto diário SÓ do menu (cadastro, login, pagamento e webhook NÃO são afetados) ----
const TETO_PEDIDOS = parseInt(process.env.FEED_MAX_PEDIDOS_DIA || '200000', 10);   // cliques no menu por dia
const TETO_BUSCAS = parseInt(process.env.FEED_MAX_BUSCAS_DIA || '30000', 10);      // idas às fontes externas por dia
const uso = { dia: '', pedidos: 0, buscas: 0 };
function diaHoje() { return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); }
function contar(tipo) {
  const d = diaHoje();
  if (uso.dia !== d) { uso.dia = d; uso.pedidos = 0; uso.buscas = 0; }
  uso[tipo]++;
}
function estourou(tipo) {
  const d = diaHoje();
  if (uso.dia !== d) return false;
  return tipo === 'buscas' ? uso.buscas >= TETO_BUSCAS : uso.pedidos >= TETO_PEDIDOS;
}

function slug(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

async function getJSON(url, opts = {}, ms = 9000) {
  if (estourou('buscas')) throw Object.assign(new Error('teto diário de buscas'), { teto: true });
  contar('buscas');
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) }, signal: ctl.signal, method: opts.method || 'GET', body: opts.body });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url.split('?')[0]);
    return await r.json();
  } finally { clearTimeout(to); }
}
async function getText(url, ms = 9000) {
  if (estourou('buscas')) throw Object.assign(new Error('teto diário de buscas'), { teto: true });
  contar('buscas');
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' }, signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url.split('?')[0]);
    return await r.text();
  } finally { clearTimeout(to); }
}

// ---------- cache ----------
async function comCache(chave, ttlMs, fn) {
  const hit = cache.get(chave);
  const agora = Date.now();
  if (hit && agora - hit.t < ttlMs) return { ...hit.data, atualizado: new Date(hit.t).toISOString() };
  try {
    const data = await fn();
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
    cache.set(chave, { t: agora, data });
    return { ...data, atualizado: new Date(agora).toISOString() };
  } catch (e) {
    if (hit) return { ...hit.data, atualizado: new Date(hit.t).toISOString(), desatualizado: true };
    throw e;
  }
}

// ---------- helpers de formatação ----------
const fmt = (n, d = 2) => (n == null || isNaN(n)) ? '—' : Number(n).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = n => (n == null || isNaN(n)) ? '—' : (n > 0 ? '+' : '') + fmt(n, 2) + '%';
const cor = n => n > 0 ? 'verde' : n < 0 ? 'vermelho' : '';
const brl = n => (n == null || isNaN(n)) ? '—' : 'R$ ' + fmt(n, 2);
const usd = n => (n == null || isNaN(n)) ? '—' : 'US$ ' + fmt(n, 2);
const kpis = itens => ({ tipo: 'kpis', itens });
const lista = (itens, vazio) => ({ tipo: 'lista', itens, vazio });
const texto = t => ({ tipo: 'texto', texto: t });
const tabela = (cols, linhas) => ({ tipo: 'tabela', cols, linhas });

// ---------- RSS ----------
const RSS = {
  geral: 'https://g1.globo.com/rss/g1/',
  brasil: 'https://g1.globo.com/rss/g1/brasil/',
  mundo: 'https://g1.globo.com/rss/g1/mundo/',
  economia: 'https://g1.globo.com/rss/g1/economia/',
  politica: 'https://g1.globo.com/rss/g1/politica/',
  tecnologia: 'https://g1.globo.com/rss/g1/tecnologia/',
  ciencia: 'https://g1.globo.com/rss/g1/ciencia-e-saude/',
  educacao: 'https://g1.globo.com/rss/g1/educacao/',
  meioambiente: 'https://g1.globo.com/rss/g1/meio-ambiente/',
  minas: 'https://g1.globo.com/rss/g1/minas-gerais/',
  popArte: 'https://g1.globo.com/rss/g1/pop-arte/',
  cinema: 'https://g1.globo.com/rss/g1/pop-arte/cinema/',
  musica: 'https://g1.globo.com/rss/g1/musica/',
  bemEstar: 'https://g1.globo.com/rss/g1/bemestar/',
  esportes: 'https://ge.globo.com/rss/ge/',
  negocios: 'https://g1.globo.com/rss/g1/economia/negocios/',
};
const decode = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ');
const limpa = s => decode(s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
function tag(bloco, nome) { const m = bloco.match(new RegExp('<' + nome + '[^>]*>([\\s\\S]*?)</' + nome + '>', 'i')); return m ? m[1] : ''; }
function parseRSS(xml) {
  const itens = [];
  const re = /<item[\s>]([\s\S]*?)<\/item>/gi; let m;
  while ((m = re.exec(xml))) {
    const b = m[1];
    const desc = tag(b, 'description');
    const img = (b.match(/<media:content[^>]*url="([^"]+)"/i) || b.match(/<enclosure[^>]*url="([^"]+)"/i) || decode(desc).match(/<img[^>]*src="([^"]+)"/i) || [])[1] || '';
    itens.push({
      titulo: limpa(tag(b, 'title')),
      link: limpa(tag(b, 'link')),
      sub: limpa(desc).slice(0, 180),
      data: limpa(tag(b, 'pubDate')),
      img: img.startsWith('http') ? img : ''
    });
  }
  return itens.filter(i => i.titulo && i.link);
}
async function noticias(chave, filtro, n = 12) {
  const xml = await getText(RSS[chave]);
  let it = parseRSS(xml);
  if (filtro) { const f = it.filter(i => filtro.test(i.titulo + ' ' + i.sub)); it = f.length >= 3 ? f : it; }
  return { blocos: [lista(it.slice(0, n).map(i => ({ titulo: i.titulo, sub: i.sub, link: i.link, img: i.img, data: i.data })), 'Sem notícias agora.')], fonte: 'G1 / Globo' };
}

// ---------- clima ----------
const WC = { 0: 'Céu limpo', 1: 'Poucas nuvens', 2: 'Parcialmente nublado', 3: 'Nublado', 45: 'Neblina', 48: 'Neblina', 51: 'Garoa fraca', 53: 'Garoa', 55: 'Garoa forte', 61: 'Chuva fraca', 63: 'Chuva', 65: 'Chuva forte', 66: 'Chuva congelante', 67: 'Chuva congelante forte', 71: 'Neve fraca', 73: 'Neve', 75: 'Neve forte', 80: 'Pancadas de chuva fracas', 81: 'Pancadas de chuva', 82: 'Pancadas de chuva fortes', 95: 'Tempestade', 96: 'Tempestade com granizo', 99: 'Tempestade com granizo forte' };
const wc = c => WC[c] || '—';
const wcEmoji = c => c === 0 ? '☀️' : c <= 2 ? '🌤️' : c === 3 ? '☁️' : c <= 48 ? '🌫️' : c <= 57 ? '🌦️' : c <= 67 ? '🌧️' : c <= 77 ? '❄️' : c <= 82 ? '🌧️' : '⛈️';
const dia = iso => { const d = new Date(iso + 'T12:00:00'); return d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' }); };
const hora = iso => String(iso || '').slice(11, 16);

function coord(q) {
  const lat = parseFloat(q.lat), lon = parseFloat(q.lon);
  if (isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat: +lat.toFixed(2), lon: +lon.toFixed(2), cidade: String(q.cidade || '').slice(0, 60) };
  return { lat: -19.92, lon: -43.94, cidade: 'Belo Horizonte' };
}
async function clima(c) {
  return comCache('clima:' + c.lat + ',' + c.lon, 10 * 60 * 1000, async () => {
    const u = 'https://api.open-meteo.com/v1/forecast?latitude=' + c.lat + '&longitude=' + c.lon +
      '&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,wind_gusts_10m,uv_index,precipitation,weather_code' +
      '&hourly=relative_humidity_2m,precipitation_probability' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_gusts_10m_max,uv_index_max,sunrise,sunset' +
      '&timezone=America%2FSao_Paulo&forecast_days=10';
    const d = await getJSON(u);
    let ar = null;
    try { ar = await getJSON('https://air-quality-api.open-meteo.com/v1/air-quality?latitude=' + c.lat + '&longitude=' + c.lon + '&current=us_aqi,pm10,pm2_5&timezone=America%2FSao_Paulo'); } catch (e) { /* opcional */ }
    return { d, ar };
  });
}
function uvTexto(v) { return v == null ? '' : v < 3 ? 'Baixo' : v < 6 ? 'Moderado' : v < 8 ? 'Alto' : v < 11 ? 'Muito alto' : 'Extremo'; }
function aqiTexto(v) { return v == null ? '' : v <= 50 ? 'Boa' : v <= 100 ? 'Moderada' : v <= 150 ? 'Ruim p/ sensíveis' : v <= 200 ? 'Ruim' : v <= 300 ? 'Muito ruim' : 'Perigosa'; }
function ventoTexto(v) { return v < 12 ? 'Fraco' : v < 29 ? 'Moderado' : v < 50 ? 'Forte' : 'Muito forte'; }


// ---------- INMET (previsão oficial por município; se falhar, segue só com Open-Meteo) ----------
const semAcento = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
async function codigoIBGE(c) {
  try {
    const rev = await comCache('rev:' + c.lat + ',' + c.lon, 30 * 24 * 3600 * 1000, async () => ({ r: await getJSON('https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=pt-BR&lat=' + c.lat + '&lon=' + c.lon) }));
    const a = (rev.r && rev.r.address) || {};
    const nome = a.city || a.town || a.municipality || a.village || '';
    const uf = String(a['ISO3166-2-lvl4'] || '').replace('BR-', '').toUpperCase();
    if (!nome || uf.length !== 2) return null;
    const lista = await comCache('ibge:' + uf, 30 * 24 * 3600 * 1000, async () => ({ l: await getJSON('https://servicodados.ibge.gov.br/api/v1/localidades/estados/' + uf + '/municipios') }));
    const alvo = semAcento(nome);
    const m = (lista.l || []).find(x => semAcento(x.nome) === alvo);
    return m ? String(m.id) : null;
  } catch (e) { return null; }
}
function inmetDias(j, id) {
  const raiz = (j && (j[id] || j[String(id)])) || j || {};
  const out = {};
  Object.keys(raiz).forEach(k => {
    let iso = null, m = k.match(/^\d{4}-\d{2}-\d{2}/);
    if (m) iso = m[0]; else { m = k.match(/^(\d{2})\/(\d{2})\/(\d{4})/); if (m) iso = m[3] + '-' + m[2] + '-' + m[1]; }
    if (iso && raiz[k] && typeof raiz[k] === 'object') out[iso] = raiz[k];
  });
  return out;
}
async function inmetMapa(c) {
  try {
    const id = await codigoIBGE(c); if (!id) return null;
    const r = await comCache('inmet:' + id, 30 * 60 * 1000, async () => ({ j: await getJSON('https://apiprevmet3.inmet.gov.br/previsao/' + id) }));
    const dias = inmetDias(r.j, id);
    return Object.keys(dias).length ? dias : null;
  } catch (e) { return null; }
}
function inmetTexto(dia, hoje) {
  if (!dia) return null;
  if (dia.resumo) return String(dia.resumo);
  const h = hoje ? (Number(new Date().toLocaleString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false })) % 24) : 14;
  const ordem = h < 12 ? ['manha', 'tarde', 'noite'] : h < 18 ? ['tarde', 'manha', 'noite'] : ['noite', 'tarde', 'manha'];
  for (const p of ordem) if (dia[p] && dia[p].resumo) return String(dia[p].resumo);
  return null;
}
function inmetEmoji(t) {
  t = semAcento(t);
  if (/tempest|trovoad/.test(t)) return '⛈️';
  if (/chuv|pancada|garoa/.test(t)) return '🌧️';
  if (/neblina|nevoeiro/.test(t)) return '🌫️';
  if (/parcial|poucas nuvens|variad/.test(t)) return '🌤️';
  if (/nublad|encoberto|muitas nuvens/.test(t)) return '☁️';
  if (/sol|limpo|claro/.test(t)) return '☀️';
  return '🌤️';
}
const hojeISO = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

async function handlerTempo(item, q) {
  const c = coord(q); const { d, ar } = await clima(c); const cur = d.current || {}; const dd = d.daily || {};
  const local = c.cidade || 'sua cidade';
  const imT = await inmetMapa(c); const txtI = imT ? inmetTexto(imT[hojeISO()], true) : null;
  const cartaoAgora = kpis([
    { rotulo: local, valor: fmt(cur.temperature_2m, 0) + '°C', sub: txtI ? inmetEmoji(txtI) + ' ' + txtI : wcEmoji(cur.weather_code) + ' ' + wc(cur.weather_code), cor: '' },
    { rotulo: 'Sensação térmica', valor: fmt(cur.apparent_temperature, 0) + '°C' },
    { rotulo: 'Umidade do ar', valor: fmt(cur.relative_humidity_2m, 0) + '%' },
    { rotulo: 'Vento', valor: fmt(cur.wind_speed_10m, 0) + ' km/h', sub: ventoTexto(cur.wind_speed_10m) + ' · rajadas ' + fmt(cur.wind_gusts_10m, 0) + ' km/h' },
    { rotulo: 'Índice UV', valor: fmt(cur.uv_index, 1), sub: uvTexto(cur.uv_index) },
    { rotulo: 'Qualidade do ar', valor: ar && ar.current ? fmt(ar.current.us_aqi, 0) + ' AQI' : '—', sub: ar && ar.current ? aqiTexto(ar.current.us_aqi) : '' },
    { rotulo: 'Nascer do sol', valor: hora(dd.sunrise && dd.sunrise[0]) },
    { rotulo: 'Pôr do sol', valor: hora(dd.sunset && dd.sunset[0]) }
  ]);
  const pick = (...r) => kpis(cartaoAgora.itens.filter(i => r.includes(i.rotulo) || r.includes(i.rotulo === local ? 'LOCAL' : '')));
  let blocos;
  switch (item) {
    case 'condicoes-climaticas-atuais': blocos = [cartaoAgora]; break;
    case 'temperatura-agora': blocos = [pick('LOCAL', 'Sensação térmica')]; break;
    case 'sensacao-termica': blocos = [pick('Sensação térmica', 'LOCAL')]; break;
    case 'umidade-do-ar': blocos = [pick('Umidade do ar'), texto('Abaixo de 30% o ar fica muito seco: beba água e evite exercícios ao meio-dia.')]; break;
    case 'velocidade-dos-ventos': blocos = [pick('Vento')]; break;
    case 'indice-uv': blocos = [pick('Índice UV'), texto('UV de 6 ou mais: use protetor solar e evite o sol entre 10h e 16h. Máximo previsto hoje: ' + fmt(dd.uv_index_max && dd.uv_index_max[0], 1) + '.')]; break;
    case 'qualidade-do-ar': blocos = [pick('Qualidade do ar'), texto(ar && ar.current ? 'Partículas PM2.5: ' + fmt(ar.current.pm2_5, 1) + ' µg/m³ · PM10: ' + fmt(ar.current.pm10, 1) + ' µg/m³.' : 'Dados de qualidade do ar indisponíveis para este local.')]; break;
    case 'nascer-e-por-do-sol': blocos = [pick('Nascer do sol', 'Pôr do sol')]; break;
    default: blocos = [cartaoAgora];
  }
  return { blocos, fonte: txtI ? 'INMET + Open-Meteo' : 'Open-Meteo', local };
}
async function handlerPrevisao(item, q) {
  const c = coord(q); const { d } = await clima(c); const dd = d.daily || {};
  const imP = await inmetMapa(c); let usouInmet = false;
  const tempoLinha = i => { const t = imP ? inmetTexto(imP[dd.time[i]], dd.time[i] === hojeISO()) : null; if (t) { usouInmet = true; return inmetEmoji(t) + ' ' + t; } return wcEmoji(dd.weather_code[i]) + ' ' + wc(dd.weather_code[i]); };
  const linha = i => [dia(dd.time[i]), tempoLinha(i), fmt(dd.temperature_2m_max[i], 0) + '° / ' + fmt(dd.temperature_2m_min[i], 0) + '°', (dd.precipitation_probability_max[i] == null ? '—' : dd.precipitation_probability_max[i] + '%'), fmt(dd.precipitation_sum[i], 1) + ' mm'];
  const cols = ['Dia', 'Tempo', 'Máx / Mín', 'Prob. chuva', 'Chuva'];
  const dias = n => Array.from({ length: Math.min(n, (dd.time || []).length) }, (_, i) => linha(i));
  let blocos;
  switch (item) {
    case 'previsao-para-hoje': blocos = [tabela(cols, dias(1))]; break;
    case 'previsao-para-amanha': blocos = [tabela(cols, [linha(1)])]; break;
    case 'proximos-5-dias': blocos = [tabela(cols, dias(5))]; break;
    case 'proximos-10-dias': blocos = [tabela(cols, dias(10))]; break;
    case 'previsao-de-chuva': blocos = [tabela(['Dia', 'Prob. chuva', 'Volume'], dias(7).map(l => [l[0], l[3], l[4]]))]; break;
    case 'probabilidade-de-tempestades': blocos = [tabela(['Dia', 'Tempo', 'Prob. chuva'], dias(7).map((l, i) => [l[0], l[1], l[3]]))]; break;
    case 'temperaturas-maximas-e-minimas': blocos = [tabela(['Dia', 'Máx / Mín'], dias(10).map(l => [l[0], l[2]]))]; break;
    case 'previsao-para-outras-cidades': blocos = [texto('Use o botão “Trocar cidade” acima para ver a previsão de qualquer cidade.'), tabela(cols, dias(5))]; break;
    default: blocos = [tabela(cols, dias(5))];
  }
  return { blocos, fonte: usouInmet ? 'INMET + Open-Meteo' : 'Open-Meteo', local: c.cidade || 'sua cidade' };
}
async function handlerAlertas(item, q) {
  const c = coord(q); const { d } = await clima(c); const dd = d.daily || {}; const h = d.hourly || {};
  const alertas = [];
  const add = (tipo, nivel, msg, i) => alertas.push({ titulo: nivel + ' — ' + tipo, sub: msg + ' (' + dia(dd.time[i]) + ')' });
  for (let i = 0; i < Math.min(5, (dd.time || []).length); i++) {
    const chuva = dd.precipitation_sum[i] || 0, rajada = dd.wind_gusts_10m_max[i] || 0, tmax = dd.temperature_2m_max[i], tmin = dd.temperature_2m_min[i], cod = dd.weather_code[i];
    const ev = {
      'chuvas-intensas': chuva >= 30 ? [chuva >= 60 ? 'ALERTA' : 'ATENÇÃO', 'Chuvas intensas', 'Volume previsto de ' + fmt(chuva, 0) + ' mm.'] : null,
      'tempestades': (cod >= 95 || (chuva >= 20 && rajada >= 50)) ? [cod >= 95 ? 'ALERTA' : 'ATENÇÃO', 'Tempestade', 'Chuva forte com possíveis raios e rajadas de ' + fmt(rajada, 0) + ' km/h.'] : null,
      'granizo': cod === 96 || cod === 99 ? ['ALERTA', 'Granizo', 'Possibilidade de queda de granizo.'] : null,
      'ventos-fortes': rajada >= 50 ? [rajada >= 70 ? 'ALERTA' : 'ATENÇÃO', 'Ventos fortes', 'Rajadas de até ' + fmt(rajada, 0) + ' km/h.'] : null,
      'ondas-de-calor': tmax >= 35 ? [tmax >= 38 ? 'ALERTA' : 'ATENÇÃO', 'Calor intenso', 'Máxima prevista de ' + fmt(tmax, 0) + '°C.'] : null,
      'frio-intenso': tmin <= 8 ? [tmin <= 4 ? 'ALERTA' : 'ATENÇÃO', 'Frio intenso', 'Mínima prevista de ' + fmt(tmin, 0) + '°C.'] : null
    };
    const chave = { 'alerta-de-chuvas-intensas': 'chuvas-intensas', 'alerta-de-tempestades': 'tempestades', 'alerta-de-granizo': 'granizo', 'alerta-de-ventos-fortes': 'ventos-fortes', 'alerta-de-ondas-de-calor': 'ondas-de-calor', 'alerta-de-frio-intenso': 'frio-intenso' }[item];
    if (chave && ev[chave]) add(ev[chave][1], ev[chave][0], ev[chave][2], i);
  }
  if (item === 'alerta-de-baixa-umidade') {
    const um = (h.relative_humidity_2m || []).slice(0, 48).filter(x => x != null);
    const min = um.length ? Math.min(...um) : null;
    if (min != null && min < 30) alertas.push({ titulo: (min < 20 ? 'ALERTA' : 'ATENÇÃO') + ' — Baixa umidade', sub: 'Umidade mínima prevista de ' + fmt(min, 0) + '% nas próximas 48 h. Hidrate-se e evite esforço físico à tarde.' });
  }
  let blocos;
  if (item === 'alertas-da-defesa-civil') {
    let av = [];
    try {
      const j = await comCache('inmet', 15 * 60 * 1000, async () => ({ j: await getJSON('https://apiprevmet3.inmet.gov.br/avisos/ativos') }));
      const arr = [].concat((j.j && (j.j.hoje || [])) || [], (j.j && (j.j.futuro || [])) || []);
      const uf = String(q.uf || '').toUpperCase();
      av = arr.filter(a => !uf || String(a.estados || a.municipios || '').toUpperCase().includes(uf)).slice(0, 12)
        .map(a => ({ titulo: (a.severidade || a.aviso_severidade || 'Aviso') + ' — ' + (a.descricao || a.aviso_descricao || 'Aviso meteorológico'), sub: String(a.riscos || a.estados || '').slice(0, 220), link: a.id ? 'https://alertas2.inmet.gov.br/' + a.id : '' }));
    } catch (e) { /* cai para vazio */ }
    blocos = [lista(av, 'Nenhum aviso ativo do INMET/Defesa Civil para sua região agora.')];
  } else {
    blocos = [lista(alertas, 'Sem alerta deste tipo para os próximos 5 dias na sua cidade. ✅')];
  }
  return { blocos, fonte: 'Open-Meteo / INMET', local: c.cidade || 'sua cidade' };
}

// ---------- economia ----------
async function sgs(codigo, n = 1) {
  const j = await getJSON('https://api.bcb.gov.br/dados/serie/bcdata.sgs.' + codigo + '/dados/ultimos/' + n + '?formato=json');
  return j.map(x => ({ data: x.data, v: parseFloat(String(x.valor).replace(',', '.')) }));
}
async function cambio() {
  return comCache('cambio', 3 * 60 * 1000, async () => getJSON('https://economia.awesomeapi.com.br/last/USD-BRL,EUR-BRL,GBP-BRL,BTC-BRL'));
}
async function metais() {
  return comCache('metais', 10 * 60 * 1000, async () => {
    const [au, ag, c] = await Promise.all([getJSON('https://api.gold-api.com/price/XAU'), getJSON('https://api.gold-api.com/price/XAG'), cambio()]);
    return { au: au.price, ag: ag.price, usd: parseFloat(c.USDBRL.bid) };
  });
}
const OZ = 31.1035;
async function handlerEconomia(item, q) {
  let blocos, fonte = 'Banco Central do Brasil';
  const k = (rotulo, valor, sub, c) => ({ rotulo, valor, sub, cor: c || '' });
  switch (item) {
    case 'taxa-selic': {
      const [m, o] = await Promise.all([sgs(432, 1), sgs(1178, 1).catch(() => [])]);
      blocos = [kpis([k('Meta Selic', fmt(m[0].v) + '% a.a.', 'Definida pelo Copom · vigente em ' + m[0].data), ...(o[0] ? [k('Selic efetiva', fmt(o[0].v) + '% a.a.', o[0].data)] : [])])]; break;
    }
    case 'taxa-de-juros': {
      const [m, j] = await Promise.all([sgs(432, 1), sgs(20714, 1).catch(() => [])]);
      blocos = [kpis([k('Selic (meta)', fmt(m[0].v) + '% a.a.'), ...(j[0] ? [k('Juros médios do crédito', fmt(j[0].v) + '% a.a.', 'Total das operações · ' + j[0].data)] : [])])]; break;
    }
    case 'inflacao-ipca': {
      const [mes, doze] = await Promise.all([sgs(433, 6), sgs(13522, 1).catch(() => [])]);
      const u = mes[mes.length - 1];
      blocos = [kpis([k('IPCA do mês', fmt(u.v) + '%', u.data), ...(doze[0] ? [k('IPCA em 12 meses', fmt(doze[0].v) + '%', doze[0].data)] : [])]),
        tabela(['Mês', 'IPCA'], mes.slice().reverse().map(x => [x.data, fmt(x.v) + '%']))]; break;
    }
    case 'pib-brasileiro': {
      const p = await sgs(22099, 4);
      blocos = [kpis([k('Variação do PIB', fmt(p[p.length - 1].v) + '%', 'Trimestre vs. trimestre anterior · ' + p[p.length - 1].data, cor(p[p.length - 1].v))]),
        tabela(['Data', 'Variação'], p.slice().reverse().map(x => [x.data, fmt(x.v) + '%']))]; fonte = 'IBGE / Banco Central'; break;
    }
    case 'preco-do-ouro': case 'preco-da-prata': {
      const m = await metais(); const ouro = item === 'preco-do-ouro';
      const usdOz = ouro ? m.au : m.ag;
      blocos = [kpis([k(ouro ? 'Ouro (grama)' : 'Prata (grama)', brl(usdOz * m.usd / OZ), 'em reais'), k('Onça troy', usd(usdOz), '31,1 g'), k('Dólar', brl(m.usd))])]; fonte = 'gold-api.com / AwesomeAPI'; break;
    }
    case 'indicadores-economicos': {
      const [c, m, sel, ipca] = await Promise.all([cambio(), metais().catch(() => null), sgs(432, 1).catch(() => []), sgs(13522, 1).catch(() => [])]);
      blocos = [kpis([
        k('Dólar', brl(parseFloat(c.USDBRL.bid)), pct(parseFloat(c.USDBRL.pctChange)), cor(parseFloat(c.USDBRL.pctChange))),
        k('Euro', brl(parseFloat(c.EURBRL.bid)), pct(parseFloat(c.EURBRL.pctChange)), cor(parseFloat(c.EURBRL.pctChange))),
        ...(sel[0] ? [k('Selic', fmt(sel[0].v) + '%')] : []), ...(ipca[0] ? [k('IPCA 12m', fmt(ipca[0].v) + '%')] : []),
        ...(m ? [k('Ouro (g)', brl(m.au * m.usd / OZ)), k('Prata (g)', brl(m.ag * m.usd / OZ))] : []),
        k('Bitcoin', brl(parseFloat(c.BTCBRL.bid)), pct(parseFloat(c.BTCBRL.pctChange)), cor(parseFloat(c.BTCBRL.pctChange)))])];
      fonte = 'Banco Central / AwesomeAPI'; break;
    }
    case 'preco-dos-combustiveis': {
      const r = await noticias('economia', /gasolina|diesel|combust[ií]vel|etanol|petrobras|gnv/i, 10);
      blocos = [texto('A ANP divulga os preços médios toda semana. Veja as notícias mais recentes sobre combustíveis:'), ...r.blocos]; fonte = 'G1 / ANP'; break;
    }
    case 'economia-mundial': { const r = await noticias('mundo', /econom|mercado|infla|juros|d[oó]lar|bolsa|petr[oó]leo|china|fed|eua|trump/i, 12); blocos = r.blocos; fonte = 'G1'; break; }
    default: { const r = await noticias('economia', null, 12); blocos = r.blocos; fonte = 'G1'; }
  }
  return { blocos, fonte };
}

// ---------- cripto ----------
async function cripto() {
  const r = await comCache('cripto', 2 * 60 * 1000, async () =>
    ({ l: await getJSON('https://api.coingecko.com/api/v3/coins/markets?vs_currency=brl&order=market_cap_desc&per_page=50&page=1&price_change_percentage=24h') }));
  return r.l;
}
async function handlerCripto(item) {
  if (item === 'noticias-sobre-criptomoedas') { const r = await noticias('economia', /bitcoin|cripto|ethereum|blockchain|criptomoeda/i, 10); return { ...r, fonte: 'G1' }; }
  if (item === 'tecnologia-blockchain') return { blocos: [texto('Blockchain é um registro digital compartilhado e muito difícil de alterar: cada bloco de transações é ligado ao anterior por criptografia. Isso permite transferir valor sem um intermediário central. O Bitcoin usa prova de trabalho (mineração); o Ethereum usa prova de participação (staking) e executa contratos inteligentes, base de aplicativos descentralizados.'), texto('Cuidado: criptomoedas são voláteis e golpes são comuns. Nunca compartilhe sua frase de recuperação e invista apenas o que pode perder.')], fonte: 'Conteúdo educativo' };
  const lst = await cripto();
  const linha = c => [c.market_cap_rank + 'º', c.name + ' (' + String(c.symbol).toUpperCase() + ')', brl(c.current_price), pct(c.price_change_percentage_24h), 'R$ ' + (c.market_cap / 1e9).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' bi'];
  const card = (c) => ({ rotulo: c.name + ' (' + String(c.symbol).toUpperCase() + ')', valor: brl(c.current_price), sub: pct(c.price_change_percentage_24h) + ' em 24h', cor: cor(c.price_change_percentage_24h) });
  const cols = ['#', 'Moeda', 'Preço', '24h', 'Valor de mercado'];
  let blocos;
  switch (item) {
    case 'bitcoin': blocos = [kpis([card(lst.find(c => c.id === 'bitcoin'))])]; break;
    case 'ethereum': blocos = [kpis([card(lst.find(c => c.id === 'ethereum'))])]; break;
    case 'principais-criptomoedas': blocos = [kpis(lst.slice(0, 6).map(card))]; break;
    case 'maiores-valorizacoes': blocos = [tabela(cols, lst.slice().sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h).slice(0, 10).map(linha))]; break;
    case 'maiores-quedas': blocos = [tabela(cols, lst.slice().sort((a, b) => a.price_change_percentage_24h - b.price_change_percentage_24h).slice(0, 10).map(linha))]; break;
    case 'capitalizacao-de-mercado': blocos = [kpis([{ rotulo: 'Top 50 somados', valor: 'R$ ' + (lst.reduce((s, c) => s + c.market_cap, 0) / 1e12).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + ' tri' }]), tabela(cols, lst.slice(0, 10).map(linha))]; break;
    default: blocos = [tabela(cols, lst.slice(0, 20).map(linha))];
  }
  return { blocos, fonte: 'CoinGecko' };
}

// ---------- bolsas ----------
async function yahoo(simbolo) {
  return comCache('y:' + simbolo, 2 * 60 * 1000, async () => {
    const j = await getJSON('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(simbolo) + '?interval=1d&range=5d');
    const m = j.chart.result[0].meta; const ant = m.chartPreviousClose || m.previousClose;
    return { preco: m.regularMarketPrice, ant, var: ant ? (m.regularMarketPrice - ant) / ant * 100 : null, moeda: m.currency };
  });
}
async function brapi(caminho) {
  const t = process.env.BRAPI_TOKEN;
  if (!t) throw Object.assign(new Error('BRAPI_TOKEN ausente'), { semChave: true });
  return getJSON('https://brapi.dev/api/' + caminho + (caminho.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t));
}
async function handlerBolsa(item) {
  const idx = async (rotulo, simb, moeda) => { const r = await yahoo(simb); return { rotulo, valor: fmt(r.preco, 0) + (moeda ? ' pts' : ' pts'), sub: pct(r.var), cor: cor(r.var) }; };
  const linhaAcao = a => [a.stock || a.symbol, brl(a.close || a.regularMarketPrice), pct(a.change != null ? a.change : a.regularMarketChangePercent), a.volume != null ? Number(a.volume).toLocaleString('pt-BR') : '—'];
  const semChave = () => ({ blocos: [texto('Este item será ativado assim que a chave da fonte de dados da bolsa (BRAPI_TOKEN) for configurada no servidor.')], fonte: 'brapi.dev' });
  try {
    switch (item) {
      case 'ibovespa': return { blocos: [kpis([await idx('Ibovespa', '^BVSP')])], fonte: 'Yahoo Finance' };
      case 'bolsa-americana-nyse': return { blocos: [kpis([await idx('NYSE Composite', '^NYA'), await idx('Dow Jones', '^DJI'), await idx('S&P 500', '^GSPC')])], fonte: 'Yahoo Finance' };
      case 'nasdaq': return { blocos: [kpis([await idx('Nasdaq Composite', '^IXIC'), await idx('Nasdaq 100', '^NDX')])], fonte: 'Yahoo Finance' };
      case 'acoes-em-destaque': { const j = await brapi('quote/list?sortBy=volume&sortOrder=desc&limit=10&type=stock'); return { blocos: [tabela(['Ação', 'Preço', 'Variação', 'Volume'], (j.stocks || []).map(linhaAcao))], fonte: 'brapi.dev' }; }
      case 'maiores-altas-do-dia': { const j = await brapi('quote/list?sortBy=change&sortOrder=desc&limit=10&type=stock'); return { blocos: [tabela(['Ação', 'Preço', 'Variação', 'Volume'], (j.stocks || []).map(linhaAcao))], fonte: 'brapi.dev' }; }
      case 'maiores-baixas-do-dia': { const j = await brapi('quote/list?sortBy=change&sortOrder=asc&limit=10&type=stock'); return { blocos: [tabela(['Ação', 'Preço', 'Variação', 'Volume'], (j.stocks || []).map(linhaAcao))], fonte: 'brapi.dev' }; }
      case 'fundos-imobiliarios-fiis': { const j = await brapi('quote/list?sortBy=volume&sortOrder=desc&limit=10&type=fund'); return { blocos: [tabela(['FII', 'Preço', 'Variação', 'Volume'], (j.stocks || []).map(linhaAcao))], fonte: 'brapi.dev' }; }
      case 'etfs': { const j = await brapi('quote/BOVA11,IVVB11,SMAL11,HASH11,GOLD11,DIVO11'); return { blocos: [tabela(['ETF', 'Preço', 'Variação', 'Volume'], (j.results || []).map(a => [a.symbol, brl(a.regularMarketPrice), pct(a.regularMarketChangePercent), Number(a.regularMarketVolume || 0).toLocaleString('pt-BR')]))], fonte: 'brapi.dev' }; }
      case 'dividendos': { const j = await brapi('quote/PETR4,VALE3,ITUB4,BBAS3,TAEE11,BBSE3?dividends=true'); const l = []; (j.results || []).forEach(a => ((a.dividendsData && a.dividendsData.cashDividends) || []).slice(0, 2).forEach(d => l.push([a.symbol, d.label || d.type || 'Dividendo', 'R$ ' + fmt(d.rate, 4), String(d.paymentDate || '').slice(0, 10)]))); return { blocos: [tabela(['Ativo', 'Tipo', 'Valor/ação', 'Pagamento'], l)], fonte: 'brapi.dev' }; }
      default: { const r = await noticias('economia', /resultado|balan[cç]o|lucro|trimestre|divulga/i, 10); return { blocos: [texto('Os balanços são divulgados pelas empresas ao longo do trimestre. Notícias recentes sobre resultados:'), ...r.blocos], fonte: 'G1' }; }
    }
  } catch (e) { if (e.semChave) return semChave(); throw e; }
}

// ---------- política ----------
async function handlerPolitica(item) {
  const filtros = {
    'politica-brasileira': null, 'politica-internacional': null,
    'governo-federal': /governo|lula|planalto|minist[eé]rio|presid[eê]ncia/i,
    'congresso-nacional': /congresso|c[aâ]mara|senado|deputad|senador/i,
    'camara-dos-deputados': /c[aâ]mara|deputad|lira|motta/i,
    'senado-federal': /senado|senador|alcolumbre|pacheco/i,
    'eleicoes': /elei[cç][aã]o|eleitoral|candidat|tse|urna/i,
    'decisoes-do-stf': /stf|supremo|moraes|ministro do supremo|fux|gilmar|barroso/i,
    'pesquisas-eleitorais': /pesquisa|datafolha|quaest|ipec|ibope|aprova[cç][aã]o/i
  };
  if (item === 'projetos-de-lei') {
    const j = await getJSON('https://dadosabertos.camara.leg.br/api/v2/proposicoes?siglaTipo=PL&ordem=DESC&ordenarPor=id&itens=12');
    return { blocos: [lista((j.dados || []).map(p => ({ titulo: p.siglaTipo + ' ' + p.numero + '/' + p.ano, sub: p.ementa || '', link: 'https://www.camara.leg.br/propostas-legislativas/' + p.id })), 'Sem projetos agora.')], fonte: 'Câmara dos Deputados — dados abertos' };
  }
  const r = await noticias(item === 'politica-internacional' ? 'mundo' : 'politica', filtros[item] || null, 12);
  return { ...r, fonte: 'G1' };
}

// ---------- entretenimento ----------
async function handlerEntretenimento(item) {
  const tmdb = process.env.TMDB_KEY;
  const filmes = async (caminho) => {
    const j = await getJSON('https://api.themoviedb.org/3/' + caminho + (caminho.includes('?') ? '&' : '?') + 'api_key=' + encodeURIComponent(tmdb) + '&language=pt-BR&region=BR');
    return lista((j.results || []).slice(0, 12).map(f => ({ titulo: (f.title || f.name) + (f.vote_average ? ' · ⭐ ' + fmt(f.vote_average, 1) : ''), sub: (f.overview || '').slice(0, 200), link: 'https://www.themoviedb.org/' + (f.title ? 'movie/' : 'tv/') + f.id, img: f.poster_path ? 'https://image.tmdb.org/t/p/w185' + f.poster_path : '' })), 'Sem resultados.');
  };
  switch (item) {
    case 'filmes-em-cartaz': if (tmdb) return { blocos: [await filmes('movie/now_playing')], fonte: 'TMDB' }; return noticias('cinema', null, 10);
    case 'filmes-e-series-recomendados': if (tmdb) return { blocos: [await filmes('trending/all/week')], fonte: 'TMDB' }; return noticias('cinema', /s[eé]rie|filme|recomend|estr[eé]ia/i, 10);
    case 'lancamentos-da-netflix-e-streaming': if (tmdb) return { blocos: [await filmes('tv/on_the_air')], fonte: 'TMDB' }; return noticias('popArte', /netflix|streaming|prime video|disney|max|globoplay|s[eé]rie/i, 10);
    case 'celebridades-e-famosos': return noticias('popArte', null, 12);
    case 'musica-e-lancamentos': {
      const j = await comCache('itunes-songs', 60 * 60 * 1000, async () => getJSON('https://rss.applemarketingtools.com/api/v2/br/music/most-played/15/songs.json'));
      return { blocos: [lista((j.feed.results || []).map((m, i) => ({ titulo: (i + 1) + '. ' + m.name, sub: m.artistName, link: m.url, img: (m.artworkUrl100 || '') })), 'Sem dados.')], fonte: 'Apple Music — mais tocadas no Brasil' };
    }
    case 'clipes-musicais': {
      const j = await comCache('itunes-videos', 60 * 60 * 1000, async () => getJSON('https://rss.applemarketingtools.com/api/v2/br/music-videos/top/15/music-videos.json'));
      return { blocos: [lista((j.feed.results || []).map((m, i) => ({ titulo: (i + 1) + '. ' + m.name, sub: m.artistName, link: m.url, img: (m.artworkUrl100 || '') })), 'Sem dados.')], fonte: 'Apple Music — clipes em alta' };
    }
    case 'programacao-de-tv': return noticias('popArte', /tv|novela|programa|reality|bbb|s[eé]rie|globo|record|sbt/i, 10);
    case 'eventos-e-shows': return noticias('musica', /show|festival|turn[eê]|ingresso|tour/i, 10);
    case 'curiosidades-do-mundo-artistico': return noticias('popArte', null, 12);
    default: return null; // nostalgia → IA
  }
}

// ---------- IA (horóscopo, nostalgia, numerologia, mapa astral) ----------
const SIGNOS = ['aries', 'touro', 'gemeos', 'cancer', 'leao', 'virgem', 'libra', 'escorpiao', 'sagitario', 'capricornio', 'aquario', 'peixes'];
const NOME_SIGNO = { aries: 'Áries', touro: 'Touro', gemeos: 'Gêmeos', cancer: 'Câncer', leao: 'Leão', virgem: 'Virgem', libra: 'Libra', escorpiao: 'Escorpião', sagitario: 'Sagitário', capricornio: 'Capricórnio', aquario: 'Aquário', peixes: 'Peixes' };
const hojeBR = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
async function ia(prompt, maxTokens = 500) {
  // Prefere a Groq (grátis, compatível com OpenAI); se não houver chave, usa a Anthropic.
  const g = process.env.GROQ_API_KEY;
  if (g) {
    const j = await getJSON('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + g, 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile', max_tokens: maxTokens, temperature: 0.8, messages: [{ role: 'user', content: prompt }] })
    }, 30000);
    return String(((j.choices || [])[0] || {}).message ? j.choices[0].message.content : '').trim();
  }
  const k = process.env.ANTHROPIC_API_KEY;
  if (!k) throw Object.assign(new Error('chave de IA ausente'), { semChave: true });
  const j = await getJSON('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': k, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.IA_MODEL || 'claude-haiku-4-5', max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] })
  }, 30000);
  return (j.content || []).map(c => c.text || '').join('').trim();
}
async function handlerIA(secao, item, q) {
  const signo = SIGNOS.includes(slug(q.signo)) ? slug(q.signo) : '';
  const signo2 = SIGNOS.includes(slug(q.signo2)) ? slug(q.signo2) : '';
  const hoje = hojeBR();
  const regras = ' Escreva em português do Brasil, tom acolhedor e positivo, sem prometer resultados nem dar conselhos médicos, financeiros ou jurídicos. Sem markdown, no máximo 120 palavras. Entretenimento apenas.';
  const semChave = { blocos: [texto('Este item será ativado assim que a chave de IA for configurada no servidor.')], fonte: 'IA' };
  try {
    if (secao === 'horoscopo') {
      const periodos = { 'horoscopo-do-dia': ['do dia ' + hoje, hoje], 'horoscopo-semanal': ['da semana que inclui ' + hoje, hoje.slice(0, 8) + 'w' + Math.floor(new Date(hoje).getTime() / 6048e5)], 'horoscopo-mensal': ['do mês ' + hoje.slice(0, 7), hoje.slice(0, 7)] };
      const temas = { 'amor-e-relacionamentos': 'amor e relacionamentos', 'trabalho-e-carreira': 'trabalho e carreira', 'dinheiro-e-prosperidade': 'dinheiro e prosperidade (sem recomendar investimentos)' };
      if (periodos[item] || temas[item]) {
        if (!signo) return { blocos: [texto('Escolha seu signo acima.')], fonte: 'IA', pedeSigno: true };
        const [desc, chaveP] = periodos[item] || ['do dia ' + hoje, hoje];
        const t = await comCache('ia:h:' + item + ':' + signo + ':' + chaveP, 24 * 3600 * 1000, async () => ({ blocos: [texto(await ia('Escreva o horóscopo ' + desc + (temas[item] ? ' focado em ' + temas[item] : '') + ' para o signo de ' + NOME_SIGNO[signo] + '.' + regras))], fonte: 'Texto gerado por IA, para entretenimento' }));
        return { ...t, pedeSigno: true };
      }
      if (item === 'signos-e-personalidades') {
        if (!signo) return { blocos: [texto('Escolha seu signo acima.')], fonte: 'IA', pedeSigno: true };
        const t = await comCache('ia:p:' + signo, 30 * 24 * 3600 * 1000, async () => ({ blocos: [texto(await ia('Descreva as características de personalidade do signo de ' + NOME_SIGNO[signo] + ': pontos fortes, desafios e elemento.' + regras))], fonte: 'Texto gerado por IA, para entretenimento' }));
        return { ...t, pedeSigno: true };
      }
      if (item === 'compatibilidade-entre-signos') {
        if (!signo || !signo2) return { blocos: [texto('Escolha os dois signos acima.')], fonte: 'IA', pedeSigno: true, pedeSigno2: true };
        const par = [signo, signo2].sort().join('+');
        const t = await comCache('ia:c:' + par, 30 * 24 * 3600 * 1000, async () => ({ blocos: [texto(await ia('Explique a compatibilidade entre ' + NOME_SIGNO[signo] + ' e ' + NOME_SIGNO[signo2] + ' no amor e na amizade, com pontos de harmonia e de atenção.' + regras))], fonte: 'Texto gerado por IA, para entretenimento' }));
        return { ...t, pedeSigno: true, pedeSigno2: true };
      }
      if (item === 'numerologia' || item === 'mapa-astral') return { blocos: [], fonte: 'cliente', calculadora: item };
    }
    if (secao === 'entretenimento' && item === 'nostalgia-anos-80-e-90') {
      return await comCache('ia:nost:' + hoje, 24 * 3600 * 1000, async () => ({ blocos: [texto(await ia('Conte uma curiosidade nostálgica do Brasil ou do mundo dos anos 80 ou 90 (música, TV, brinquedos, cinema ou games), de forma envolvente.' + regras))], fonte: 'Texto gerado por IA, para entretenimento' }));
    }
  } catch (e) { if (e.semChave) return semChave; throw e; }
  return null;
}

// ---------- notícias ----------
async function handlerNoticias(item) {
  const m = {
    'ultimas-noticias': ['geral'], 'brasil': ['brasil'], 'mundo': ['mundo'], 'tecnologia-e-inteligencia-artificial': ['tecnologia'],
    'ciencia-e-descobertas': ['ciencia', /ci[eê]ncia|descoberta|pesquisa|estudo|cientista|espa[cç]o|nasa/i], 'saude-e-bem-estar': ['bemEstar'],
    'esportes': ['esportes'], 'negocios-e-empreendedorismo': ['negocios'], 'educacao': ['educacao'], 'meio-ambiente': ['meioambiente'],
    'curiosidades': ['geral', /curios|descubra|veja|por que|origem|hist[oó]ria/i], 'noticias-de-minas-gerais': ['minas']
  }[item] || ['geral'];
  const r = await noticias(m[0], m[1] || null, 14);
  return { ...r, fonte: 'G1 / Globo' };
}

// ---------- roteador ----------
const TTL = { noticias: 5 * 60 * 1000, politica: 5 * 60 * 1000, entretenimento: 15 * 60 * 1000, economia: 5 * 60 * 1000, 'moedas-virtuais': 2 * 60 * 1000, 'bolsas-de-valores': 2 * 60 * 1000, tempo: 10 * 60 * 1000, previsao: 10 * 60 * 1000, alertas: 10 * 60 * 1000, horoscopo: 60 * 1000 };

async function resolver(secao, item, q) {
  const k = secao + '/' + item;
  let r = null;
  if (secao === 'horoscopo' || (secao === 'entretenimento' && item === 'nostalgia-anos-80-e-90')) r = await handlerIA(secao, item, q);
  else if (secao === 'tempo') r = await handlerTempo(item, q);
  else if (secao === 'previsao') r = await handlerPrevisao(item, q);
  else if (secao === 'alertas') r = await handlerAlertas(item, q);
  else if (secao === 'economia') r = await handlerEconomia(item, q);
  else if (secao === 'moedas-virtuais') r = await handlerCripto(item);
  else if (secao === 'bolsas-de-valores') r = await handlerBolsa(item);
  else if (secao === 'politica') r = await handlerPolitica(item);
  else if (secao === 'entretenimento') r = await handlerEntretenimento(item);
  else if (secao === 'noticias') r = await handlerNoticias(item);
  if (!r) { const e = new Error('Item não encontrado: ' + k); e.status = 404; throw e; }
  return r;
}

module.exports = function montarFeeds(app, rateLimit, porteiro) {
  porteiro = porteiro || ((req, res, next) => next());
  const limite = rateLimit({ windowMs: 60 * 1000, max: parseInt(process.env.FEED_LIMIT || '90', 10), standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas consultas. Aguarde um instante.' } });
  const limiteCidades = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { erro: 'Muitas buscas. Aguarde um instante.' } });

  app.get('/cidades', porteiro, limiteCidades, async (req, res) => {
    const nome = String(req.query.q || '').trim().slice(0, 60);
    if (nome.length < 2) return res.json({ cidades: [] });
    try {
      const j = await comCache('geo:' + slug(nome), 24 * 3600 * 1000, async () => ({ j: await getJSON('https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(nome) + '&count=6&language=pt&countryCode=BR') }));
      res.json({ cidades: ((j.j && j.j.results) || []).map(c => ({ nome: c.name, estado: c.admin1 || '', lat: c.latitude, lon: c.longitude })) });
    } catch (e) { res.status(502).json({ erro: 'Não foi possível buscar a cidade agora.' }); }
  });

  app.get('/feed/:secao/:item', porteiro, limite, async (req, res) => {
    if (estourou('pedidos')) return res.status(503).json({ erro: 'O menu está com muitos acessos hoje. Tente novamente mais tarde.' });
    contar('pedidos');
    const secao = slug(req.params.secao), item = slug(req.params.item);
    const q = req.query || {};
    const chave = ['feed', secao, item, q.lat, q.lon, q.signo, q.signo2, q.uf].join('|');
    const ttl = TTL[secao] || 5 * 60 * 1000;
    try {
      const r = await comCache(chave, ttl, () => resolver(secao, item, q));
      res.set('Cache-Control', 'public, max-age=60');
      res.json(r);
    } catch (e) {
      const status = e.status || 502;
      if (status !== 404) console.error('[feed]', secao, item, e.message);
      res.status(status).json({ erro: status === 404 ? 'Item não encontrado.' : 'Não foi possível atualizar agora. Tente novamente em instantes.' });
    }
  });
};
async function iaChat(system, msgs, maxTokens = 450) {
  const g = process.env.GROQ_API_KEY;
  if (g) {
    const j = await getJSON('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + g, 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile', max_tokens: maxTokens, temperature: 0.3, messages: [{ role: 'system', content: system }].concat(msgs) })
    }, 30000);
    return String(((j.choices || [])[0] || {}).message ? j.choices[0].message.content : '').trim();
  }
  const k = process.env.ANTHROPIC_API_KEY;
  if (!k) throw Object.assign(new Error('chave de IA ausente'), { semChave: true });
  const j = await getJSON('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': k, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.IA_MODEL || 'claude-haiku-4-5', max_tokens: maxTokens, system, messages: msgs })
  }, 30000);
  return (j.content || []).map(c => c.text || '').join('').trim();
}
module.exports._iaChat = iaChat;
module.exports._slug = slug;
module.exports._parseRSS = parseRSS;
