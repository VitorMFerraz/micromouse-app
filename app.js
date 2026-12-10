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
  1: 'Pela direita', 2: 'Pela esquerda', 3: 'Trémaux (arestas)',
  4: 'Flood Fill', 5: 'Speed Run'
};
const MODE_NAMES = ['Simulado', 'Bancada (ToF)', 'Pista Completa'];
const HISTORY_KEY = 'micromouse-history-v1';
const HISTORY_MAX_SESSIONS = 12;
const HISTORY_MAX_SAMPLES = 2000;
const EXPERIMENT_SCHEMA_VERSION = 2;
const APP_VERSION = '1.1.0';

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
let lastTelemetryState = null;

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
  $('controlState').textContent = state === 'connected' ? 'Robô conectado' : message;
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
  if (!host || /\s/.test(host)) throw new Error('Informe um IP ou nome de host válido.');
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
  setConnectionState('connecting', 'Conectando…');
  $('connectionNote').textContent = `Tentando ws://${host}/ws. Permita o acesso à rede local caso o navegador solicite.`;

  try {
    socket = new WebSocket(`ws://${host}/ws`);
  } catch (error) {
    setConnectionState('error', 'Falha ao iniciar conexão');
    $('connectionNote').textContent = `O navegador não permitiu abrir WebSocket para ${host}. Verifique se a PWA está em HTTPS e se o navegador permite acesso à rede local.`;
    scheduleReconnect(host);
    return;
  }

  const activeSocket = socket;
  activeSocket.addEventListener('open', () => {
    if (generation !== socketGeneration) return;
    reconnectDelay = 1200;
    authenticated = false;
    setConnectionState('connecting', 'Autenticando…');
    $('connectionNote').textContent = `Canal WebSocket aberto em ${host}. Validando a chave de acesso do ESP32…`;
    const token = $('robotToken').value.trim().toLowerCase();
    activeSocket.send(`auth:${token}`);
    clearTimeout(authTimer);
    authTimer = setTimeout(() => {
      if (generation === socketGeneration && !authenticated) {
        shouldReconnect = false;
        $('connectionNote').textContent = 'O ESP32 não confirmou a autenticação. Confira a chave do Monitor Serial.';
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
        updateExperimentControls();
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
          if (authenticated && isConnected()) socket.send('__ping');
        }, 5000);
        showToast('Acesso autenticado ao Micromouse.');
      } else {
        clearTimeout(authTimer);
        shouldReconnect = false;
        $('connectionNote').textContent = status === 'busy'
          ? 'Outro cliente já está autenticado no Micromouse. Desconecte a outra sessão antes de conectar.'
          : (status === 'expired' || status === 'required' ? 'A sessão de autenticação expirou. Conecte novamente.' : 'Autenticação recusada. Confira a chave do Monitor Serial do ESP32.');
        showToast('Não foi possível autenticar no ESP32.');
      }
      return;
    }
    try {
      const packet = JSON.parse(event.data);
      processTelemetry(packet);
    } catch (error) {
      console.warn('Pacote WebSocket inválido:', error);
      showToast('O ESP32 enviou uma mensagem que não pôde ser interpretada.');
    }
  });

  activeSocket.addEventListener('error', () => {
    if (generation !== socketGeneration) return;
    $('connectionNote').textContent = `Não foi possível comunicar com ${host}. Confirme que está na mesma rede Wi-Fi e que o IP do ESP32 está correto.`;
  });

  activeSocket.addEventListener('close', () => {
    if (generation !== socketGeneration) return;
    clearTimeout(authTimer);
    authenticated = false;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    stopJoystick(false);
    finishHistorySession('connection_lost');
    if (!shouldReconnect) {
      setConnectionState('disconnected', 'Desconectado');
      return;
    }
    setConnectionState('error', 'Reconectando…');
    $('connectionNote').textContent = `Conexão interrompida com ${host}. Nova tentativa automática em instantes.`;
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
    oldSocket.close(1000, 'Desconexão solicitada pelo usuário');
  }
  authenticated = false;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  finishHistorySession('manual_disconnect');
  stopJoystick(false);
  setConnectionState('disconnected', 'Desconectado');
  $('connectionNote').textContent = 'Desconectado manualmente. O firmware continua funcionando no ESP32.';
}

function sendCommand(command) {
  if (!socket || socket.readyState !== WebSocket.OPEN || !authenticated) {
    showToast('Autentique a conexão com o Micromouse antes de enviar comandos.');
    return false;
  }
  try {
    socket.send(command);
    return true;
  } catch (error) {
    showToast('Falha ao enviar comando. Verifique a conexão.');
    return false;
  }
}

function handleCommandButton(button) {
  const command = button.dataset.command;
  if (!command) return;
  if (button.dataset.confirm === 'prepare') {
    const accepted = window.confirm('Enviar o comando PREPARAR ao Micromouse? Confirme que o robô está em uma condição segura para iniciar.');
    if (!accepted) return;
  }
  if (command.startsWith('test') && !window.confirm('Executar este teste de bancada? Deixe as rodas suspensas e a área livre.')) return;
  if (sendCommand(command)) showToast(`Comando enviado: ${command}`);
}

