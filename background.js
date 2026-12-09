/**
 * background.js — BU UFSC Renovação v1.3
 *
 * Novidades v1.3:
 *   - Cada etapa espera o estado real da página (sem tempos fixos)
 *   - Novas tentativas automáticas de login e de carregar a renovação
 *   - Lê o resultado do Pergamum após "Gravar" antes de fechar a aba
 *   - Em caso de erro, a aba fica aberta para conferência
 *   - Notificação com o resultado e histórico também das falhas
 *
 * v1.2:
 *   - Agendamento com alarme (chrome.alarms)
 *   - Notificação no dia com botão "Renovar agora"
 *   - Histórico das últimas renovações
 */

const BASE_URL      = 'https://pergamum.ufsc.br';
const LOGIN_URL     = `${BASE_URL}/login?redirect=/meupergamum`;
const RENOVACAO_URL = `${BASE_URL}/meupergamum/renovacao`;
const ALARM_NAME    = 'bu-renovacao-alarm';
const DEFAULT_DAYS  = 10;
const MSG_ACESSO_BLOQUEADO =
  'Acesso ao Pergamum bloqueado (erro 403). A UFSC restringiu temporariamente o acesso ' +
  'à rede da UFSC. Conecte-se à VPN UFSC e tente novamente.';

// Tempos de espera (ms)
const POLL_MS              = 500;
const TIMEOUT_PAGINA       = 30000;  // página carregar e o React desenhar o conteúdo
const TIMEOUT_LOGIN        = 20000;  // resposta após clicar em "Acessar"
const TIMEOUT_GRAVAR       = 10000;  // botão "Gravar" habilitar após marcar os livros
const TIMEOUT_RESULTADO    = 60000;  // janela "Resultado" após clicar em "Gravar"
const ESPERA_LISTA_VAZIA   = 4000;   // confirma que a lista está mesmo vazia
const MAX_TENTATIVAS_LOGIN = 3;
const MAX_TENTATIVAS_PAG   = 3;

// ── Boot: restaura alarme ao reiniciar o service worker ───────
chrome.runtime.onStartup.addListener(restoreAlarmIfNeeded);
chrome.runtime.onInstalled.addListener(restoreAlarmIfNeeded);

async function restoreAlarmIfNeeded() {
  const { bu_schedule } = await chrome.storage.local.get('bu_schedule');
  if (bu_schedule?.active && bu_schedule?.nextRenovacao) {
    await scheduleAlarm(bu_schedule.nextRenovacao);
  }
}

// ── Listener de mensagens do popup ────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'startRenovacao') {
    // O popup costuma fechar quando a aba do Pergamum abre, então o resultado também vai por notificação
    runRenovacao(msg.username, msg.password)
      .catch(err => ({ success: false, message: err.message }))
      .then(result => { notificarResultado(result); sendResponse(result); });
    return true;
  }
  if (msg.action === 'saveSchedule') {
    saveSchedule(msg.intervalDays)
      .then(result => sendResponse(result))
      .catch(err   => sendResponse({ success: false, message: err.message }));
    return true;
  }
  if (msg.action === 'cancelSchedule') {
    cancelSchedule()
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, message: err.message }));
    return true;
  }
  if (msg.action === 'getSchedule') {
    chrome.storage.local.get(['bu_schedule', 'bu_history'], (data) => {
      sendResponse({ schedule: data.bu_schedule || null, history: data.bu_history || [] });
    });
    return true;
  }
});

// ── Alarme disparado ──────────────────────────────────────────
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;

  // Envia notificação com botão
  chrome.notifications.create('bu-renovar', {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: '📚 BU UFSC — Renovação',
    message: 'Hoje é o dia de renovar seus empréstimos!',
    buttons: [{ title: 'Renovar agora' }],
    requireInteraction: true,
    priority: 2
  });
});

