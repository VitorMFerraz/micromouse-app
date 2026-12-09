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

function storageGet(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}

function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch (_) { /* armazenamento indisponível; a conexão ainda pode ser usada nesta sessão */ }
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

  storageSet('micromouse-host', host);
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
    setConnectionState('connected', 'Conectado');
    $('connectionNote').textContent = `Conectado a ${host} pelo endpoint /ws. O controle continua limitado ao firmware instalado no ESP32.`;
    activeSocket.send('__sync');
    showToast('Conexão com o Micromouse estabelecida.');
  });

  activeSocket.addEventListener('message', (event) => {
    if (generation !== socketGeneration) return;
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
    oldSocket.onclose = null;
    oldSocket.close(1000, 'Desconexão solicitada pelo usuário');
  }
  setConnectionState('disconnected', 'Desconectado');
  $('connectionNote').textContent = 'Desconectado manualmente. O firmware continua funcionando no ESP32.';
}

function sendCommand(command) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    showToast('Conecte ao Micromouse antes de enviar comandos.');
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
  $('telemetryTimestamp').textContent = `Última atualização: ${lastTelemetryAt.toLocaleTimeString('pt-BR')}`;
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
  document.querySelectorAll('[data-command]').forEach((button) => button.addEventListener('click', () => handleCommandButton(button)));
  document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => changeTab(button.dataset.tab)));
  setConnectionState('disconnected', 'Desconectado');
  registerPwa();
}

document.addEventListener('DOMContentLoaded', initializeApp);