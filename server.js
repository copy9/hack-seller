'use strict';
/* Hack Seller · servidor local
   - Serve a plataforma em http://localhost:3300
   - Cérebro: Google Gemini (chave salva só neste computador, em config.json)
   - Voz: Thalita (Microsoft, a mesma da live), gera MP3 em /audios
   - Planilha: lê a planilha de respostas pelo App da Web do Apps Script (link privado com token)
   Sem dependências: precisa só do Node.js 18 ou mais novo. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORTA = Number(process.env.PORT) || 3300;
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const DIR = __dirname;
const PUB = DIR; // só o index.html da raiz é servido (ver rota no fim)
// Dados (chaves, usuários, áudios) ficam fora da pasta do código, para não sumirem a cada deploy.
const DADOS = process.env.DATA_DIR || (process.env.PORT ? path.join(require('os').homedir(), 'hackseller-dados') : DIR);
const AUD = path.join(DADOS, 'audios');
const CFG = path.join(DADOS, 'config.json');
const USR = path.join(DADOS, 'usuarios.json');
fs.mkdirSync(AUD, { recursive: true });

let MsEdgeTTS = null, OUTPUT_FORMAT = null;
try { ({ MsEdgeTTS, OUTPUT_FORMAT } = require('./voz-edge.js')); }
catch (e) { console.log('  Voz indisponível (falta voz-edge.js):', e.message); }

const PADRAO = { geminiChave: '', geminiModelo: '', voz: 'thalita', vozVelocidade: 1 };
let config = { ...PADRAO };
try { config = { ...PADRAO, ...JSON.parse(fs.readFileSync(CFG, 'utf8')) }; } catch {}
if (process.env.GEMINI_API_KEY) config.geminiChave = process.env.GEMINI_API_KEY;
const salvar = () => fs.writeFileSync(CFG, JSON.stringify(config, null, 2));

/* ---------------- Login (usuários no servidor, senha com scrypt) ---------------- */
let usuarios = [];
try { usuarios = JSON.parse(fs.readFileSync(USR, 'utf8')); } catch {}
const salvarUsuarios = () => fs.writeFileSync(USR, JSON.stringify(usuarios, null, 2));
const hashSenha = (senha, sal) => crypto.scryptSync(String(senha), sal, 64).toString('hex');
const sessoes = new Map(); // token -> { email, nome, expira }
const tentativas = new Map(); // ip -> { n, ate }
const DIA = 86400000;
function cookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
function sessao(req) { const t = cookies(req).hs_sessao; const s = t && sessoes.get(t); if (!s) return null; if (s.expira < Date.now()) { sessoes.delete(t); return null; } return s; }
function abrirSessao(req, res, u) {
  const t = crypto.randomBytes(32).toString('hex');
  sessoes.set(t, { email: u.email, nome: u.nome, expira: Date.now() + 30 * DIA });
  const seguro = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  res.setHeader('Set-Cookie', `hs_sessao=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${seguro}`);
}
function limite(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const t = tentativas.get(ip) || { n: 0, ate: 0 };
  if (t.ate > Date.now()) { const e = new Error('Muitas tentativas. Espere alguns minutos.'); e.status = 429; throw e; }
  return { erro() { t.n++; if (t.n >= 5) { t.n = 0; t.ate = Date.now() + 10 * 60000; } tentativas.set(ip, t); }, ok() { tentativas.delete(ip); } };
}
const validoEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || ''));

const VOZES = {
  thalita: 'pt-BR-ThalitaMultilingualNeural',
  francisca: 'pt-BR-FranciscaNeural',
  antonio: 'pt-BR-AntonioNeural',
};