// Clique no botão da notificação
chrome.notifications.onButtonClicked.addListener(async (notifId, btnIdx) => {
  if (notifId !== 'bu-renovar' || btnIdx !== 0) return;
  chrome.notifications.clear('bu-renovar');

  // Pega credenciais salvas e renova
  const data = await chrome.storage.local.get(['bu_username', 'bu_password', 'bu_save']);
  if (!data.bu_save || !data.bu_username || !data.bu_password) {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'BU UFSC — Ação necessária',
      message: 'Abra a extensão, informe suas credenciais e clique em Renovar.',
    });
    return;
  }

  const result = await runRenovacao(data.bu_username, data.bu_password)
    .catch(e => ({ success: false, message: e.message }));
  notificarResultado(result);
});

function notificarResultado(result) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'BU UFSC — ' + (result.success ? 'Renovação concluída' : 'Renovação não concluída'),
    message: result.message || '',
  });
}

// ── Agendamento ───────────────────────────────────────────────
async function saveSchedule(intervalDays) {
  const nextRenovacao = Date.now() + intervalDays * 24 * 60 * 60 * 1000;
  const schedule = { active: true, intervalDays, nextRenovacao };
  await chrome.storage.local.set({ bu_schedule: schedule });
  await scheduleAlarm(nextRenovacao);
  return { success: true, schedule };
}

async function cancelSchedule() {
  await chrome.alarms.clear(ALARM_NAME);
  const { bu_schedule } = await chrome.storage.local.get('bu_schedule');
  if (bu_schedule) {
    bu_schedule.active = false;
    await chrome.storage.local.set({ bu_schedule });
  }
}

async function scheduleAlarm(timestamp) {
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, { when: timestamp });
}

// Reagenda após renovação bem-sucedida
async function rescheduleAfterRenovacao() {
  const { bu_schedule } = await chrome.storage.local.get('bu_schedule');
  if (!bu_schedule?.active) return;
  const nextRenovacao = Date.now() + bu_schedule.intervalDays * 24 * 60 * 60 * 1000;
  bu_schedule.nextRenovacao = nextRenovacao;
  await chrome.storage.local.set({ bu_schedule });
  await scheduleAlarm(nextRenovacao);
}

// ── Histórico ─────────────────────────────────────────────────
async function addToHistory(entry) {
  const { bu_history } = await chrome.storage.local.get('bu_history');
  const history = bu_history || [];
  history.unshift(entry);
  if (history.length > 10) history.pop(); // guarda últimas 10
  await chrome.storage.local.set({ bu_history: history });
}

// ── Orquestrador principal ────────────────────────────────────
let renovacaoEmAndamento = null;

// Evita duas renovações simultâneas (ex.: popup + notificação) disputando a mesma aba
function runRenovacao(username, password) {
  if (!renovacaoEmAndamento) {
    renovacaoEmAndamento = executarRenovacao(username, password)
      .finally(() => { renovacaoEmAndamento = null; });
  }
  return renovacaoEmAndamento;
}

async function executarRenovacao(username, password) {
  notifyPopup('Verificando acesso ao Pergamum…');
  await checkAcessoPergamum();

  notifyPopup('Abrindo sistema da biblioteca…');
  const tab = await createTab(LOGIN_URL);

  let resultado;
  try {
    await garantirLogin(tab.id, username, password);
    resultado = await renovarTodos(tab.id, username, password);
  } catch (e) {
    // Mantém a aba aberta para o usuário ver onde parou e concluir manualmente
    const message = e.tabFechada ? e.message : `${e.message} A aba do Pergamum ficou aberta para conferência.`;
    await addToHistory({ date: new Date().toISOString(), message, success: false });
    return { success: false, message };
  }

  await closeTab(tab.id);
  await addToHistory({ date: new Date().toISOString(), message: resultado.message, success: resultado.success });
  await rescheduleAfterRenovacao();
  return resultado;
}

// Desde 22/10/2026 a UFSC bloqueia (HTTP 403) o Pergamum fora da rede da UFSC/VPN
async function checkAcessoPergamum() {
  let res;
  try {
    res = await fetch(LOGIN_URL, { cache: 'no-store' });
  } catch (e) {
    throw new Error('Não foi possível conectar ao Pergamum. Verifique sua conexão com a internet.');
  }
  if (res.status === 403) throw new Error(MSG_ACESSO_BLOQUEADO);
}

