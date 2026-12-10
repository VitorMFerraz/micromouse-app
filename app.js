'use strict';

const $ = (id) => document.getElementById(id);
const CALIBRATION_FIELDS = [
  'calTam', 'calAx', 'calAy', 'calKp', 'calVb', 'calVs', 'calVc', 'calMc',
  'calTe', 'calTd', 'calGe', 'calGd', 'calG1', 'calCt', 'calCl', 'calLl',
  'calLf', 'calPf', 'calDi', 'calKy', 'calKg', 'calA9', 'calPc', 'calPaf',
  'calPrf', 'calPmg', 'calCell', 'calPma', 'calPpa', 'calPxa'
];
const STATE_NAMES = ['IDLE (Parado)', 'ARMED (Preparado)', 'RUNNING (Ativo)'];
const STRATEGY_NAMES = {
  1: 'Pela direita', 2: 'Pela esquerda', 3: 'Tr\u00e9maux (arestas)',
  4: 'Flood Fill', 5: 'Speed Run'
};
const MODE_NAMES = ['Simulado', 'Bancada (ToF)', 'Pista Completa'];
const HISTORY_KEY = 'micromouse-history-v1';
const HISTORY_MAX_SESSIONS = 12;
const HISTORY_MAX_SAMPLES = 2000;

let socket = null;
let socketGeneration = 0;
let reconnectTimer = null;
let reconnectDelay = 1200;
let shouldReconnect = false;
let telemetry = null;
let calibrationLoaded = false;
let deferredInstallPrompt = null;
let toastTimer = null;
let lastTelemetryAt = null;
let authenticated = false;
let authTimer = null;
let heartbeatTimer = null;
let joystickPointerId = null;
let joystickVector = { x: 0, y: 0 };
let joystickTimer = null;
let joystickLastSent = 0;
let historySessions = loadHistorySessions();
let activeHistorySessionId = null;
let selectedHistorySessionId = null;
let lastHistorySampleAt = 0;
let historyPersistCounter = 0;

function storageGet(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}

function storageSet(key, value) {
  try { localStorage.setItem(key, value); return true; } catch (_) { return false; }
}

function getInitialToken() {
  try { return sessionStorage.getItem('micromouse-token') || ''; } catch (_) { return ''; }
}

function getInitialHost() {
  const saved = storageGet('micromouse-host');
  if (saved) return saved;
  const hostname = window.location.hostname;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.endsWith('.local')) return hostname;
  return '';
}

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3000);
}

function setConnectionState(state, message) {
  const pill = $('connectionPill');
  pill.dataset.state = state;
  $('connectionText').textContent = message;
  $('footerConnection').textContent = message;
  $('connectButton').disabled = state === 'connecting' || state === 'connected';
  $('disconnectButton').disabled = state !== 'connected' && state !== 'connecting';
  $('controlState').textContent = state === 'connected' ? 'Rob\u00f4 conectado' : message;
  $('deviceTitle').textContent = state === 'connected' ? `Conectado em ${$('robotHost').value.trim()}` : 'Conecte ao seu Micromouse';
  $('deviceHint').textContent = state === 'connected' ? 'Recebendo dados pelo WebSocket do ESP32-S3.' : 'Use o IP que o roteador atribuiu ao ESP32-S3.';
  document.querySelectorAll('[data-command]').forEach((button) => {
    button.disabled = state !== 'connected';
  });
  $('openOtaButton').disabled = state !== 'connected';
  $('manualStopButton').disabled = state !== 'connected';
  $('joystickPad').dataset.disabled = state !== 'connected' || Number(telemetry?.st ?? -1) !== 0 ? 'true' : 'false';
  if (state !== 'connected') {
    authenticated = false;
    stopJoystick(false);
  }
}

function normalizeHost(raw) {
  let host = String(raw || '').trim();
  host = host.replace(/^https?:\/\//i, '').replace(/^wss?:\/\//i, '');
  host = host.split('/')[0].trim();
  if (!host || /\s/.test(host)) throw new Error('Informe um IP ou nome de host v\u00e1lido.');
  return host;
}

function connectToRobot(event) {
  if (event) event.preventDefault();
  let host;
  try {
    host = normalizeHost($('robotHost').value);
  } catch (error) {
    showToast(error.message);
    return;
  }

  const token = $('robotToken').value.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(token)) {
    showToast('Informe a chave hexadecimal de 32 caracteres exibida no Monitor Serial do ESP32.');
    return;
  }
  storageSet('micromouse-host', host);
  try { sessionStorage.setItem('micromouse-token', token); } catch (_) { /* a chave permanece no campo durante esta sessao */ }
  shouldReconnect = true;
  clearTimeout(reconnectTimer);
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  openSocket(host);
}