/* ---------------- Gemini ---------------- */
let modeloAuto = '';
async function gemini(rota, corpo, metodo = 'POST') {
  if (!config.geminiChave) { const e = new Error('Cole a chave do Gemini em Agente IA > Cérebro e voz.'); e.status = 400; throw e; }
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/' + rota, {
    method: metodo,
    headers: { 'content-type': 'application/json', 'x-goog-api-key': config.geminiChave },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    let m = j.error?.message || 'HTTP ' + r.status;
    if (r.status === 400 && /api key/i.test(m)) m = 'Chave do Gemini inválida. Confira e cole de novo.';
    if (r.status === 429) m = 'Limite do Gemini atingido. Espere um pouco ou use um plano pago.';
    const e = new Error(m); e.status = r.status; throw e;
  }
  return j;
}
async function modelo() {
  if (config.geminiModelo) return config.geminiModelo;
  if (modeloAuto) return modeloAuto;
  const j = await gemini('models?pageSize=200', null, 'GET');
  const nomes = (j.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''));
  const flash = nomes.filter(n => /^gemini-\d+(\.\d+)?-flash$/.test(n))
    .sort((a, b) => parseFloat(b.split('-')[1]) - parseFloat(a.split('-')[1]));
  modeloAuto = flash[0]
    || nomes.find(n => /flash/.test(n) && !/lite|tts|image|live|audio|preview|exp/.test(n))
    || nomes.find(n => /flash/.test(n))
    || 'gemini-2.5-flash';
  return modeloAuto;
}
function sistema(p) {
  const a = p.agente || {};
  const kb = (p.kb || []).map(k => `- ${k.intencao}: ${k.resposta}`).join('\n');
  return `Você é ${a.nome || 'Lia'}, consultora de vendas de consórcio da ${a.empresa || 'empresa'}, conversando com um cliente pelo WhatsApp.
Tom: ${a.tom || 'consultivo e próximo'}.
Objetivo: entender o que o cliente quer, tirar as dúvidas, mostrar uma simulação que caiba no bolso dele e levá-lo a fechar a proposta com a equipe.

Como escrever:
- Português do Brasil, como uma pessoa real no WhatsApp: de 1 a 3 frases curtas.
- Sem markdown, sem listas, sem asteriscos, sem emojis em excesso (no máximo um, e só às vezes).
- Faça no máximo uma pergunta por mensagem.
- Use os dados do cliente abaixo e não pergunte de novo o que ele já respondeu no formulário.
- Nunca peça nem mencione CPF.

Regras da empresa: ${a.regras || ''}
- Nunca prometa contemplação em data certa.
- Não invente taxas, prazos ou condições que não estejam aqui. Se não souber, diga que vai confirmar com a equipe.

Quando passar para um humano: ${a.transfer || 'quando o cliente pedir'}. Nesse caso, avise que vai chamar um consultor e termine a mensagem com a marca [TRANSFERIR].

Dados do cliente: ${p.resumo || 'sem dados'}
Etapa no funil: ${p.etapa || 'não informada'}

Base de respostas da empresa (use o conteúdo, com as suas palavras):
${kb}`;
}
function conversa(hist) {
  const c = [];
  for (const [de, txt] of hist || []) {
    if (!txt || de === 'sys') continue;
    const role = de === 'cli' ? 'user' : 'model';
    const ult = c[c.length - 1];
    if (ult && ult.role === role) ult.parts[0].text += '\n' + txt;
    else c.push({ role, parts: [{ text: String(txt) }] });
  }
  if (!c.length || c[0].role !== 'user') c.unshift({ role: 'user', parts: [{ text: '(O cliente abriu a conversa.)' }] });
  if (c[c.length - 1].role !== 'user') c.push({ role: 'user', parts: [{ text: '(O cliente ainda não respondeu. Escreva a próxima mensagem para retomar a conversa.)' }] });
  return c;
}
async function responder(p) {
  const m = await modelo();
  const j = await gemini(`models/${m}:generateContent`, {
    systemInstruction: { parts: [{ text: sistema(p) }] },
    contents: conversa(p.historico),
    generationConfig: { temperature: 0.7, maxOutputTokens: 1024 },
  });
  const cand = j.candidates?.[0];
  let texto = (cand?.content?.parts || []).filter(x => x.text && !x.thought).map(x => x.text).join('').trim();
  if (!texto) throw new Error(cand?.finishReason === 'SAFETY' ? 'O Gemini bloqueou a resposta por segurança.' : 'O Gemini não devolveu texto.');
  const transferir = /\[TRANSFERIR\]/i.test(texto);
  texto = texto.replace(/\[TRANSFERIR\]/gi, '').replace(/\*\*?/g, '').trim();
  return { texto, transferir, modelo: m };
}