async function garantirLogin(tabId, username, password) {
  notifyPopup('Carregando página de login…');
  let estado = await waitForPage(tabId, s => s.blocked || s.loginForm || logado(s), TIMEOUT_PAGINA);
  if (estado.blocked) throw new Error(MSG_ACESSO_BLOQUEADO);

  for (let tentativa = 1; !logado(estado); tentativa++) {
    if (tentativa > MAX_TENTATIVAS_LOGIN) {
      throw new Error(`Não foi possível entrar no Pergamum após ${MAX_TENTATIVAS_LOGIN} tentativas.`);
    }
    if (tentativa > 1) notifyPopup(`Tentando entrar novamente (${tentativa}/${MAX_TENTATIVAS_LOGIN})…`);

    if (!estado.loginForm) {
      // A página pode ter recarregado; volta ao formulário de login
      await navigateTab(tabId, LOGIN_URL);
      estado = await waitForPage(tabId, s => s.blocked || s.loginForm || logado(s), TIMEOUT_PAGINA);
      if (estado.blocked) throw new Error(MSG_ACESSO_BLOQUEADO);
      if (logado(estado)) break;
      if (!estado.loginForm) continue;
    }

    notifyPopup('Preenchendo credenciais…');
    const toastsAntes = estado.toasts || [];
    const login = await executeInTab(tabId, doLogin, [username, password]).catch(() => null);
    if (!login?.ok) {
      estado = await waitForPage(tabId, s => s.loginForm || logado(s), POLL_MS * 4);
      continue;
    }

    notifyPopup('Aguardando autenticação…');
    estado = await waitForPage(
      tabId,
      s => s.blocked || logado(s) || (s.loginForm && toastsNovos(s, toastsAntes).length > 0),
      TIMEOUT_LOGIN
    );
    if (estado.blocked) throw new Error(MSG_ACESSO_BLOQUEADO);

    const erro = estado.loginForm && !logado(estado) ? toastsNovos(estado, toastsAntes).join(' ') : '';
    // Credencial recusada: não insiste, para não bloquear a conta
    if (/senha|usu[aá]rio|matr[ií]cula|inv[aá]lid|incorret/i.test(erro)) {
      throw new Error(`O Pergamum recusou o login: ${erro}`);
    }
  }
}

async function renovarTodos(tabId, username, password) {
  let estado;
  for (let tentativa = 1; ; tentativa++) {
    if (tentativa > MAX_TENTATIVAS_PAG) {
      throw new Error('A página de renovação do Pergamum não carregou.');
    }
    notifyPopup(tentativa === 1 ? 'Acessando página de renovação…' : `Recarregando página de renovação (${tentativa}/${MAX_TENTATIVAS_PAG})…`);
    await navigateTab(tabId, RENOVACAO_URL);
    estado = await waitForPage(
      tabId,
      s => s.blocked || s.loginForm || (s.naRenovacao && (s.checkboxes > 0 || s.tabelaVazia || s.gravar)),
      TIMEOUT_PAGINA
    );
    if (estado.blocked) throw new Error(MSG_ACESSO_BLOQUEADO);
    if (estado.loginForm) {
      // Sessão caiu: entra de novo e tenta outra vez
      await garantirLogin(tabId, username, password);
      continue;
    }
    if (!estado.timedOut) break;
  }

  if (estado.checkboxes === 0) {
    // A tabela pode ainda estar chegando; confirma antes de concluir que não há livros
    estado = await waitForPage(tabId, s => s.checkboxes > 0, ESPERA_LISTA_VAZIA);
    if (!estado.checkboxes) {
      return { success: true, message: 'Nenhum livro disponível para renovação no momento.' };
    }
  }

  notifyPopup('Selecionando todos os livros…');
  let selecao = await executeInTab(tabId, selecionarLivros);
  if (!selecao?.habilitados) {
    return { success: true, message: 'Nenhum livro disponível para renovação no momento.' };
  }

  estado = await waitForPage(tabId, s => s.gravarHabilitado, TIMEOUT_GRAVAR);
  if (estado.timedOut) {
    // React pode ter perdido algum clique: marca de novo e espera mais um pouco
    selecao = await executeInTab(tabId, selecionarLivros);
    estado = await waitForPage(tabId, s => s.gravarHabilitado, TIMEOUT_GRAVAR);
    if (estado.timedOut) {
      throw new Error('O botão "Gravar" continuou desabilitado. Os livros podem não estar disponíveis para renovação agora.');
    }
  }

  notifyPopup(`Gravando renovação de ${selecao.marcados} livro(s)…`);
  const gravou = await executeInTab(tabId, clicarGravar);
  if (!gravou?.ok) throw new Error(gravou?.error || 'Não foi possível clicar em "Gravar".');

  notifyPopup('Aguardando o resultado do Pergamum…');
  estado = await waitForPage(tabId, s => s.resultado, TIMEOUT_RESULTADO);
  if (estado.timedOut) {
    throw new Error('O Pergamum não mostrou o resultado da renovação a tempo.');
  }

  const itens = (await executeInTab(tabId, lerResultado)) || [];
  return resumirResultado(itens, selecao.marcados);
}

