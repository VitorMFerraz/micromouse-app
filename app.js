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
    $('connectionNote').textContent = `O navegador n\u00e3o permitiu abrir WebSocket para ${host}. Verifique se a PWA est\u00e1 em HTTPS e se o navegador permite acesso \u00e0 rede local.`;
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
  const header = 'data_hora;estado;x;y;direcao;tempo_ms;movimentos;tof_esquerdo_mm;tof_frontal_mm;tof_direito_mm;yaw_graus;gyro_z_graus_s;pwm_esquerdo;pwm_direito';
  const rows = session.samples.map((p) => [new Date(p.ts).toISOString(), p.state, p.x, p.y, p.dir, p.elapsed, p.moves, p.left, p.front, p.right, p.yaw, p.gyro, p.pwmL, p.pwmR].join(';'));
  const blob = new Blob(['\ufeff' + [header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob); const a = document.createElement('a');
  a.href = url; a.download = `micromouse_sessao_${new Date(session.startedAt).toISOString().replaceAll(':', '-')}.csv`; a.click(); URL.revokeObjectURL(url);
}

function clearHistory() {
  if (!historySessions.length || !window.confirm('Apagar todas as sess\u00f5es e amostras salvas neste dispositivo?')) return;
  historySessions = []; activeHistorySessionId = null; selectedHistorySessionId = null;
  persistHistory(); updateHistoryUI();
  if (authenticated) startHistorySession();
  showToast('Hist\u00f3rico local apagado.');
}

function updateJoystickPosition() {
  const pad = $('joystickPad');
  const knob = $('joystickKnob');
  const max = pad.clientWidth * .32;
  knob.style.transform = `translate(calc(-50% + ${joystickVector.x * max}px), calc(-50% + ${joystickVector.y * max}px))`;
}

function updateJoystickFromPointer(event) {
  const rect = $('joystickPad').getBoundingClientRect();
  const radius = Math.min(rect.width, rect.height) * .34;
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  let x = (event.clientX - centerX) / radius;
  let y = (event.clientY - centerY) / radius;
  const magnitude = Math.hypot(x, y);
  if (magnitude > 1) { x /= magnitude; y /= magnitude; }
  joystickVector = { x, y };
  updateJoystickPosition();
  sendJoystickCommand();
}

function sendJoystickCommand() {
  if (!isConnected() || !authenticated || joystickPointerId === null) return;
  const magnitude = Math.hypot(joystickVector.x, joystickVector.y);
  let left = 0, right = 0;
  if (magnitude > 0.12) {
    const forward = -joystickVector.y;
    const turn = joystickVector.x;
    left = forward + turn;
    right = forward - turn;
    const scale = Math.max(1, Math.abs(left), Math.abs(right));
    const speed = Number($('joystickSpeed').value);
    left = Math.round(left / scale * speed);
    right = Math.round(right / scale * speed);
  }
  $('manualLeftPwm').textContent = String(left);
  $('manualRightPwm').textContent = String(right);
  const now = Date.now();
  if (now - joystickLastSent >= 80) {
    socket.send(`joy:${left},${right}`);
    joystickLastSent = now;
  }
}

function stopJoystick(sendStop = true) {
  if (joystickTimer) { clearInterval(joystickTimer); joystickTimer = null; }
  if (sendStop && authenticated && isConnected()) socket.send('joy_stop');
  joystickPointerId = null;
  joystickVector = { x: 0, y: 0 };
  updateJoystickPosition();
  $('manualLeftPwm').textContent = '0'; $('manualRightPwm').textContent = '0';
  $('joystickState').textContent = authenticated ? 'Parado' : 'Aguardando conexão';
  $('joystickState').className = 'state-chip state-warning';
}

function beginJoystick(event) {
  if (!authenticated || !isConnected()) { showToast('Autentique a conexão antes de usar o joystick.'); return; }
  if (Number(telemetry?.st) !== 0) { showToast('O controle manual só é permitido quando o robô está em IDLE.'); return; }
  if (event.cancelable) event.preventDefault();
  joystickPointerId = event.pointerId;
  $('joystickPad').setPointerCapture(event.pointerId);
  updateJoystickFromPointer(event);
  $('joystickState').textContent = 'Controle manual ativo';
  $('joystickState').className = 'state-chip state-pending';
  if (!joystickTimer) joystickTimer = setInterval(sendJoystickCommand, 100);
}

function handleJoystickPointer(event) {
  if (joystickPointerId !== event.pointerId) return;
  if (event.cancelable) event.preventDefault();
  updateJoystickFromPointer(event);
}

function releaseJoystick(event) {
  if (event && joystickPointerId !== null && event.pointerId !== undefined && joystickPointerId !== event.pointerId) return;
  stopJoystick(true);
}

function openOtaUpdater() {
  if (!isConnected() || !authenticated) { showToast('Conecte e autentique o Micromouse antes de abrir o OTA.'); return; }
  const host = normalizeHost($('robotHost').value);
  window.open(`http://${host}/update`, '_blank', 'noopener');
}

function updateDashboard(d) {
  const total = Number(d.tam || 0) * Number(d.tam || 0);
  const explored = Number(d.exp || 0);
  const percentage = total > 0 ? Math.min(100, (explored / total) * 100) : 0;
  const strategyName = STRATEGY_NAMES[d.strat] || `Estrat\u00e9gia ${d.strat ?? '\u2014'}`;
  const stateName = STATE_NAMES[d.st] || `Estado ${d.st ?? '\u2014'}`;
  const modeName = MODE_NAMES[d.modo] || '\u2014';

  $('stateValue').textContent = stateName;
  $('strategyValue').textContent = strategyName;
  $('positionValue').textContent = `(${d.x ?? '\u2014'}, ${d.y ?? '\u2014'})`;
  $('directionValue').textContent = `Dire\u00e7\u00e3o ${['Norte', 'Leste', 'Sul', 'Oeste'][d.dir] || '\u2014'}`;
  $('explorationValue').textContent = `${explored} / ${total || '\u2014'} (${percentage.toFixed(1)}%)`;
  $('unknownValue').textContent = `Desconhecidas: ${d.desc ?? '\u2014'}`;
  $('explorationBar').style.width = `${percentage}%`;
  $('timeValue').textContent = `${(Number(d.t || 0) / 1000).toFixed(1)} s`;
  $('movesValue').textContent = `Movimentos: ${d.mov ?? '\u2014'}`;
  $('motorPwm').textContent = `E: ${d.pe ?? '\u2014'} \u00b7 D: ${d.pd ?? '\u2014'}`;
  $('yawValue').textContent = `${Number(d.yaw || 0).toFixed(1)}\u00b0`;
  $('gyroValue').textContent = `${Number(d.gz || 0).toFixed(1)} \u00b0/s`;
  $('destinationValue').textContent = d.ida ? `Alvo (${d.ax}, ${d.ay})` : 'Retorno (0, 0)';
  $('connectionsValue').textContent = `${d.conexoesVerificadas ?? '\u2014'} / ${d.conexoesTotal ?? total * 4}`;
  $('irValue').textContent = d.ir || 'Nenhum';
  $('mapState').textContent = d.mapaCompleto ? 'Mapa completo' : 'Em explora\u00e7\u00e3o';
  $('modeBadge').textContent = modeName;
  $('astarBadge').textContent = d.astar ? 'Dijkstra' : 'Flood Fill';
  $('imuBadge').textContent = d.uimu ? 'BMI160 ON' : 'IMU OFF';
  $('tofBadge').textContent = d.tofOdo ? 'ToF ON' : 'Tempo';
  $('wallBadge').textContent = d.wallApproach ? 'Ativo' : 'Desativado';
  $('returnBadge').textContent = d.ret ? 'Ida e volta' : 'S\u00f3 ida';
  $('muteBadge').textContent = d.mute ? 'Mudo' : 'Som ON';
  setBadge('astarBadge', !!d.astar);
  setBadge('imuBadge', !!d.uimu);
  setBadge('tofBadge', !!d.tofOdo);
  setBadge('wallBadge', !!d.wallApproach);
  setBadge('returnBadge', !!d.ret);
  setBadge('muteBadge', !d.mute);

  document.querySelectorAll('[data-strategy]').forEach((button) => {
    button.classList.toggle('active', Number(button.dataset.strategy) === Number(d.strat));
  });

  updateSensor('left', d.sok?.[0], d.se, d.cal?.ll);
  updateSensor('front', d.sok?.[1], d.sf, d.cal?.lf);
  updateSensor('right', d.sok?.[2], d.sd, d.cal?.ll);
  $('imuSensorState').textContent = d.imu ? 'ONLINE' : 'OFFLINE';
  $('imuSensorState').className = `sensor-state ${d.imu ? 'good' : 'bad'}`;
  $('imuYaw').textContent = `${Number(d.yaw || 0).toFixed(1)}\u00b0`;
  $('imuRate').textContent = `${Number(d.gz || 0).toFixed(1)} \u00b0/s`;
  $('leftPwm').textContent = d.pe ?? '\u2014';
  $('rightPwm').textContent = d.pd ?? '\u2014';
  $('motorPwm').textContent = `E: ${d.pe ?? '\u2014'} \u00b7 D: ${d.pd ?? '\u2014'}`;
  $('wallApproachState').textContent = d.wallActive ? 'Em aproxima\u00e7\u00e3o lenta' : (d.wallApproach ? 'Habilitada' : 'Desabilitada');
  $('invertLeftButton').textContent = `Inverter motor esquerdo: ${d.ie ? 'ON' : 'OFF'}`;
  $('invertRightButton').textContent = `Inverter motor direito: ${d.id ? 'ON' : 'OFF'}`;
  $('mapMemoryHint').textContent = d.nvs ? 'Existe um mapa salvo na mem\u00f3ria Flash.' : 'Ainda n\u00e3o h\u00e1 mapa salvo na mem\u00f3ria Flash.';
  $('loadMapButton').disabled = !d.nvs || !isConnected();
  $('stateValue').dataset.state = d.st;

  const errorCount = Number(d.errN || 0);
  $('errorCount').textContent = `${errorCount} ocorr\u00eancia(s)`;
  $('errorStatus').textContent = errorCount > 0 ? '\u00daLTIMA FALHA REGISTRADA' : 'SEM FALHAS REGISTRADAS';
  $('errorMessage').textContent = d.err || 'Nenhum erro registrado.';
  $('errorMeta').textContent = d.wallActive
    ? 'Rob\u00f4 em aproxima\u00e7\u00e3o lenta da parede frontal.'
    : (errorCount > 0 ? `H\u00e1 ${(Number(d.errAge || 0) / 1000).toFixed(1)} s \u00b7 Estado: ${stateName}` : 'Aguardando diagn\u00f3stico do rob\u00f4.');
  $('errorBox').dataset.error = errorCount > 0 ? 'true' : 'false';
  $('controlState').textContent = stateName;

  const route = Array.isArray(d.rota) ? d.rota : [];
  if (route.length > 1) {
    const routeText = route.map(([x, y]) => `(${x},${y})`).join(' \u2192 ');
    $('routeText').textContent = `Rota planejada \u00b7 ${route.length - 1} passos \u00b7 ${routeText}`;
  } else {
    $('routeText').textContent = 'Sem rota livre conhecida at\u00e9 o objetivo configurado.';
  }
}

function setBadge(id, active) {
  $(id).classList.toggle('on', active);
  $(id).classList.toggle('off', !active);
}

function updateSensor(side, okValue, distanceValue, thresholdValue) {
  const ok = okValue === true || okValue === 1 || okValue === '1';
  const distance = Number(distanceValue);
  const threshold = Number(thresholdValue || 0);
  const labels = { left: 'left', front: 'front', right: 'right' };
  const prefix = labels[side];
  const state = $(`${prefix}SensorState`);
  const value = $(`${prefix}Distance`);
  const meter = $(`${prefix}Meter`);
  if (!ok || !Number.isFinite(distance)) {
    state.textContent = 'OFFLINE';
    state.className = 'sensor-state bad';
    value.textContent = 'Offline';
    value.style.color = 'var(--red)';
    meter.style.width = '0%';
    return;
  }
  const wall = distance < threshold;
  state.textContent = wall ? 'PAREDE' : 'LIVRE';
  state.className = `sensor-state ${wall ? 'bad' : 'good'}`;
  value.textContent = distance >= 999 ? '> 800 mm' : `${distance} mm`;
  value.style.color = wall ? 'var(--red)' : 'var(--green)';
  meter.style.width = `${Math.min(100, Math.max(0, distance / 500 * 100))}%`;
  meter.style.background = wall ? 'var(--red)' : 'var(--green)';
}

function drawMaze(d) {
  const canvas = $('mazeCanvas');
  const context = canvas.getContext('2d');
  if (!Array.isArray(d.par) || !Array.isArray(d.vis) || !Array.isArray(d.flood) || !d.tam) return;
  const size = Number(d.tam);
  const cell = canvas.width / size;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#101114';
  context.fillRect(0, 0, canvas.width, canvas.height);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x * cell;
      const py = y * cell;
      if (d.vis?.[y]?.[x] > 0) {
        context.fillStyle = 'rgba(255,212,59,.09)';
        context.fillRect(px, py, cell, cell);
      }
      if (x === Number(d.ax) && y === Number(d.ay)) {
        context.fillStyle = 'rgba(74,222,128,.2)';
        context.fillRect(px, py, cell, cell);
      }
      context.strokeStyle = '#252731';
      context.lineWidth = 1;
      context.strokeRect(px, py, cell, cell);
      const cost = d.flood?.[y]?.[x];
      if (Number.isFinite(Number(cost)) && Number(cost) < 900) {
        context.fillStyle = '#777d89';
        context.font = `${Math.max(10, cell * .23)}px ui-monospace,monospace`;
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(String(cost), px + cell / 2, py + cell / 2);
      }
      const walls = Number(d.par?.[y]?.[x] || 0);
      context.strokeStyle = '#ff626b';
      context.lineWidth = Math.max(2.5, cell * .055);
      context.lineCap = 'round';
      context.beginPath();
      if (walls & 1) { context.moveTo(px, py); context.lineTo(px + cell, py); }
      if (walls & 2) { context.moveTo(px + cell, py); context.lineTo(px + cell, py + cell); }
      if (walls & 4) { context.moveTo(px, py + cell); context.lineTo(px + cell, py + cell); }
      if (walls & 8) { context.moveTo(px, py); context.lineTo(px, py + cell); }
      context.stroke();
    }
  }

  if (Array.isArray(d.rota) && d.rota.length > 1) {
    context.save();
    context.strokeStyle = (d.strat === 5 && d.astar) ? '#4ade80' : (d.ida ? '#ffd43b' : '#b39aff');
    context.lineWidth = Math.max(3, cell * .075);
    context.setLineDash([cell * .22, cell * .15]);
    context.lineJoin = 'round';
    context.beginPath();
    d.rota.forEach(([x, y], index) => {
      const cx = x * cell + cell / 2;
      const cy = y * cell + cell / 2;
      if (index === 0) context.moveTo(cx, cy);
      else context.lineTo(cx, cy);
    });
    context.stroke();
    context.restore();
  }

  const rx = Number(d.x) * cell + cell / 2;
  const ry = Number(d.y) * cell + cell / 2;
  const radius = cell * .28;
  context.fillStyle = '#ffd43b';
  context.beginPath();
  context.arc(rx, ry, radius, 0, Math.PI * 2);
  context.fill();
  const angles = [-Math.PI / 2, 0, Math.PI / 2, Math.PI];
  const direction = angles[Number(d.dir)] ?? angles[0];
  context.strokeStyle = '#171711';
  context.lineWidth = Math.max(2, cell * .045);
  context.beginPath();
  context.moveTo(rx, ry);
  context.lineTo(rx + Math.cos(direction) * radius, ry + Math.sin(direction) * radius);
  context.stroke();
}