/* ---------------- Voz (Thalita) ---------------- */
const escXml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
function sintetizar(texto, voz, rate) {
  return new Promise(async (ok, falha) => {
    try {
      const tts = new MsEdgeTTS({ connectionTimeoutMs: 8000, synthesisTimeoutMs: 20000 });
      await tts.setMetadata(voz, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(escXml(texto), { rate });
      const partes = [];
      audioStream.on('data', d => partes.push(d));
      audioStream.on('error', e => { try { tts.close(); } catch {} falha(e); });
      audioStream.on('close', () => { try { tts.close(); } catch {} ok(Buffer.concat(partes)); });
    } catch (e) { falha(e); }
  });
}
async function gerarAudio(texto, vozChave, rate) {
  if (!MsEdgeTTS) throw new Error('Módulo de voz não encontrado (voz-edge.js).');
  texto = String(texto || '').slice(0, 1500).trim();
  if (!texto) throw new Error('Texto vazio.');
  rate = Math.max(0.5, Math.min(2, Number(rate) || 1));
  let voz = VOZES[vozChave] || VOZES[config.voz] || VOZES.thalita, audio;
  try { audio = await sintetizar(texto, voz, rate); if (!audio.length) throw new Error('vazio'); }
  catch { voz = VOZES.francisca; audio = await sintetizar(texto, voz, rate); }
  if (!audio.length) throw new Error('A voz não gerou áudio. Confira a internet.');
  const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  fs.writeFileSync(path.join(AUD, id + '.mp3'), audio);
  return { url: '/audios/' + id + '.mp3', voz };
}

/* ---------------- Planilha (Apps Script) ---------------- */
async function lerPlanilha(url, token, aba) {
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(String(url || '')))
    throw new Error('Use o URL do app da Web do Apps Script (script.google.com/macros/s/…/exec).');
  const u = new URL(url);
  u.searchParams.set('token', token || '');
  if (aba) u.searchParams.set('aba', aba);
  const r = await fetch(u, { redirect: 'follow' });
  const t = await r.text();
  let j;
  try { j = JSON.parse(t); }
  catch { throw new Error(/<html/i.test(t) ? 'O Google devolveu uma página em vez dos dados. Confira se a implantação está como "Qualquer pessoa" e se o link termina em /exec.' : 'Resposta inválida da planilha.'); }
  if (j.erro) throw new Error(j.erro);
  return j;
}