function logado(s) {
  return !!s.loggedIn && !s.loginForm;
}

function toastsNovos(s, antes) {
  return (s.toasts || []).filter(t => !antes.includes(t));
}

function resumirResultado(itens, marcados) {
  if (itens.length === 0) {
    return { success: true, message: `✅ Renovação enviada para ${marcados} livro(s).` };
  }
  const renovados = itens.filter(i => !i.erro).length;
  const falhas    = itens.filter(i => i.erro);
  let message = renovados > 0 ? `✅ ${renovados} livro(s) renovado(s).` : 'Nenhum livro foi renovado.';
  if (falhas.length > 0) {
    const motivos = [...new Set(falhas.map(i => i.status))].join(' ');
    message += ` ⚠️ ${falhas.length} não renovado(s): ${motivos}`;
  }
  // "Já está renovado" não é falha da extensão: o empréstimo já está em dia
  const jaRenovados = falhas.every(i => /j[aá] est[aá] renovado/i.test(i.status));
  return { success: renovados > 0 || jaRenovados, message };
}

// ── Funções injetadas nas abas ─────────────────────────────────

// Fotografa o estado da página; precisa ser autocontida (roda dentro da aba)
function probePage() {
  const texto = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const botoes = Array.from(document.querySelectorAll('button'));
  const gravar = botoes.find(b => texto(b) === 'Gravar');
  const modais = Array.from(document.querySelectorAll('.modal.show, .modal[style*="display: block"]'));
  return {
    url: location.href,
    blocked: /^403\b/.test(document.title),
    loginForm: !!(document.getElementById('username') && document.getElementById('password')),
    loggedIn: botoes.some(b => texto(b) === 'Sair'),
    naRenovacao: location.pathname.startsWith('/meupergamum/renovacao'),
    checkboxes: document.querySelectorAll('input[id^="chk-"]').length,
    tabelaVazia: Array.from(document.querySelectorAll('.tabela')).some(t => texto(t).includes('Nenhum registro')),
    gravar: !!gravar,
    gravarHabilitado: !!gravar && !gravar.disabled && !gravar.classList.contains('disabled'),
    resultado: modais.some(m => texto(m).includes('Resultado')),
    toasts: Array.from(document.querySelectorAll('.Toastify__toast')).map(texto).filter(Boolean),
  };
}