function processTelemetry(packet) {
  if (!packet || typeof packet !== 'object') return;
  let redraw = false;
  if (packet.fast) {
    if (!telemetry) { sendCommand('__sync'); return; }
    redraw = telemetry.x !== packet.x || telemetry.y !== packet.y || telemetry.dir !== packet.dir;
    Object.assign(telemetry, packet);
  } else {
    telemetry = packet;
    redraw = true;
    if (packet.cal && !calibrationLoaded) loadCalibration(packet);
  }
  const previousState = lastTelemetryState;
  const currentState = numberOrNull(telemetry.st);
  if (activeHistorySessionId && currentState === 2) {
    const activeSession = historySessions.find((item) => item.id === activeHistorySessionId);
    if (activeSession) activeSession.observedRunning = true;
  }
  lastTelemetryAt = new Date();
  updateDashboard(telemetry);
  if (redraw) drawMaze(telemetry);
  recordHistorySample(telemetry);
  if (activeHistorySessionId && previousState === 2 && currentState === 0) finishHistorySession('robot_returned_idle');
  lastTelemetryState = currentState;
  $('joystickPad').dataset.disabled = !authenticated || Number(telemetry.st) !== 0 ? 'true' : 'false';
  if (Number(telemetry.st) !== 0 && joystickPointerId !== null) stopJoystick(true);
  $('telemetryTimestamp').textContent = 'Última atualização: ' + lastTelemetryAt.toLocaleTimeString('pt-BR');
  updateExperimentControls();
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
    showToast('Aguardando telemetria para validar a calibração atual.');
    return;
  }
  const values = CALIBRATION_FIELDS.map((id) => $(id).value.trim());
  if (values.some((value) => value === '' || !Number.isFinite(Number(value)))) {
    showToast('Preencha todos os parâmetros de calibração com valores numéricos.');
    return;
  }
  const calibrationCommand = `cal:${values.join(',')}`;
  if (sendCommand(calibrationCommand)) {
    $('calibrationState').textContent = 'Enviado ao ESP32';
    showToast('Parâmetros enviados. O firmware aplicará e salvará na Flash.');
  }
}

function loadHistorySessions() {
  try {
    const parsed = JSON.parse(storageGet(HISTORY_KEY) || '[]');
    const sessions = Array.isArray(parsed) ? parsed.filter((s) => s && Array.isArray(s.samples)) : [];
    // A browser reload cannot resume a sample stream reliably; close stale sessions as interrupted.
    let recovered = false;
    sessions.forEach((session) => {
      if (session.status === 'recording' && !session.endedAt) {
        const now = Date.now();
        session.endedAt = now;
        session.endedAtIso = new Date(now).toISOString();
        session.status = 'interrupted';
        session.endReason = 'browser_reopened_after_unclosed_session';
        session.resultStatus = 'conexao_interrompida';
        session.summary = calculateSessionMetrics(session);
        recovered = true;
      }
    });
    if (recovered) storageSet(HISTORY_KEY, JSON.stringify(sessions));
    return sessions;
  } catch (_) { return []; }
}
function persistHistory() {
  const saved = storageSet(HISTORY_KEY, JSON.stringify(historySessions));
  $('historyStorageState').textContent = saved ? 'Salvo neste dispositivo' : 'Falha ao salvar — exporte os dados agora';
  return saved;
}
function cloneData(value) {
  if (value === undefined || value === null) return null;
  try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
}
function numberOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function sensorOk(value) { return value === true || value === 1 || value === '1'; }