/* ---------------- HTTP ---------------- */
const status = () => ({
  local: true,
  logado: true,
  gemini: !!config.geminiChave,
  modelo: config.geminiModelo || modeloAuto || '',
  modeloFixo: config.geminiModelo || '',
  voz: !!MsEdgeTTS,
  vozNome: config.voz,
  vozVelocidade: config.vozVelocidade,
});
const TIPOS = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.mp3': 'audio/mpeg', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
function json(res, cod, obj) { res.writeHead(cod, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }
function corpo(req) {
  return new Promise((ok, falha) => {
    let t = '';
    req.on('data', d => { t += d; if (t.length > 2e6) { falha(new Error('Requisição grande demais.')); req.destroy(); } });
    req.on('end', () => { try { ok(t ? JSON.parse(t) : {}); } catch { falha(new Error('JSON inválido.')); } });
  });
}
function arquivo(res, raiz, rel) {
  const alvo = path.normalize(path.join(raiz, rel));
  if (!alvo.startsWith(raiz)) return json(res, 403, { erro: 'Proibido.' });
  fs.readFile(alvo, (e, dados) => {
    if (e) return json(res, 404, { erro: 'Não encontrado.' });
    res.writeHead(200, { 'content-type': TIPOS[path.extname(alvo)] || 'application/octet-stream' });
    res.end(dados);
  });
}

const rotasPublicas = {
  'GET /api/status': async (b, req) => { const s = sessao(req); return s ? { ...status(), usuario: { nome: s.nome, email: s.email } } : { local: true, logado: false, temUsuario: usuarios.length > 0, precisaCodigo: !!process.env.SETUP_CODE }; },
  'POST /api/auth/criar': async (b, req, res) => {
    if (usuarios.length) { const e = new Error('O administrador já foi criado. Faça login.'); e.status = 403; throw e; }
    const lc = limite(req);
    if (process.env.SETUP_CODE && String(b.codigo || '').trim() !== process.env.SETUP_CODE) { lc.erro(); const e = new Error('Código de primeiro acesso inválido.'); e.status = 403; throw e; }
    const nome = String(b.nome || '').trim(), email = String(b.email || '').trim().toLowerCase(), senha = String(b.senha || '');
    if (!nome || !validoEmail(email)) { const e = new Error('Preencha nome e um e-mail válido.'); e.status = 400; throw e; }
    if (senha.length < 8) { const e = new Error('A senha precisa ter pelo menos 8 caracteres.'); e.status = 400; throw e; }
    const sal = crypto.randomBytes(16).toString('hex');
    const u = { nome, email, sal, hash: hashSenha(senha, sal), papel: 'admin', criado: new Date().toISOString() };
    usuarios.push(u); salvarUsuarios(); abrirSessao(req, res, u);
    return { ok: true, usuario: { nome, email } };
  },
  'POST /api/auth/entrar': async (b, req, res) => {
    const l = limite(req);
    const email = String(b.email || '').trim().toLowerCase();
    const u = usuarios.find(x => x.email === email);
    const ok = u && crypto.timingSafeEqual(Buffer.from(hashSenha(b.senha || '', u.sal), 'hex'), Buffer.from(u.hash, 'hex'));
    if (!ok) { l.erro(); const e = new Error('E-mail ou senha inválidos.'); e.status = 401; throw e; }
    l.ok(); abrirSessao(req, res, u);
    return { ok: true, usuario: { nome: u.nome, email: u.email } };
  },
  'POST /api/auth/sair': async (b, req, res) => {
    const t = cookies(req).hs_sessao; if (t) sessoes.delete(t);
    res.setHeader('Set-Cookie', 'hs_sessao=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return { ok: true };
  },
};
const rotas = {
  'POST /api/config': async b => {
    if (typeof b.geminiChave === 'string' && b.geminiChave.trim()) { config.geminiChave = b.geminiChave.trim(); modeloAuto = ''; }
    if (b.geminiChave === null) config.geminiChave = '';
    if (typeof b.geminiModelo === 'string') { config.geminiModelo = b.geminiModelo.trim(); modeloAuto = ''; }
    if (b.voz && VOZES[b.voz]) config.voz = b.voz;
    if (b.vozVelocidade) config.vozVelocidade = Math.max(0.5, Math.min(2, Number(b.vozVelocidade) || 1));
    salvar();
    return status();
  },
  'POST /api/ia/testar': async b => responder({
    agente: b.agente,
    resumo: 'Carlos, de Santos, quer comprar um Onix. Tem R$ 10.000 de entrada e quer parcela de cerca de R$ 900. Diz estar com o nome limpo.',
    historico: [['cli', 'Oi, vi o anúncio. Quanto fica a parcela?']],
  }),
  'POST /api/ia/responder': async b => responder(b),
  'POST /api/voz': async b => gerarAudio(b.texto, b.voz, b.rate),
  'POST /api/planilha': async b => lerPlanilha(b.url, b.token, b.aba),
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const chave = req.method + ' ' + url.pathname;
  const publica = rotasPublicas[chave], rota = rotas[chave];
  if (publica || rota) {
    try {
      if (rota && !sessao(req)) return json(res, 401, { erro: 'Faça login de novo.' });
      json(res, 200, await (publica || rota)(req.method === 'POST' ? await corpo(req) : {}, req, res));
    }
    catch (e) { console.log('  Erro em', url.pathname + ':', e.message); json(res, e.status && e.status < 500 ? e.status : 502, { erro: e.message }); }
    return;
  }
  if (url.pathname.startsWith('/audios/')) { if (!sessao(req)) return json(res, 401, { erro: 'Faça login.' }); return arquivo(res, AUD, decodeURIComponent(url.pathname.slice(8))); }
  if (url.pathname === '/' || url.pathname === '/index.html') return arquivo(res, PUB, 'index.html');
  return json(res, 404, { erro: 'Não encontrado.' });
}).listen(PORTA, HOST, () => {
  console.log('');
  console.log('  Hack Seller rodando em http://' + (HOST === '0.0.0.0' ? 'localhost' : HOST) + ':' + PORTA);
  console.log('  Gemini: ' + (config.geminiChave ? 'chave salva' : 'sem chave (configure em Agente IA > Cérebro e voz)'));
  console.log('  Voz: ' + (MsEdgeTTS ? 'Thalita pronta' : 'indisponível'));
  console.log('');
  console.log('  Fechar esta janela desliga a plataforma.');
});