async function doLogin(username, password) {
  try {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    // Usa o setter nativo para o React perceber a mudança (atribuição direta é ignorada)
    function setNativeValue(el, value) {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Tipo de acesso "Meu Pergamum" primeiro: trocar depois pode redesenhar e limpar os campos
    const select = document.querySelector('select.form-control');
    if (select && select.value !== 'M') {
      setNativeValue(select, 'M');
      await sleep(300);
    }

    const userInput = document.getElementById('username');
    const passInput = document.getElementById('password');
    if (!userInput || !passInput) return { ok: false, error: 'Campos de login não encontrados.' };
    setNativeValue(userInput, username);
    setNativeValue(passInput, password);
    await sleep(300);

    if (userInput.value !== username || passInput.value !== password) {
      return { ok: false, error: 'Não foi possível preencher as credenciais.' };
    }
    const btnAcessar = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent.includes('Acessar'));
    if (!btnAcessar) return { ok: false, error: 'Botão "Acessar" não encontrado.' };
    btnAcessar.click();
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

// Marca cada livro individualmente (o "marcar todos" do cabeçalho poderia desmarcar os já marcados)
function selecionarLivros() {
  const checkboxes = Array.from(document.querySelectorAll('input[id^="chk-"]'));
  const habilitados = checkboxes.filter(chk => !chk.disabled);
  habilitados.forEach(chk => { if (!chk.checked) chk.click(); });
  return {
    total: checkboxes.length,
    habilitados: habilitados.length,
    marcados: habilitados.filter(chk => chk.checked).length,
  };
}

function clicarGravar() {
  const btn = Array.from(document.querySelectorAll('button'))
    .find(b => b.textContent.trim() === 'Gravar' && !b.disabled && !b.classList.contains('disabled'));
  if (!btn) return { ok: false, error: 'Botão "Gravar" não encontrado ou desabilitado.' };
  btn.click();
  return { ok: true };
}

// Lê a janela "Resultado": um bloco por exemplar, com o status em um <p> (vermelho = não renovado)
function lerResultado() {
  const texto = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const modal = Array.from(document.querySelectorAll('.modal.show, .modal[style*="display: block"]'))
    .find(m => texto(m).includes('Resultado'));
  if (!modal) return [];
  return Array.from(modal.querySelectorAll('.modal-body p')).map(p => {
    const status = texto(p);
    return {
      exemplar: texto(p.parentElement?.querySelector('span')),
      status,
      erro: p.classList.contains('vermelho') || /cancelad|erro|n[aã]o (foi|permitid)|bloquead/i.test(status),
    };
  }).filter(i => i.status);
}

// ── Utilitários ───────────────────────────────────────────────
function notifyPopup(message) {
  chrome.runtime.sendMessage({ action: 'progress', message }).catch(() => {});
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function closeTab(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.remove(tabId, () => { void chrome.runtime.lastError; resolve(); });
  });
}

// Sempre uma aba nova: não reaproveita (nem fecha) abas do Pergamum abertas pelo usuário
function createTab(url) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active: true }, (tab) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(tab);
    });
  });
}

function navigateTab(tabId, url) {
  return new Promise((resolve, reject) => {
    chrome.tabs.update(tabId, { url, active: true }, (tab) => {
      if (chrome.runtime.lastError) reject(abaFechadaError());
      else resolve(tab);
    });
  });
}

function abaFechadaError() {
  const e = new Error('A aba do Pergamum foi fechada antes de concluir a renovação.');
  e.tabFechada = true;
  return e;
}

function tabExiste(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.get(tabId, (tab) => { resolve(!chrome.runtime.lastError && !!tab); });
  });
}

// Consulta a página até `condicao` ser verdadeira; no timeout devolve o último estado com timedOut
async function waitForPage(tabId, condicao, timeout) {
  const fim = Date.now() + timeout;
  let estado = null;
  while (true) {
    if (!(await tabExiste(tabId))) throw abaFechadaError();
    // Falha ao injetar é normal durante a navegação: só tenta de novo
    estado = await executeInTab(tabId, probePage).catch(() => null);
    if (estado && condicao(estado)) return estado;
    if (Date.now() >= fim) return { ...(estado || {}), timedOut: true };
    await sleep(POLL_MS);
  }
}

function executeInTab(tabId, fn, args = []) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(
      { target: { tabId }, func: fn, args, world: 'MAIN' },
      (results) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(results?.[0]?.result);
      }
    );
  });
}