function openSocket(host) {
  if (!shouldReconnect) return;
  const generation = ++socketGeneration;
  setConnectionState('connecting', 'Conectando\u2026');
  $('connectionNote').textContent = `Tentando ws://${host}/ws. Permita o acesso \u00e0 rede local caso o navegador solicite.`;

  try {
    socket = new WebSocket(`ws://${host}/ws`);
  } catch (error) {
    setConnectionState('error', 'Falha ao iniciar conex\u00e3o');
    $('connectionNote').textContent = `O navegador n\u00e3o permitiu abrir WebSocket para ${host}. Verifique se a PWA est\u00e1 em HTTPS e se o navegador permite acesso à rede local.`;
    scheduleReconnect(host);
    return;
  }

  const activeSocket = socket;
  activeSocket.addEventListener('open', () => {
    if (generation !== socketGeneration) return;
    reconnectDelay = 1200;
    authenticated = false;
    setConnectionState('connecting', 'Autenticando\u2026');
    $('connectionNote').textContent = `Canal WebSocket aberto em ${host}. Validando a chave de acesso do ESP32\u2026`;
    const token = $('robotToken').value.trim().toLowerCase();
    activeSocket.send(`auth:${token}`);
    clearTimeout(authTimer);
    authTimer = setTimeout(() => {
      if (generation === socketGeneration && !authenticated) {
        shouldReconnect = false;
        $('connectionNote').textContent = 'O ESP32 n\u00e3o confirmou a autentica\u00e7\u00e3o. Confira a chave do Monitor Serial.';
        activeSocket.close();
      }
    }, 5000);
  });

  activeSocket.addEventListener('message', (event) => {
    if (generation !== socketGeneration) return;
    if (typeof event.data === 'string' && event.data.startsWith('auth:')) {
      const status = event.data.slice(5);
      if (status === 'ok') {
        clearTimeout(authTimer);
        authenticated = true;
        setConnectionState('connected', 'Autenticado');
        $('connectionNote').textContent = `Autenticado em ${host}. Telemetria e comandos locais habilitados.`;
        activeSocket.send('joy_stop');
        activeSocket.send('__sync');
        startHistorySession();
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
          if (authenticated && isConnected()) socket.send('__ping');
        }, 5000);
        showToast('Acesso autenticado ao Micromouse.');
      } else {
        clearTimeout(authTimer);
        shouldReconnect = false;
        $('connectionNote').textContent = status === 'busy'
          ? 'Outro cliente j\u00e1 est\u00e1 autenticado no Micromouse. Desconecte a outra sess\u00e3o antes de conectar.'
          : (status === 'expired' || status === 'required' ? 'A sess\u00e3o de autentica\u00e7\u00e3o expirou. Conecte novamente.' : 'Autentica\u00e7\u00e3o recusada. Confira a chave do Monitor Serial do ESP32.');
        showToast('N\u00e3o foi poss\u00edvel autenticar no ESP32.');
      }
      return;
    }
    try {
      const packet = JSON.parse(event.data);
      processTelemetry(packet);
    } catch (error) {
      console.warn('Pacote WebSocket inv\u00e1lido:', error);
      showToast('O ESP32 enviou uma mensagem que n\u00e3o p\u00f4de ser interpretada.');
    }
  });

  activeSocket.addEventListener('error', () => {
    if (generation !== socketGeneration) return;
    $('connectionNote').textContent = `N\u00e3o foi poss\u00edvel comunicar com ${host}. Confirme que est\u00e1 na mesma rede Wi-Fi e que o IP do ESP32 est\u00e1 correto.`;
  });

  activeSocket.addEventListener('close', () => {
    if (generation !== socketGeneration) return;
    clearTimeout(authTimer);
    authenticated = false;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    stopJoystick(false);
    finishHistorySession();
    if (!shouldReconnect) {
      setConnectionState('disconnected', 'Desconectado');
      return;
    }
    setConnectionState('error', 'Reconectando\u2026');
    $('connectionNote').textContent = `Conex\u00e3o interrompida com ${host}. Nova tentativa autom\u00e1tica em instantes.`;
    scheduleReconnect(host);
  });
}