function snapshotTelemetry(d) {
  if (!d) return null;
  return {
    capturedAt: new Date().toISOString(),
    state: numberOrNull(d.st),
    position: { x: numberOrNull(d.x), y: numberOrNull(d.y), direction: numberOrNull(d.dir) },
    destination: { x: numberOrNull(d.ida ? d.ax : 0), y: numberOrNull(d.ida ? d.ay : 0), ida: !!d.ida },
    strategy: { code: numberOrNull(d.strat), name: STRATEGY_NAMES[d.strat] || 'Não identificada' },
    mode: { code: numberOrNull(d.modo), name: MODE_NAMES[d.modo] || 'Não identificado' },
    maze: {
      size: numberOrNull(d.tam), exploredCells: numberOrNull(d.exp), unknownCells: numberOrNull(d.desc),
      walls: cloneData(d.par), visited: cloneData(d.vis), floodValues: cloneData(d.flood), plannedRoute: cloneData(d.rota)
    },
    sensors: {
      tofLeftMm: numberOrNull(d.se), tofFrontMm: numberOrNull(d.sf), tofRightMm: numberOrNull(d.sd),
      tofLeftOk: sensorOk(d.sok?.[0]), tofFrontOk: sensorOk(d.sok?.[1]), tofRightOk: sensorOk(d.sok?.[2]),
      imuOk: !!d.imu, yawDeg: numberOrNull(d.yaw), gyroZDegS: numberOrNull(d.gz)
    },
    motors: { pwmLeft: numberOrNull(d.pe), pwmRight: numberOrNull(d.pd) },
    navigation: {
      elapsedFirmwareMs: numberOrNull(d.t), moves: numberOrNull(d.mov),
      mapComplete: !!d.mapaCompleto, plannedRouteCells: Array.isArray(d.rota) ? d.rota.length : null
    },
    options: {
      dijkstra: !!d.astar, imuEnabled: !!d.uimu, tofOdometry: !!d.tofOdo,
      wallApproach: !!d.wallApproach, returnToOrigin: !d.ida, buzzerMuted: !!d.mute
    },
    diagnostics: { errorCount: numberOrNull(d.errN), latestError: String(d.err || '') },
    calibration: cloneData(d.cal)
  };
}
function getExperimentFormMetadata(d) {
  const repetition = Math.max(1, Math.floor(numberOrNull($('experimentRepetition').value) || 1));
  return {
    title: $('experimentTitle').value.trim() || 'Experimento Micromouse',
    operator: $('experimentOperator').value.trim() || 'Não informado',
    repetition,
    mazeId: $('experimentMazeId').value.trim() || 'Não informado',
    batteryVoltageV: numberOrNull($('experimentBattery').value),
    firmwareVersion: $('experimentFirmware').value.trim() || 'Não informado',
    conditions: $('experimentConditions').value.trim(),
    appVersion: APP_VERSION,
    strategyCode: numberOrNull(d.strat),
    strategyName: STRATEGY_NAMES[d.strat] || ('Estratégia ' + (d.strat ?? '—')),
    modeCode: numberOrNull(d.modo),
    modeName: MODE_NAMES[d.modo] || 'Não identificado',
    mazeSize: numberOrNull(d.tam),
    goalX: numberOrNull(d.ida ? d.ax : 0),
    goalY: numberOrNull(d.ida ? d.ay : 0),
    configuration: {
      calibration: cloneData(d.cal), dijkstra: !!d.astar, imuEnabled: !!d.uimu,
      tofOdometry: !!d.tofOdo, wallApproach: !!d.wallApproach,
      returnToOrigin: !d.ida, buzzerMuted: !!d.mute
    }
  };
}
function updateExperimentControls() {
  const active = !!activeHistorySessionId;
  const canStart = authenticated && !!telemetry && Number(telemetry.st) !== 2 && !active;
  $('startExperimentButton').disabled = !canStart;
  $('finishExperimentButton').disabled = !active;
  $('experimentState').textContent = active ? 'Registro em andamento' : (authenticated ? 'Conectado · pronto para registrar' : 'Conecte e autentique o robô');
  $('experimentStrategyValue').textContent = telemetry ? (STRATEGY_NAMES[telemetry.strat] || ('Estratégia ' + (telemetry.strat ?? '—'))) : 'Aguardando telemetria';
  $('experimentStrategyMirror').textContent = telemetry ? (STRATEGY_NAMES[telemetry.strat] || ('Estratégia ' + (telemetry.strat ?? '—'))) : 'Será capturada ao iniciar';
  $('experimentModeValue').textContent = telemetry ? (MODE_NAMES[telemetry.modo] || 'Não identificado') : 'Aguardando telemetria';
}
function startHistorySession() {
  if (!authenticated || !telemetry) { showToast('Conecte e autentique o Micromouse antes de iniciar um experimento.'); return; }
  if (Number(telemetry.st) === 2) { showToast('Inicie o registro antes de colocar o robô em RUNNING.'); return; }
  if (activeHistorySessionId) { showToast('Já existe um experimento em andamento.'); return; }
  if (historySessions.length >= HISTORY_MAX_SESSIONS) {
    showToast('Limite de 12 sessões atingido. Exporte o conjunto de dados e apague sessões antigas antes de iniciar novos ensaios.');
    return;
  }
  const now = Date.now();
  const session = {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    id: 'MM-' + new Date(now).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + Math.random().toString(16).slice(2, 6).toUpperCase(),
    startedAt: now, startedAtIso: new Date(now).toISOString(), endedAt: null, endedAtIso: null,
    host: $('robotHost').value.trim(), status: 'recording', endReason: null,
    observedRunning: Number(telemetry.st) === 2,
    metadata: getExperimentFormMetadata(telemetry),
    startSnapshot: snapshotTelemetry(telemetry), finalSnapshot: null, resultStatus: null, samples: []
  };
  historySessions.unshift(session);
  activeHistorySessionId = session.id;
  selectedHistorySessionId = session.id;
  lastHistorySampleAt = 0;
  historyPersistCounter = 0;
  recordHistorySample(telemetry, true);
  persistHistory();
  updateHistoryUI();
  updateExperimentControls();
  showToast('Registro iniciado: ' + session.id);
}
function determineExperimentResult(session, finalSnapshot, reason) {
  if (reason === 'connection_lost' || reason === 'browser_closed' || reason === 'manual_disconnect') return 'conexao_interrompida';
  if (!session.observedRunning) return 'nao_iniciado';
  const position = finalSnapshot?.position || {};
  const target = finalSnapshot?.destination || {};
  if (position.x !== null && position.y !== null && target.x !== null && target.y !== null &&
      position.x === target.x && position.y === target.y) return 'destino_alcancado';
  if (reason === 'robot_returned_idle') return 'parou_antes_do_destino_ou_destino_nao_confirmado';
  return 'finalizado_sem_confirmacao_de_destino';
}
function finishHistorySession(reason = 'manual') {
  if (!activeHistorySessionId) { updateExperimentControls(); return; }
  recordHistorySample(telemetry, true);
  const session = historySessions.find((item) => item.id === activeHistorySessionId);
  if (session) {
    const now = Date.now();
    session.endedAt = now;
    session.endedAtIso = new Date(now).toISOString();
    session.status = 'finished';
    session.endReason = reason;
    session.finalSnapshot = snapshotTelemetry(telemetry);
    session.resultStatus = determineExperimentResult(session, session.finalSnapshot, reason);
    session.summary = calculateSessionMetrics(session);
  }
  activeHistorySessionId = null;
  persistHistory();
  updateHistoryUI();
  updateExperimentControls();
}
function recordHistorySample(d, force = false) {
  const now = Date.now();
  if (!activeHistorySessionId || (!force && now - lastHistorySampleAt < 500)) return;
  const session = historySessions.find((item) => item.id === activeHistorySessionId);
  if (!session) return;
  const sample = {
    sequence: session.samples.length + 1, ts: now, timestampIso: new Date(now).toISOString(),
    elapsedSessionMs: now - session.startedAt, state: numberOrNull(d.st),
    x: numberOrNull(d.x), y: numberOrNull(d.y), dir: numberOrNull(d.dir),
    mazeSize: numberOrNull(d.tam), goalX: numberOrNull(d.ida ? d.ax : 0), goalY: numberOrNull(d.ida ? d.ay : 0),
    explored: numberOrNull(d.exp), unknown: numberOrNull(d.desc),
    elapsedFirmwareMs: numberOrNull(d.t), moves: numberOrNull(d.mov),
    left: numberOrNull(d.se), front: numberOrNull(d.sf), right: numberOrNull(d.sd),
    leftOk: sensorOk(d.sok?.[0]), frontOk: sensorOk(d.sok?.[1]), rightOk: sensorOk(d.sok?.[2]),
    imuOk: !!d.imu, yaw: numberOrNull(d.yaw), gyro: numberOrNull(d.gz),
    pwmL: numberOrNull(d.pe), pwmR: numberOrNull(d.pd),
    strategyCode: numberOrNull(d.strat), modeCode: numberOrNull(d.modo),
    dijkstra: !!d.astar, imuEnabled: !!d.uimu, tofOdometry: !!d.tofOdo,
    wallApproach: !!d.wallApproach, returnToOrigin: !d.ida,
    routeLength: Array.isArray(d.rota) ? d.rota.length : null,
    mapComplete: !!d.mapaCompleto, errorCount: numberOrNull(d.errN), error: String(d.err || '')
  };
  if (session.samples.length >= HISTORY_MAX_SAMPLES) {
    session.samplesTruncated = true;
    session.droppedSamples = (session.droppedSamples || 0) + 1;
    lastHistorySampleAt = now;
    if (session.droppedSamples === 1) {
      persistHistory();
      showToast('Limite de 2.000 amostras atingido. As primeiras amostras foram preservadas; o restante deste ensaio não será registrado.');
    }
    return;
  }
  session.samples.push(sample);
  lastHistorySampleAt = now;
  historyPersistCounter++;
  if (historyPersistCounter >= 10 || force) { historyPersistCounter = 0; persistHistory(); }
  if ($('panel-history').classList.contains('active')) updateHistoryUI(false);
}
function calculateSessionMetrics(session) {
  const samples = session?.samples || [];
  if (!samples.length) return { sampleCount: 0 };
  const last = samples[samples.length - 1];
  let activeMs = 0;
  for (let i = 1; i < samples.length; i++) {
    const delta = Math.max(0, Math.min(2000, samples[i].ts - samples[i - 1].ts));
    if (Number(samples[i - 1].state) === 2) activeMs += delta;
  }
  const collect = (key) => samples.map((s) => s[key]).filter((v) => Number.isFinite(v));
  const stats = (values) => {
    if (!values.length) return { count: 0, mean: null, sd: null, min: null, max: null };
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.length > 1 ? values.reduce((sum, value) => sum + Math.pow(value - mean, 2), 0) / (values.length - 1) : 0;
    return { count: values.length, mean, sd: Math.sqrt(variance), min: Math.min(...values), max: Math.max(...values) };
  };
  return {
    sampleCount: samples.length,
    recordDurationS: Math.max(0, ((session.endedAt || Date.now()) - session.startedAt) / 1000),
    observedRunningDurationEstimateS: activeMs / 1000,
    moves: last.moves, exploredCells: last.explored,
    finalPosition: { x: last.x, y: last.y, direction: last.dir },
    sensorAvailability: {
      left: samples.filter((s) => s.leftOk).length / samples.length,
      front: samples.filter((s) => s.frontOk).length / samples.length,
      right: samples.filter((s) => s.rightOk).length / samples.length,
      imu: samples.filter((s) => s.imuOk).length / samples.length
    },
    tofLeftMm: stats(collect('left')), tofFrontMm: stats(collect('front')),
    tofRightMm: stats(collect('right')), yawDeg: stats(collect('yaw')),
    gyroZDegS: stats(collect('gyro')), pwmLeft: stats(collect('pwmL')),
    pwmRight: stats(collect('pwmR')), errorCountFinal: last.errorCount,
    samplesTruncated: !!session.samplesTruncated
  };
}
function getSelectedHistorySession() {
  return historySessions.find((item) => item.id === selectedHistorySessionId) || historySessions[0] || null;
}
function safeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function updateStrategyComparison() {
  const target = $('strategyComparison');
  const sessions = historySessions.filter((s) => s && s.metadata && s.endedAt && s.resultStatus !== 'conexao_interrompida' && s.resultStatus !== 'nao_iniciado' && Array.isArray(s.samples) && s.samples.length);
  const groups = new Map();
  sessions.forEach((session) => {
    const code = session.metadata.strategyCode ?? 'unknown';
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push(session);
  });
  const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const sd = (values) => {
    if (values.length < 2) return 0;
    const avg = mean(values);
    return Math.sqrt(values.reduce((sum, value) => sum + Math.pow(value - avg, 2), 0) / (values.length - 1));
  };
  const rows = Array.from(groups.entries()).map(([code, items]) => {
    const durations = items.map((s) => s.summary?.observedRunningDurationEstimateS ?? calculateSessionMetrics(s).observedRunningDurationEstimateS ?? 0);
    const moves = items.map((s) => Number(s.summary?.moves ?? s.samples[s.samples.length - 1]?.moves)).filter(Number.isFinite);
    return {
      name: items[0].metadata.strategyName || ('Estratégia ' + code),
      count: items.length, durationMean: mean(durations), durationSd: sd(durations),
      movesMean: mean(moves), movesSd: sd(moves),
      successCount: items.filter((s) => s.resultStatus === 'destino_alcancado').length
    };
  });
  if (!rows.length) {
    target.innerHTML = '<p class="helper-text">Finalize ao menos um experimento para comparar estratégias. Sessões antigas não entram nesta tabela.</p>';
    return;
  }
  target.innerHTML = '<div class="comparison-table-wrap"><table class="comparison-table"><thead><tr><th>Estratégia</th><th>Ensaios</th><th>Tempo RUNNING estimado (s)</th><th>Movimentos</th><th>Destino confirmado</th></tr></thead><tbody>' +
    rows.map((r) => '<tr><td>' + safeText(r.name) + '</td><td>' + r.count + '</td><td>' +
      (r.durationMean === null ? '—' : r.durationMean.toFixed(2) + ' ± ' + r.durationSd.toFixed(2)) + '</td><td>' +
      (r.movesMean === null ? '—' : r.movesMean.toFixed(1) + ' ± ' + r.movesSd.toFixed(1)) + '</td><td>' +
      r.successCount + '/' + r.count + '</td></tr>').join('') +
    '</tbody></table></div><p class="helper-text">Média ± desvio-padrão amostral. O tempo RUNNING é estimado pelos intervalos entre amostras recebidas; não é uma medição independente.</p>';
}
function updateHistoryUI(refreshSelect = true) {
  if (refreshSelect) {
    const select = $('historySessionSelect');
    const previous = selectedHistorySessionId;
    select.innerHTML = '';
    if (!historySessions.length) {
      const option = document.createElement('option');
      option.value = ''; option.textContent = 'Nenhuma sessão'; select.append(option);
      selectedHistorySessionId = null;
    } else {
      historySessions.forEach((item) => {
        const option = document.createElement('option');
        option.value = item.id;
        const when = new Date(item.startedAt).toLocaleString('pt-BR');
        const label = item.metadata ? item.metadata.strategyName + ' · ' + item.metadata.title + ' · ' + when : 'Legada · ' + when;
        option.textContent = label + (item.id === activeHistorySessionId ? ' · AO VIVO' : '');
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
  if (chosen) {
    const summary = chosen.summary || calculateSessionMetrics(chosen);
    $('historyDuration').textContent = Number(summary.recordDurationS || 0).toFixed(1) + ' s';
    $('historySessionTime').textContent = new Date(chosen.startedAt).toLocaleString('pt-BR');
    const last = samples[samples.length - 1] || {};
    $('historyPosition').textContent = '(' + (last.x ?? '—') + ', ' + (last.y ?? '—') + ')';
    $('historyMoves').textContent = 'Movimentos: ' + (last.moves ?? '—');
  } else {
    $('historyDuration').textContent = '0 s';
    $('historySessionTime').textContent = 'Nenhuma sessão selecionada';
    $('historyPosition').textContent = '(—, —)';
    $('historyMoves').textContent = 'Movimentos: —';
  }
  $('exportHistoryButton').disabled = !samples.length;
  $('exportHistoryJsonButton').disabled = !chosen;
  $('clearHistoryButton').disabled = !historySessions.length || !!activeHistorySessionId;
  $('historyStorageState').textContent = chosen?.samplesTruncated
    ? 'Limite atingido · amostras parciais'
    : (activeHistorySessionId ? 'Registrando localmente' : 'Salvo neste dispositivo');
  drawHistoryChart(chosen);
  updateStrategyComparison();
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
    yaw: { key: 'yaw', label: 'Yaw', unit: '°', color: '#b39aff' },
    gyro: { key: 'gyro', label: 'Giro Z', unit: '°/s', color: '#ff9f6e' },
    pwm: { key: 'pwm', label: 'PWM médio', unit: 'PWM', color: '#f4f4f6' }
  }[metric];
  const points = all.slice(-120).map((sample) => ({
    ts: sample.ts,
    value: metric === 'pwm' ? (sample.pwmL === null || sample.pwmR === null ? null : (Math.abs(sample.pwmL) + Math.abs(sample.pwmR)) / 2) : sample[config.key]
  })).filter((point) => Number.isFinite(point.value));
  ctx.strokeStyle = '#30323d'; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const y = 24 + (h - 54) * i / 4; ctx.beginPath(); ctx.moveTo(48, y); ctx.lineTo(w - 16, y); ctx.stroke(); }
  ctx.fillStyle = '#9295a1'; ctx.font = '12px system-ui'; ctx.textAlign = 'left';
  if (!points.length) { ctx.fillText('Ainda não há amostras para esta sessão.', 64, h / 2); $('historyChartHint').textContent = 'Inicie um experimento conectado para registrar telemetria.'; return; }
  let min = Math.min(...points.map((p) => p.value)), max = Math.max(...points.map((p) => p.value));
  if (min === max) { min -= 1; max += 1; }
  const pad = Math.max((max - min) * .12, 1); min -= pad; max += pad;
  ctx.fillText(max.toFixed(1) + ' ' + config.unit, 8, 28);
  ctx.fillText(min.toFixed(1) + ' ' + config.unit, 8, h - 20);
  ctx.strokeStyle = config.color; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.beginPath();
  points.forEach((point, index) => {
    const x = 48 + (w - 66) * (points.length <= 1 ? 0 : index / (points.length - 1));
    const y = 24 + (h - 54) * (1 - (point.value - min) / (max - min));
    if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  $('historyChartHint').textContent = config.label + ': ' + points.length + ' pontos exibidos · mínimo ' +
    Math.min(...points.map((p) => p.value)).toFixed(1) + ' · máximo ' +
    Math.max(...points.map((p) => p.value)).toFixed(1) + ' ' + config.unit + '.';
}
function csvCell(value) {
  const raw = value === null || value === undefined ? '' : String(value);
  return /[;"\r\n]/.test(raw) ? '"' + raw.replace(/"/g, '""') + '"' : raw;
}
function downloadTextFile(filename, content, type) {
  const blob = new Blob(['\ufeff', content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = filename;
  document.body.appendChild(anchor); anchor.click(); anchor.remove();
  URL.revokeObjectURL(url);
}
function experimentCsvHeaders() {
  return [
    'session_id','schema_version','experiment_title','operator','repetition','maze_id','battery_voltage_v',
    'firmware_version','app_version','conditions','strategy_code','strategy_name','mode_code','mode_name',
    'maze_size','goal_x','goal_y','sample_sequence','timestamp_iso','elapsed_session_ms','state',
    'robot_x','robot_y','direction','explored_cells','unknown_cells','elapsed_firmware_ms','moves',
    'tof_left_mm','tof_left_ok','tof_front_mm','tof_front_ok','tof_right_mm','tof_right_ok',
    'imu_ok','yaw_deg','gyro_z_deg_s','pwm_left','pwm_right','dijkstra','imu_enabled','tof_odometry',
    'wall_approach','return_to_origin','planned_route_cells','map_complete','error_count','error_message',
    'session_samples_truncated','session_samples_dropped'
  ];
}
function experimentCsvRow(session, p) {
  const meta = session.metadata || {};
  return [
    session.id, session.schemaVersion || 1, meta.title || '', meta.operator || '', meta.repetition ?? '',
    meta.mazeId || '', meta.batteryVoltageV ?? '', meta.firmwareVersion || '', meta.appVersion || '',
    meta.conditions || '', meta.strategyCode ?? '', meta.strategyName || '', meta.modeCode ?? '',
    meta.modeName || '', meta.mazeSize ?? '', meta.goalX ?? '', meta.goalY ?? '',
    p.sequence ?? '', p.timestampIso || (p.ts ? new Date(p.ts).toISOString() : ''),
    p.elapsedSessionMs ?? '', p.state ?? '', p.x ?? '', p.y ?? '', p.dir ?? '',
    p.explored ?? '', p.unknown ?? '', p.elapsedFirmwareMs ?? '', p.moves ?? '',
    p.left ?? '', p.leftOk ?? '', p.front ?? '', p.frontOk ?? '', p.right ?? '', p.rightOk ?? '',
    p.imuOk ?? '', p.yaw ?? '', p.gyro ?? '', p.pwmL ?? '', p.pwmR ?? '',
    p.dijkstra ?? '', p.imuEnabled ?? '', p.tofOdometry ?? '', p.wallApproach ?? '',
    p.returnToOrigin ?? '', p.routeLength ?? '', p.mapComplete ?? '',
    p.errorCount ?? '', p.error ?? '', !!session.samplesTruncated, session.droppedSamples || 0
  ];
}
function exportHistoryCsv() {
  const session = getSelectedHistorySession();
  if (!session || !session.samples.length) { showToast('Não há amostras para exportar.'); return; }
  const rows = session.samples.map((p) => experimentCsvRow(session, p));
  const csv = [experimentCsvHeaders(), ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n');
  downloadTextFile('micromouse_' + session.id.toLowerCase() + '_telemetria.csv', csv, 'text/csv;charset=utf-8;');
  showToast('CSV experimental exportado.');
}
function exportAllExperiments() {
  const sessions = historySessions.filter((session) => Array.isArray(session.samples) && session.samples.length);
  if (!sessions.length) { showToast('Não há ensaios registrados para exportar.'); return; }
  const rows = sessions.flatMap((session) => session.samples.map((sample) => experimentCsvRow(session, sample)));
  const csv = [experimentCsvHeaders(), ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n');
  const bundle = {
    schema: 'micromouse-experiment-dataset',
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    sessionCount: sessions.length,
    sessions,
    notes: {
      storage: 'Histórico local exportado da PWA.',
      activeDuration: 'A duração em RUNNING é estimada pela integração dos intervalos de amostragem.',
      distance: 'Não há distância física inferida; posição e movimentos são dados reportados pelo firmware.',
      interrupted: 'Sessões interrompidas são preservadas no backup, mas excluídas da comparação resumida.'
    }
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  downloadTextFile('micromouse_dataset_' + stamp + '.csv', csv, 'text/csv;charset=utf-8;');
  downloadTextFile('micromouse_dataset_' + stamp + '.json', JSON.stringify(bundle, null, 2), 'application/json;charset=utf-8;');
  showToast(sessions.length + ' sessões incluídas no backup CSV + JSON.');
}

function exportHistoryJson() {
  const session = getSelectedHistorySession();
  if (!session) { showToast('Selecione uma sessão para exportar.'); return; }
  const bundle = {
    schema: 'micromouse-experiment', schemaVersion: session.schemaVersion || 1,
    exportedAt: new Date().toISOString(), session,
    calculatedMetrics: session.summary || calculateSessionMetrics(session),
    notes: {
      storage: 'A sessão foi registrada localmente pela PWA.',
      activeDuration: 'Estimativa obtida integrando intervalos de amostragem cujo estado anterior era RUNNING.',
      distance: 'Nenhuma distância física é inferida. Posição e movimentos são os valores reportados pelo firmware.'
    }
  };
  downloadTextFile('micromouse_' + session.id.toLowerCase() + '_metadados.json',
    JSON.stringify(bundle, null, 2), 'application/json;charset=utf-8;');
}
function clearHistory() {
  if (activeHistorySessionId) { showToast('Finalize o experimento em andamento antes de apagar o histórico.'); return; }
  if (!historySessions.length || !window.confirm('Apagar todas as sessões salvas neste dispositivo? Exporte os dados antes, se necessário.')) return;
  historySessions = []; selectedHistorySessionId = null;
  persistHistory(); updateHistoryUI();
  showToast('Histórico local apagado.');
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
  const strategyName = STRATEGY_NAMES[d.strat] || `Estratégia ${d.strat ?? '—'}`;
  const stateName = STATE_NAMES[d.st] || `Estado ${d.st ?? '—'}`;
  const modeName = MODE_NAMES[d.modo] || '—';

  $('stateValue').textContent = stateName;
  $('strategyValue').textContent = strategyName;
  $('positionValue').textContent = `(${d.x ?? '—'}, ${d.y ?? '—'})`;
  $('directionValue').textContent = `Direção ${['Norte', 'Leste', 'Sul', 'Oeste'][d.dir] || '—'}`;
  $('explorationValue').textContent = `${explored} / ${total || '—'} (${percentage.toFixed(1)}%)`;
  $('unknownValue').textContent = `Desconhecidas: ${d.desc ?? '—'}`;
  $('explorationBar').style.width = `${percentage}%`;
  $('timeValue').textContent = `${(Number(d.t || 0) / 1000).toFixed(1)} s`;
  $('movesValue').textContent = `Movimentos: ${d.mov ?? '—'}`;
  $('motorPwm').textContent = `E: ${d.pe ?? '—'} · D: ${d.pd ?? '—'}`;
  $('yawValue').textContent = `${Number(d.yaw || 0).toFixed(1)}°`;
  $('gyroValue').textContent = `${Number(d.gz || 0).toFixed(1)} °/s`;
  $('destinationValue').textContent = d.ida ? `Alvo (${d.ax}, ${d.ay})` : 'Retorno (0, 0)';
  $('connectionsValue').textContent = `${d.conexoesVerificadas ?? '—'} / ${d.conexoesTotal ?? total * 4}`;
  $('irValue').textContent = d.ir || 'Nenhum';
  $('mapState').textContent = d.mapaCompleto ? 'Mapa completo' : 'Em exploração';
  $('modeBadge').textContent = modeName;
  $('astarBadge').textContent = d.astar ? 'Dijkstra' : 'Flood Fill';
  $('imuBadge').textContent = d.uimu ? 'BMI160 ON' : 'IMU OFF';
  $('tofBadge').textContent = d.tofOdo ? 'ToF ON' : 'Tempo';
  $('wallBadge').textContent = d.wallApproach ? 'Ativo' : 'Desativado';
  $('returnBadge').textContent = d.ret ? 'Ida e volta' : 'Só ida';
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
  $('imuYaw').textContent = `${Number(d.yaw || 0).toFixed(1)}°`;
  $('imuRate').textContent = `${Number(d.gz || 0).toFixed(1)} °/s`;
  $('leftPwm').textContent = d.pe ?? '—';
  $('rightPwm').textContent = d.pd ?? '—';
  $('motorPwm').textContent = `E: ${d.pe ?? '—'} · D: ${d.pd ?? '—'}`;
  $('wallApproachState').textContent = d.wallActive ? 'Em aproximação lenta' : (d.wallApproach ? 'Habilitada' : 'Desabilitada');
  $('invertLeftButton').textContent = `Inverter motor esquerdo: ${d.ie ? 'ON' : 'OFF'}`;
  $('invertRightButton').textContent = `Inverter motor direito: ${d.id ? 'ON' : 'OFF'}`;
  $('mapMemoryHint').textContent = d.nvs ? 'Existe um mapa salvo na memória Flash.' : 'Ainda não há mapa salvo na memória Flash.';
  $('loadMapButton').disabled = !d.nvs || !isConnected();
  $('stateValue').dataset.state = d.st;

  const errorCount = Number(d.errN || 0);
  $('errorCount').textContent = `${errorCount} ocorrência(s)`;
  $('errorStatus').textContent = errorCount > 0 ? 'ÚLTIMA FALHA REGISTRADA' : 'SEM FALHAS REGISTRADAS';
  $('errorMessage').textContent = d.err || 'Nenhum erro registrado.';
  $('errorMeta').textContent = d.wallActive
    ? 'Robô em aproximação lenta da parede frontal.'
    : (errorCount > 0 ? `Há ${(Number(d.errAge || 0) / 1000).toFixed(1)} s · Estado: ${stateName}` : 'Aguardando diagnóstico do robô.');
  $('errorBox').dataset.error = errorCount > 0 ? 'true' : 'false';
  $('controlState').textContent = stateName;

  const route = Array.isArray(d.rota) ? d.rota : [];
  if (route.length > 1) {
    const routeText = route.map(([x, y]) => `(${x},${y})`).join(' → ');
    $('routeText').textContent = `Rota planejada · ${route.length - 1} passos · ${routeText}`;
  } else {
    $('routeText').textContent = 'Sem rota livre conhecida até o objetivo configurado.';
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
    showToast('Ainda não há telemetria para exportar.');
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
    navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('Service worker não registrado:', error));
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
      showToast('Valores recebidos do firmware recarregados no formulário.');
    } else {
      sendCommand('__sync');
      showToast('Solicitando os valores atuais ao ESP32.');
    }
  });
  $('exportCsvButton').addEventListener('click', exportTelemetryCsv);
  $('exportHistoryButton').addEventListener('click', exportHistoryCsv);
  $('exportHistoryJsonButton').addEventListener('click', exportHistoryJson);
  $('exportAllExperimentsButton').addEventListener('click', exportAllExperiments);
  $('startExperimentButton').addEventListener('click', startHistorySession);
  $('finishExperimentButton').addEventListener('click', () => finishHistorySession('manual'));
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
  window.addEventListener('pagehide', () => { if (joystickPointerId !== null) stopJoystick(true); finishHistorySession('browser_closed'); });
  document.querySelectorAll('[data-command]').forEach((button) => button.addEventListener('click', () => handleCommandButton(button)));
  document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => changeTab(button.dataset.tab)));
  setConnectionState('disconnected', 'Desconectado');
  updateJoystickPosition();
  updateHistoryUI();
  updateExperimentControls();
  registerPwa();
}

document.addEventListener('DOMContentLoaded', initializeApp);