function exportTelemetryCsv() {
  if (!telemetry) {
    showToast('Ainda n\u00e3o h\u00e1 telemetria para exportar.');
    return;
  }
  const d = telemetry;
  const route = Array.isArray(d.rota) ? d.rota.map(([x, y]) => `(${x};${y})`).join(' -> ') : '';
  const rows = [
    'Campo;Valor',
    `Estado;"${STATE_NAMES[d.st] || d.st}"`,
    `Estrategia;"${STRATEGY_NAMES[d.strat] || d.strat}"`,
    `Modo;"${MODE_NAMES[d.modo] || d.modo}"`,
    `Posicao;"${d.x};${d.y}"`,
    `Direcao;${d.dir}`,
    `Arena;"${d.tam}x${d.tam}"`,
    `Exploradas;${d.exp}`,
    `Desconhecidas;${d.desc}`,
    `Tempo_s;${(Number(d.t || 0) / 1000).toFixed(2)}`,
    `Movimentos;${d.mov}`,
    `PWM_Esq;${d.pe}`,
    `PWM_Dir;${d.pd}`,
    `ToF_Esq_mm;${d.se}`,
    `ToF_Frente_mm;${d.sf}`,
    `ToF_Dir_mm;${d.sd}`,
    `Yaw;${d.yaw}`,
    `Giro_Z;${d.gz}`,
    `Rota;"${route}"`,
    `Erro;"${String(d.err || '').replaceAll('"', '""')}"`
  ];
  const blob = new Blob(['\ufeff' + rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `micromouse_telemetria_${new Date().toISOString().replaceAll(':', '-')}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function changeTab(tab) {
  document.querySelectorAll('[data-tab]').forEach((button) => button.classList.toggle('active', button.dataset.tab === tab));
  document.querySelectorAll('[data-panel]').forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === tab));
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function isConnected() {
  return socket && socket.readyState === WebSocket.OPEN;
}

function registerPwa() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('Service worker n\u00e3o registrado:', error));
  }
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    $('installButton').hidden = false;
  });
  $('installButton').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    $('installButton').hidden = true;
  });
}

function initializeApp() {
  $('robotHost').value = getInitialHost();
  $('robotToken').value = getInitialToken();
  $('connectForm').addEventListener('submit', connectToRobot);
  $('disconnectButton').addEventListener('click', disconnectFromRobot);
  $('calibrationForm').addEventListener('submit', saveCalibration);
  $('reloadCalibrationButton').addEventListener('click', () => {
    if (telemetry?.cal) {
      loadCalibration(telemetry);
      showToast('Valores recebidos do firmware recarregados no formul\u00e1rio.');
    } else {
      sendCommand('__sync');
      showToast('Solicitando os valores atuais ao ESP32.');
    }
  });
  $('exportCsvButton').addEventListener('click', exportTelemetryCsv);
  $('exportHistoryButton').addEventListener('click', exportHistoryCsv);
  $('clearHistoryButton').addEventListener('click', clearHistory);
  $('historySessionSelect').addEventListener('change', (event) => { selectedHistorySessionId = event.target.value || null; updateHistoryUI(false); });
  $('historyMetric').addEventListener('change', () => drawHistoryChart(getSelectedHistorySession()));
  $('openOtaButton').addEventListener('click', openOtaUpdater);
  $('manualStopButton').addEventListener('click', () => stopJoystick(true));
  $('joystickSpeed').addEventListener('input', () => { $('joystickSpeedValue').textContent = `${$('joystickSpeed').value} PWM`; sendJoystickCommand(); });
  $('joystickPad').addEventListener('pointerdown', beginJoystick);
  $('joystickPad').addEventListener('pointermove', handleJoystickPointer);
  $('joystickPad').addEventListener('pointerup', releaseJoystick);
  $('joystickPad').addEventListener('pointercancel', releaseJoystick);
  $('joystickPad').addEventListener('lostpointercapture', releaseJoystick);
  window.addEventListener('blur', () => { if (joystickPointerId !== null) stopJoystick(true); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && joystickPointerId !== null) stopJoystick(true); });
  window.addEventListener('pagehide', () => { if (joystickPointerId !== null) stopJoystick(true); finishHistorySession(); });
  document.querySelectorAll('[data-command]').forEach((button) => button.addEventListener('click', () => handleCommandButton(button)));
  document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => changeTab(button.dataset.tab)));
  setConnectionState('disconnected', 'Desconectado');
  updateJoystickPosition();
  updateHistoryUI();
  registerPwa();
}

document.addEventListener('DOMContentLoaded', initializeApp);