function scheduleReconnect(host) {
  if (!shouldReconnect) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectDelay = Math.min(Math.round(reconnectDelay * 1.7), 10000);
    openSocket(host);
  }, reconnectDelay);
}

function disconnectFromRobot() {
  shouldReconnect = false;
  socketGeneration += 1;
  clearTimeout(reconnectTimer);
  if (socket) {
    const oldSocket = socket;
    socket = null;
    if (authenticated && oldSocket.readyState === WebSocket.OPEN) oldSocket.send('joy_stop');
    oldSocket.onclose = null;
    oldSocket.close(1000, 'Desconex\u00e3o solicitada pelo usu\u00e1rio');
  }
  authenticated = false;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  finishHistorySession();
  stopJoystick(false);
  setConnectionState('disconnected', 'Desconectado');
  $('connectionNote').textContent = 'Desconectado manualmente. O firmware continua funcionando no ESP32.';
}

function sendCommand(command) {
  if (!socket || socket.readyState !== WebSocket.OPEN || !authenticated) {
    showToast('Autentique a conex\u00e3o com o Micromouse antes de enviar comandos.');
    return false;
  }
  try {
    socket.send(command);
    return true;
  } catch (error) {
    showToast('Falha ao enviar comando. Verifique a conex\u00e3o.');
    return false;
  }
}

function handleCommandButton(button) {
  const command = button.dataset.command;
  if (!command) return;
  if (button.dataset.confirm === 'prepare') {
    const accepted = window.confirm('Enviar o comando PREPARAR ao Micromouse? Confirme que o rob\u00f4 est\u00e1 em uma condi\u00e7\u00e3o segura para iniciar.');
    if (!accepted) return;
  }
  if (command.startsWith('test') && !window.confirm('Executar este teste de bancada? Deixe as rodas suspensas e a \u00e1rea livre.')) return;
  if (sendCommand(command)) showToast(`Comando enviado: ${command}`);
}

function processTelemetry(packet) {
  if (!packet || typeof packet !== 'object') return;
  let redraw = false;
  if (packet.fast) {
    if (!telemetry) {
      sendCommand('__sync');
      return;
    }
    redraw = telemetry.x !== packet.x || telemetry.y !== packet.y || telemetry.dir !== packet.dir;
    Object.assign(telemetry, packet);
  } else {
    telemetry = packet;
    redraw = true;
    if (packet.cal && !calibrationLoaded) loadCalibration(packet);
  }
  lastTelemetryAt = new Date();
  updateDashboard(telemetry);
  if (redraw) drawMaze(telemetry);
  recordHistorySample(telemetry);
  $('joystickPad').dataset.disabled = !authenticated || Number(telemetry.st) !== 0 ? 'true' : 'false';
  if (Number(telemetry.st) !== 0 && joystickPointerId !== null) stopJoystick(true);
  $('telemetryTimestamp').textContent = `\u00daltima atualiza\u00e7\u00e3o: ${lastTelemetryAt.toLocaleTimeString('pt-BR')}`;
}

function loadCalibration(data) {
  if (!data || !data.cal) return;
  const c = data.cal;
  const values = [
    data.tam, data.ax, data.ay, c.kp, c.vb, c.vs, c.vc, c.mc, c.te, c.td,
    c.ge, c.gd, c.g1, c.ct, c.cl, c.ll, c.lf, c.pf, c.di, c.ky, c.kg,
    c.a9, c.pc, c.paf, c.prf, c.pmg, c.cell, c.pma, c.ppa, c.pxa
  ];
  CALIBRATION_FIELDS.forEach((id, index) => {
    if ($(id)) $(id).value = values[index] ?? '';
  });
  calibrationLoaded = true;
  $('calibrationState').textContent = 'Valores recebidos';
}

function saveCalibration(event) {
  event.preventDefault();
  if (!telemetry) {
    showToast('Aguardando telemetria para validar a calibra\u00e7\u00e3o atual.');
    return;
  }
  const values = CALIBRATION_FIELDS.map((id) => $(id).value.trim());
  if (values.some((value) => value === '' || !Number.isFinite(Number(value)))) {
    showToast('Preencha todos os par\u00e2metros de calibra\u00e7\u00e3o com valores num\u00e9ricos.');
    return;
  }
  const calibrationCommand = `cal:${values.join(',')}`;
  if (sendCommand(calibrationCommand)) {
    $('calibrationState').textContent = 'Enviado ao ESP32';
    showToast('Par\u00e2metros enviados. O firmware aplicar\u00e1 e salvar\u00e1 na Flash.');
  }
}

function loadHistorySessions() {
  try {
    const parsed = JSON.parse(storageGet(HISTORY_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((s) => s && Array.isArray(s.samples)) : [];
  } catch (_) { return []; }
}

function persistHistory() {
  const saved = storageSet(HISTORY_KEY, JSON.stringify(historySessions));
  $('historyStorageState').textContent = saved ? 'Armazenado neste dispositivo' : 'Armazenamento local indispon\u00edvel';
  return saved;
}

function startHistorySession() {
  finishHistorySession();
  const now = Date.now();
  const session = { id: `${now}-${Math.random().toString(16).slice(2, 8)}`, startedAt: now, endedAt: null, host: $('robotHost').value.trim(), samples: [] };
  historySessions.unshift(session);
  historySessions = historySessions.slice(0, HISTORY_MAX_SESSIONS);
  activeHistorySessionId = session.id;
  selectedHistorySessionId = session.id;
  lastHistorySampleAt = 0;
  persistHistory();
  updateHistoryUI();
}

function finishHistorySession() {
  if (!activeHistorySessionId) return;
  const session = historySessions.find((item) => item.id === activeHistorySessionId);
  if (session && !session.endedAt) session.endedAt = Date.now();
  activeHistorySessionId = null;
  persistHistory();
  updateHistoryUI();
}

function recordHistorySample(d) {
  const now = Date.now();
  if (!activeHistorySessionId || now - lastHistorySampleAt < 500) return;
  const session = historySessions.find((item) => item.id === activeHistorySessionId);
  if (!session) return;
  const num = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
  session.samples.push({
    ts: now, x: num(d.x), y: num(d.y), dir: num(d.dir), state: num(d.st),
    elapsed: num(d.t), moves: num(d.mov), left: num(d.se), front: num(d.sf), right: num(d.sd),
    yaw: num(d.yaw), gyro: num(d.gz), pwmL: num(d.pe), pwmR: num(d.pd)
  });
  if (session.samples.length > HISTORY_MAX_SAMPLES) session.samples.shift();
  session.endedAt = null;
  lastHistorySampleAt = now;
  historyPersistCounter++;
  if (historyPersistCounter >= 10) { historyPersistCounter = 0; persistHistory(); }
  if ($('panel-history').classList.contains('active')) updateHistoryUI(false);
}

function getSelectedHistorySession() {
  return historySessions.find((item) => item.id === selectedHistorySessionId) || historySessions[0] || null;
}

function updateHistoryUI(refreshSelect = true) {
  const session = getSelectedHistorySession();
  if (refreshSelect) {
    const select = $('historySessionSelect');
    const previous = selectedHistorySessionId;
    select.innerHTML = '';
    if (!historySessions.length) {
      const option = document.createElement('option'); option.value = ''; option.textContent = 'Nenhuma sess\u00e3o'; select.append(option);
      selectedHistorySessionId = null;
    } else {
      historySessions.forEach((item) => {
        const option = document.createElement('option');
        option.value = item.id;
        const when = new Date(item.startedAt).toLocaleString('pt-BR');
        option.textContent = `${when} \u00b7 ${item.samples.length} amostras${item.id === activeHistorySessionId ? ' \u00b7 AO VIVO' : ''}`;
        select.append(option);
      });
      selectedHistorySessionId = historySessions.some((item) => item.id === previous) ? previous : historySessions[0].id;
      select.value = selectedHistorySessionId;
    }
  }
  const chosen = getSelectedHistorySession();
  const samples = chosen?.samples || [];
  $('historySamples').textContent = String(samples.length);
  $('historySessionCount').textContent = String(historySessions.length);
  if (samples.length) {
    const first = samples[0], last = samples[samples.length - 1];
    $('historyDuration').textContent = `${Math.max(0, (last.ts - first.ts) / 1000).toFixed(1)} s`;
    $('historySessionTime').textContent = new Date(chosen.startedAt).toLocaleString('pt-BR');
    $('historyPosition').textContent = `(${last.x ?? '\u2014'}, ${last.y ?? '\u2014'})`;
    $('historyMoves').textContent = `Movimentos: ${last.moves ?? '\u2014'}`;
  } else {
    $('historyDuration').textContent = '0 s';
    $('historySessionTime').textContent = 'Nenhuma amostra registrada';
    $('historyPosition').textContent = '(\u2014, \u2014)';
    $('historyMoves').textContent = 'Movimentos: \u2014';
  }
  $('exportHistoryButton').disabled = !samples.length;
  $('clearHistoryButton').disabled = !historySessions.length;
  $('historyStorageState').textContent = 'Armazenado neste dispositivo';
  drawHistoryChart(chosen);
}

function drawHistoryChart(session) {
  const canvas = $('historyChart');
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#111217'; ctx.fillRect(0, 0, w, h);
  const all = session?.samples || [];
  const metric = $('historyMetric').value;
  const config = {
    front: { key: 'front', label: 'ToF frontal', unit: 'mm', color: '#ffd43b' },
    left: { key: 'left', label: 'ToF esquerdo', unit: 'mm', color: '#82b5ff' },
    right: { key: 'right', label: 'ToF direito', unit: 'mm', color: '#4ade80' },
    yaw: { key: 'yaw', label: 'Yaw', unit: '\u00b0', color: '#b39aff' },
    gyro: { key: 'gyro', label: 'Giro Z', unit: '\u00b0/s', color: '#ff9f6e' },
    pwm: { key: 'pwm', label: 'PWM m\u00e9dio', unit: 'PWM', color: '#f4f4f6' }
  }[metric];
  const points = all.slice(-120).map((sample) => ({
    ts: sample.ts,
    value: metric === 'pwm' ? (sample.pwmL === null || sample.pwmR === null ? null : (Math.abs(sample.pwmL) + Math.abs(sample.pwmR)) / 2) : sample[config.key]
  })).filter((point) => Number.isFinite(point.value));
  ctx.strokeStyle = '#30323d'; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const y = 24 + (h - 54) * i / 4; ctx.beginPath(); ctx.moveTo(48, y); ctx.lineTo(w - 16, y); ctx.stroke(); }
  ctx.fillStyle = '#9295a1'; ctx.font = '12px system-ui'; ctx.textAlign = 'left';
  if (!points.length) { ctx.fillText('Ainda n\u00e3o h\u00e1 amostras para esta sess\u00e3o.', 64, h / 2); $('historyChartHint').textContent = 'Conecte o rob\u00f4 para come\u00e7ar a registrar telemetria.'; return; }
  let min = Math.min(...points.map((p) => p.value)), max = Math.max(...points.map((p) => p.value));
  if (min === max) { min -= 1; max += 1; }
  const pad = Math.max((max - min) * .12, 1); min -= pad; max += pad;
  ctx.fillText(`${max.toFixed(1)} ${config.unit}`, 8, 28);
  ctx.fillText(`${min.toFixed(1)} ${config.unit}`, 8, h - 20);
  ctx.strokeStyle = config.color; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.beginPath();
  points.forEach((point, index) => {
    const x = 48 + (w - 66) * (points.length <= 1 ? 0 : index / (points.length - 1));
    const y = 24 + (h - 54) * (1 - (point.value - min) / (max - min));
    if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  $('historyChartHint').textContent = `${config.label}: ${points.length} pontos exibidos \u00b7 m\u00ednimo ${Math.min(...points.map((p) => p.value)).toFixed(1)} \u00b7 m\u00e1ximo ${Math.max(...points.map((p) => p.value)).toFixed(1)} ${config.unit}.`;
}

function exportHistoryCsv() {
  const session = getSelectedHistorySession();
  if (!session || !session.samples.length) { showToast('N\u00e3o h\u00e1 amostras para exportar.'); return; }
  const header = 'data_hora;estado;x;y;dir