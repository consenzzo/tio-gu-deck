/**
 * Tio Gu Deck - Servidor WebSocket + Editor Web (Windows)
 * -----------------------------------------------------------
 * Fluxo geral:
 *   1) O iPad abre index.html (servido por este processo via HTTP na porta 3000).
 *   2) O navegador do iPad abre um WebSocket na mesma porta.
 *   3) Ao tocar num botão, o iPad envia um JSON como { action, key } ou { action, keys }.
 *   4) Este servidor traduz para virtual-key codes e envia via user32.dll::keybd_event
 *      usando UM processo PowerShell persistente (rápido, sem spawn a cada toque).
 *
 * Novidades:
 *   - GET  /editor            → editor visual da grade (arrastar, editar, upload de ícones)
 *   - GET  /api/config        → devolve config.json
 *   - POST /api/config        → salva config.json e faz broadcast p/ clientes
 *   - POST /api/icons         → upload de imagem base64, devolve URL /icons/<hash>.<ext>
 *   - GET  /icons/<file>      → serve ícones enviados
 *   - GET  /api/widgets/system → CPU/RAM
 *   - GET  /api/widgets/media  → mídia tocando (SMTC)
 *   - Ações novas: open_url, type_text, shell (allowlist)
 */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, exec } = require('child_process');
const WebSocket = require('ws');

const APP_NAME = 'Tio Gu Deck';
const PORT = Number(process.env.TIOGU_PORT || process.env.PORT) || 3000;
const ROOT = __dirname;                       // código (pode ser somente leitura, ex.: Program Files)
const ARGS = new Set(process.argv.slice(2));  // --open: abre o editor no navegador ao iniciar
process.title = APP_NAME;

/* ---------------------------------------------------------------
   Pasta de DADOS do usuário (config, ícones, sons, allowlist).
   Fica fora da pasta do programa para sobreviver a atualizações e
   funcionar instalado em Program Files (somente leitura):
     1) TIOGU_DATA (variável de ambiente), se definida;
     2) %APPDATA%\TioGuDeck no Windows (~/.config/tio-gu-deck nos outros).
   Na primeira execução:
     - se existir um config.json antigo na pasta do código (instalação
       manual/dev), ele e a pasta icons/ são COPIADOS para lá (não apaga);
     - senão, começa com config.example.json.
   --------------------------------------------------------------- */
function resolveDataDir() {
  if (process.env.TIOGU_DATA) return path.resolve(process.env.TIOGU_DATA);
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming'), 'TioGuDeck');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(require('os').homedir(), '.config'), 'tio-gu-deck');
}
const DATA_DIR    = resolveDataDir();
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const ICONS_DIR   = path.join(DATA_DIR, 'icons');
const SHELL_ALLOWLIST_PATH = path.join(DATA_DIR, 'shell-allowlist.json');

function copyDirIfMissing(src, dst) {
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(dst, { recursive: true });
  let n = 0;
  for (const f of fs.readdirSync(src)) {
    const s = path.join(src, f), d = path.join(dst, f);
    if (fs.statSync(s).isFile() && !fs.existsSync(d)) { fs.copyFileSync(s, d); n++; }
  }
  return n;
}
let FIRST_RUN = false;   // true quando a config acabou de ser criada (abre a tela "Conectar iPad")
function initDataDir() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  if (fs.existsSync(CONFIG_PATH)) return;
  FIRST_RUN = true;
  const legacy = path.join(ROOT, 'config.json');
  if (fs.existsSync(legacy)) {
    fs.copyFileSync(legacy, CONFIG_PATH);
    const n = copyDirIfMissing(path.join(ROOT, 'icons'), ICONS_DIR);
    const al = path.join(ROOT, 'shell-allowlist.json');
    if (fs.existsSync(al) && !fs.existsSync(SHELL_ALLOWLIST_PATH)) fs.copyFileSync(al, SHELL_ALLOWLIST_PATH);
    console.log(`[dados] config antiga copiada para ${DATA_DIR} (+${n} arquivos de ícone/som)`);
    return;
  }
  const example = path.join(ROOT, 'config.example.json');
  if (fs.existsSync(example)) {
    fs.copyFileSync(example, CONFIG_PATH);
    console.log(`[dados] primeira execução — config de exemplo criada em ${DATA_DIR}`);
  }
}
initDataDir();

// ---------------------------------------------------------------
// Mapa de teclas -> Virtual Key Codes do Windows
// ---------------------------------------------------------------
const VK = {
  control: 0x11, shift: 0x10, alt: 0x12, command: 0x5B,
  enter: 0x0D, space: 0x20, tab: 0x09, escape: 0x1B, backspace: 0x08,
  delete: 0x2E, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27, printscreen: 0x2C,
  minus: 0xBD, equal: 0xBB, slash: 0xBF, backslash: 0xDC,
  comma: 0xBC, period: 0xBE, semicolon: 0xBA, apostrophe: 0xDE,
  bracket_left: 0xDB, bracket_right: 0xDD, grave: 0xC0,
  audio_next: 0xB0, audio_prev: 0xB1, audio_stop: 0xB2,
  audio_play: 0xB3, audio_pause: 0xB3, audio_mute: 0xAD,
  audio_vol_down: 0xAE, audio_vol_up: 0xAF,
};
for (let i = 0; i < 26; i++) VK[String.fromCharCode(97 + i)] = 0x41 + i;
for (let i = 0; i < 10; i++) VK[String(i)] = 0x30 + i;
for (let i = 1; i <= 24; i++) VK['f' + i] = 0x6F + i;

function vkOf(name) {
  const code = VK[String(name).toLowerCase()];
  if (code === undefined) throw new Error(`Tecla não suportada: ${name}`);
  return code;
}

// Exposto ao editor para popular seletores de tecla
const AVAILABLE_KEYS = Object.keys(VK).sort();

// ---------------------------------------------------------------
// Ponte com PowerShell (persistente)
// ---------------------------------------------------------------
/**
 * KeyboardBridge — spawna 1 processo PowerShell rodando keybridge.ps1.
 * O script bootstrapa o tipo [Kbd] via Add-Type e entra num loop
 * ReadLine() que executa cada comando isoladamente. Sem quebras de string,
 * sem race, sem gate — cada linha é atômica.
 */
class KeyboardBridge {
  constructor() {
    this.proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'keybridge.ps1')],
      { windowsHide: true }
    );
    // Buffer de stdout: o PowerShell escreve linha a linha, mas o 'data' pode
    // chegar fatiado. Acumulamos e processamos uma linha completa por vez.
    this._buf = '';
    // Requisições de estado pendentes (token -> { resolve, timer }), usadas
    // por getState() para correlacionar a resposta "__STATE__ <token> <json>".
    this._pendingState = new Map();
    this._stateSeq = 0;

    // Sem PowerShell (ou bloqueado por política): o servidor continua de pé,
    // só as ações no PC deixam de funcionar — em vez de derrubar o app.
    this.proc.on('error', err => console.error(`[ps] não foi possível iniciar o PowerShell: ${err.message}`));
    this.proc.stdin.on('error', () => {});
    this.proc.stderr.on('data', d => process.stderr.write(`[ps-err] ${d}`));
    this.proc.stdout.on('data', d => {
      this._buf += d.toString();
      let nl;
      while ((nl = this._buf.indexOf('\n')) >= 0) {
        const line = this._buf.slice(0, nl).replace(/\r$/, '');
        this._buf = this._buf.slice(nl + 1);
        this._onLine(line);
      }
    });
    this.proc.on('exit', code => console.log(`[ps] processo encerrou (code=${code})`));
  }

  // Processa uma linha de stdout do keybridge. Intercepta a resposta de
  // Get-HostState ("__STATE__ <token> <json>") e resolve a promise pendente;
  // as demais linhas seguem para o log como antes.
  _onLine(line) {
    if (!line) return;
    if (line.includes('__KBD_READY__')) { console.log('[ps] KeyboardBridge pronto'); return; }
    const m = line.match(/^__STATE__ (\S*) (.*)$/);
    if (m) {
      const token = m[1];
      const pend = this._pendingState.get(token);
      if (pend) {
        this._pendingState.delete(token);
        clearTimeout(pend.timer);
        let obj = null;
        try { obj = JSON.parse(m[2]); } catch { obj = null; }
        pend.resolve(obj);
      }
      return;
    }
    process.stdout.write(`[ps] ${line}\n`);
  }

  // Lê o estado atual do PC (volume/mute/mic/brilho) via keybridge persistente.
  // Reaproveita os tipos COM já carregados (rápido). Resolve com o objeto de
  // estado, ou null se o keybridge não responder dentro do timeout.
  getState(timeoutMs = 2500) {
    return new Promise(resolve => {
      const token = 't' + (++this._stateSeq);
      const timer = setTimeout(() => {
        this._pendingState.delete(token);
        resolve(null);
      }, timeoutMs);
      this._pendingState.set(token, { resolve, timer });
      this._send(`Get-HostState -Token '${token}'`);
    });
  }

  _send(cmd) { this.proc.stdin.write(cmd + '\r\n'); }

  tap(vks) {
    for (const vk of vks) {
      this._send(`[Kbd]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)`);
    }
    for (const vk of vks.slice().reverse()) {
      this._send(`[Kbd]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)`);
    }
  }

  // Envia a combinação de teclas para uma janela específica (foca → tap → restaura foco)
  tapTo(vks, windowQuery) {
    const q = String(windowQuery).replace(/'/g, "''");
    const arr = '@(' + vks.join(',') + ')';
    this._send(`Send-KeysToWindow -Query '${q}' -Vks ${arr}`);
  }

  typeText(text) {
    const escaped = String(text).replace(/'/g, "''");
    const safe = escaped.replace(/([+^%~(){}\[\]])/g, '{$1}');
    this._send(`[System.Windows.Forms.SendKeys]::SendWait('${safe}')`);
  }

  // Clique de botão do mouse (Left|Right|Middle|X1|X2) na posição atual do cursor.
  click(btn) { this._send(`[Mouse]::Click('${btn}')`); }

  // "Chord": segura VKs de teclado, clica o botão do mouse, solta os VKs.
  // Permite combinações como Ctrl+Clique, Shift+Clique, Alt+Clique.
  chordClick(vks, btn) {
    for (const vk of vks) this._send(`[Kbd]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)`);
    this.click(btn);
    for (const vk of vks.slice().reverse()) this._send(`[Kbd]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)`);
  }
}
const kbd = new KeyboardBridge();

// ---------------------------------------------------------------
// Botões do mouse — aparecem nas mesmas listas de "tecla", mas são
// disparados como clique real (SendInput) em vez de keybd_event.
// ---------------------------------------------------------------
const MOUSE_BTN = {
  mouse_left:   'Left',
  mouse_right:  'Right',
  mouse_middle: 'Middle',
  mouse_x1:     'X1',   // botão lateral 1 (voltar)
  mouse_x2:     'X2',   // botão lateral 2 (avançar)
};
const MOUSE_BUTTONS_META = [
  { value: 'mouse_left',   label: '🖱 Clique esquerdo' },
  { value: 'mouse_right',  label: '🖱 Clique direito' },
  { value: 'mouse_middle', label: '🖱 Clique do meio' },
  { value: 'mouse_x1',     label: '🖱 Botão lateral 1 (voltar)' },
  { value: 'mouse_x2',     label: '🖱 Botão lateral 2 (avançar)' },
];
function mouseBtnOf(name) { return MOUSE_BTN[String(name).toLowerCase()]; }
function isMouseBtn(name) { return mouseBtnOf(name) !== undefined; }

// ---------------------------------------------------------------
// Controles contínuos — cada TIPO de controle tem uma função real
// apropriada ao seu uso, escolhida pelo campo bind.kind:
//
//   ABSOLUTOS (fader-v, fader-h, encoder) — value é a posição em [min,max]:
//     • system_volume → volume master do alto-falante (absoluto/preciso, Core Audio)
//     • mic_volume    → volume do microfone (absoluto/preciso, Core Audio)
//     • brightness    → brilho do monitor (absoluto, WMI)
//     • zoom          → zoom da Lupa do Windows (Win+= / Win+- proporcional)
//
//   RELATIVOS (scroll, drag-h, drag-v) — value é um delta por movimento:
//     • mouse_wheel   → roda de scroll REAL do Windows (vertical/horizontal)
//     • key_repeat    → cada tick de delta dispara keyPos/keyNeg
//
//   XY PAD (xy) — value é [x,y] normalizado 0..1:
//     • mouse_move    → move o cursor do mouse (como um trackpad)
//
// O valor pode chegar como número, como par [x,y] ou null (no 'end'); todas as
// funções abaixo validam o formato e ignoram com segurança o que não se aplica.
// ---------------------------------------------------------------
// Estrutura por controle: { lastValue, lastXY, lastPhase, lastSentAt }
const ctlState = new Map();
const CTL_MIN_INTERVAL_MS = 30;      // no máximo ~33 msgs/s aplicadas

// Resolve o VK de uma tecla (ou undefined se não existir)
function vkOrUndef(key) {
  if (!key) return undefined;
  const vk = VK[String(key).toLowerCase()];
  return (vk === undefined) ? undefined : vk;
}
// Dispara uma tecla N vezes, respeitando janela opcional
function tapKey(vk, times, window) {
  const n = Math.max(0, times);
  for (let k = 0; k < n; k++) {
    if (window) kbd.tapTo([vk], window);
    else        kbd.tap([vk]);
  }
}
// Dispara N vezes uma "tecla" que pode ser tecla de teclado OU botão do mouse.
// Retorna true se reconheceu o nome. Usado pelos binds contínuos (key_repeat).
function tapName(name, times, window) {
  const n = Math.max(0, times);
  const mb = mouseBtnOf(name);
  if (mb) { for (let k = 0; k < n; k++) kbd.click(mb); return true; }
  const vk = vkOrUndef(name);
  if (vk === undefined) return false;
  tapKey(vk, n, window);
  return true;
}
// Envia um snippet PowerShell envolto em try/catch, para que qualquer erro
// apareça no console do servidor como [ctl-err] (facilita diagnóstico).
function sendPS(cmd) {
  kbd._send(`try { ${cmd} } catch { Write-Host "[ctl-err] $($_.Exception.Message)" }`);
}

/**
 * Trata mensagens { action:'control_value', id, bind, value, phase }.
 * Retorna string descritiva. Bind desconhecido é aceito silenciosamente
 * (permite controles "visuais" sem função e clientes mais novos/antigos).
 */
function handleControlValue(msg) {
  const id = String(msg.id || '').slice(0, 80);
  const bind = msg.bind || {};
  const phase = msg.phase || 'move';
  const value = msg.value;
  const kind = bind && bind.kind;

  if (!id) throw new Error('control_value requer "id"');

  const prev = ctlState.get(id) || { lastValue: null, lastXY: null, lastPhase: null, lastSentAt: 0 };

  // begin: memoriza o ponto de partida (para binds relativos/delta)
  if (phase === 'begin') {
    prev.lastPhase = 'begin';
    prev.lastSentAt = Date.now();
    if (typeof value === 'number') prev.lastValue = value;
    if (Array.isArray(value))      prev.lastXY = value.slice(0, 2).map(Number);
    ctlState.set(id, prev);
    return `ctl ${id} begin`;
  }
  // end: para binds de volume absoluto, aplica o valor final exato (a posição
  // em que o dedo soltou), garantindo precisão. Os demais binds só registram.
  if (phase === 'end') {
    prev.lastPhase = 'end';
    prev.lastSentAt = Date.now();
    if (typeof value === 'number' && isFinite(value)) {
      if (kind === 'system_volume' || kind === 'mic_volume') {
        return bindAbsoluteVolume(id, prev, value, kind === 'mic_volume' ? 'mic' : 'speaker');
      }
      if (kind === 'brightness') return bindBrightness(id, prev, value);
    }
    ctlState.set(id, prev);
    return `ctl ${id} end`;
  }

  // Rate limit por controle (mantém o último valor para não perder continuidade)
  const now = Date.now();
  if (now - prev.lastSentAt < CTL_MIN_INTERVAL_MS) {
    if (typeof value === 'number') prev.lastValue = value;
    if (Array.isArray(value))      prev.lastXY = value.slice(0, 2).map(Number);
    ctlState.set(id, prev);
    return `ctl ${id} (throttled)`;
  }
  prev.lastSentAt = now;

  switch (kind) {
    case 'system_volume': return bindAbsoluteVolume(id, prev, value, 'speaker');
    case 'mic_volume':    return bindAbsoluteVolume(id, prev, value, 'mic');
    case 'brightness':    return bindBrightness(id, prev, value);
    case 'zoom':          return bindZoom(id, prev, value, bind);
    case 'key_repeat':    return bindKeyRepeat(id, prev, value, bind);
    case 'mouse_wheel':   return bindMouseWheel(id, prev, value, bind);
    case 'mouse_move':    return bindMouseMove(id, prev, value, bind);
    default:
      if (typeof value === 'number') prev.lastValue = value;
      if (Array.isArray(value))      prev.lastXY = value.slice(0, 2).map(Number);
      ctlState.set(id, prev);
      return `ctl ${id} (sem bind)`;
  }
}

// --- ABSOLUTO: volume do alto-falante ou do microfone (Core Audio, preciso) ---
// value: posição do fader/encoder em 0..100 (percent). Vai direto pro scalar 0..1.
function bindAbsoluteVolume(id, prev, value, device) {
  const v = Number(value);
  if (!isFinite(v)) { ctlState.set(id, prev); return `ctl ${id} vol (ignorado)`; }
  const pct = Math.max(0, Math.min(100, v));
  const scalar = (pct / 100).toFixed(3);
  const cls = device === 'mic' ? 'MicCtl' : 'AudioCtl';
  sendPS(`[${cls}]::SetScalar(${scalar})`);
  prev.lastValue = pct;
  ctlState.set(id, prev);
  return `ctl ${id} ${device === 'mic' ? 'mic' : 'vol'} → ${Math.round(pct)}%`;
}

// --- ABSOLUTO: brilho do monitor (WMI, absoluto) ---
// value: posição 0..100. Só envia quando muda ≥1% (WMI é mais lento que áudio).
function bindBrightness(id, prev, value) {
  const v = Number(value);
  if (!isFinite(v)) { ctlState.set(id, prev); return `ctl ${id} brilho (ignorado)`; }
  const pct = Math.round(Math.max(0, Math.min(100, v)));
  if (prev.lastValue != null && Math.abs(pct - prev.lastValue) < 1) {
    ctlState.set(id, prev);
    return `ctl ${id} brilho (sem mudança)`;
  }
  sendPS(`Set-Brightness -Percent ${pct}`);
  prev.lastValue = pct;
  ctlState.set(id, prev);
  return `ctl ${id} brilho → ${pct}%`;
}

// --- ABSOLUTO: zoom da Lupa do Windows ---
// A Lupa não tem "setter" de zoom; usamos Win+= (aproxima) / Win+- (afasta)
// proporcional à variação da posição. Requer a Lupa aberta (Win e "+").
function bindZoom(id, prev, value, bind) {
  const v = Number(value);
  if (!isFinite(v)) { ctlState.set(id, prev); return `ctl ${id} zoom (ignorado)`; }
  if (prev.lastValue == null) prev.lastValue = v;
  const step = Math.max(1, Number(bind.step) || 5);   // % de posição por passo de zoom
  const delta = v - prev.lastValue;
  const steps = Math.round(Math.abs(delta) / step);
  if (steps > 0) {
    // Win + "=" (0xBB) aproxima · Win + "-" (0xBD) afasta
    const combo = delta > 0 ? [VK.command, VK.equal] : [VK.command, VK.minus];
    const clamped = Math.min(steps, 6);
    for (let k = 0; k < clamped; k++) kbd.tap(combo);
    prev.lastValue = v;
  }
  ctlState.set(id, prev);
  return `ctl ${id} zoom ${delta >= 0 ? '+' : '−'} (${Math.round(v)}%)`;
}

// --- RELATIVO → teclas: cada tick de delta dispara keyPos/keyNeg ---
// value é um delta por movimento (scroll/drag/jog).
function bindKeyRepeat(id, prev, value, bind) {
  const v = Number(value);
  if (!isFinite(v)) { ctlState.set(id, prev); return `ctl ${id} (ignorado)`; }
  const step = Math.max(0.5, Number(bind.step) || 1);
  const ticks = Math.round(Math.abs(v) / step);
  if (ticks > 0) {
    tapName(v > 0 ? bind.keyPos : bind.keyNeg, Math.min(ticks, 8), bind.window);
  }
  prev.lastValue = v;
  ctlState.set(id, prev);
  return `ctl ${id} keyrepeat x${ticks}`;
}

// --- RELATIVO → roda de scroll REAL do Windows ---
// value é um delta (px). `step` = px por "notch" (120 unidades). invert/horizontal opcionais.
function bindMouseWheel(id, prev, value, bind) {
  const v = Number(value);
  if (!isFinite(v)) { ctlState.set(id, prev); return `ctl ${id} (ignorado)`; }
  const step = Math.max(1, Number(bind.step) || 6);
  const notches = Math.round(v / step);
  if (notches !== 0) {
    let units = Math.max(-10, Math.min(10, notches)) * 120;
    if (bind.invert) units = -units;
    if (bind.horizontal) sendPS(`[Mouse]::HWheel(${units})`);
    else                 sendPS(`[Mouse]::Wheel(${units})`);
  }
  prev.lastValue = v;
  ctlState.set(id, prev);
  return `ctl ${id} wheel ${notches}`;
}

// --- XY PAD → move o cursor do mouse (como trackpad) ---
// value é [x,y] em 0..1. Move relativo à variação de posição * sensibilidade (px).
function bindMouseMove(id, prev, value, bind) {
  if (!Array.isArray(value) || value.length < 2) { ctlState.set(id, prev); return `ctl ${id} (ignorado)`; }
  const x = Number(value[0]), y = Number(value[1]);
  if (!isFinite(x) || !isFinite(y)) { ctlState.set(id, prev); return `ctl ${id} (ignorado)`; }
  const sens = Math.max(1, Number(bind.sensitivity) || 700); // px por unidade do pad
  if (!Array.isArray(prev.lastXY)) prev.lastXY = [x, y];
  let dx = Math.round((x - prev.lastXY[0]) * sens);
  let dy = Math.round((y - prev.lastXY[1]) * sens);
  if (bind.invertX) dx = -dx;
  if (bind.invertY) dy = -dy;
  if (dx !== 0 || dy !== 0) sendPS(`[Mouse]::MoveBy(${dx}, ${dy})`);
  prev.lastXY = [x, y];
  ctlState.set(id, prev);
  return `ctl ${id} move dx=${dx} dy=${dy}`;
}

// ---------------------------------------------------------------
// Manipulador de ações
// ---------------------------------------------------------------
function loadShellAllowlist() {
  try {
    if (!fs.existsSync(SHELL_ALLOWLIST_PATH)) return [];
    return JSON.parse(fs.readFileSync(SHELL_ALLOWLIST_PATH, 'utf8'));
  } catch { return []; }
}

function handleAction(msg) {
  const { action } = msg;

  if (action === 'press_key') {
    // Botão do mouse → clique real (SendInput). Ignora "window" (o clique vai
    // para o que estiver sob o cursor).
    const mb = mouseBtnOf(msg.key);
    if (mb) {
      kbd.click(mb);
      return `press_key: ${msg.key} (clique)`;
    }
    const vk = vkOf(msg.key);
    if (msg.window) {
      kbd.tapTo([vk], msg.window);
      return `press_key: ${msg.key} → ${msg.window}`;
    }
    kbd.tap([vk]);
    return `press_key: ${msg.key}`;
  }

  if (action === 'shortcut') {
    if (!Array.isArray(msg.keys) || msg.keys.length < 2) {
      throw new Error('shortcut requer array "keys" com 2+ itens');
    }
    // Se houver botão(ões) de mouse na combinação, faz "chord": segura as teclas
    // de teclado, clica o mouse, solta as teclas (ex.: Ctrl+Clique). O foco de
    // janela não se aplica a cliques, então "window" é ignorado nesse caso.
    const mouseNames = msg.keys.filter(isMouseBtn);
    if (mouseNames.length) {
      const kbVks = msg.keys.filter(k => !isMouseBtn(k)).map(vkOf);
      for (const name of mouseNames) kbd.chordClick(kbVks, mouseBtnOf(name));
      return `shortcut: ${msg.keys.join('+')} (com clique)`;
    }
    const vks = msg.keys.map(vkOf);
    if (msg.window) {
      kbd.tapTo(vks, msg.window);
      return `shortcut: ${msg.keys.join('+')} → ${msg.window}`;
    }
    kbd.tap(vks);
    return `shortcut: ${msg.keys.join('+')}`;
  }

  if (action === 'launch') {
    const target = String(msg.target || '').trim();
    if (!target) throw new Error('launch requer "target"');

    // Aceita:
    //  1) Nome curto do App Paths (chrome, calc, notepad, firefox...)
    //  2) Caminho completo de .exe (com espaços): C:\Program Files\obs-studio\bin\64bit\obs64.exe
    //  3) AppID do Start Menu (UWP / apps modernos): shell:AppsFolder\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App
    //  4) URL http/https
    const isAppName  = /^[a-zA-Z0-9._-]+$/.test(target);
    const isExePath  = /^[a-zA-Z]:\\[^<>|?*]+\.(exe|lnk|bat|cmd)$/i.test(target);
    const isAppsFolder = /^shell:AppsFolder\\[a-zA-Z0-9._!+\-]+$/i.test(target);
    const isUrl      = /^https?:\/\/[^\s"']+$/.test(target);

    if (!isAppName && !isExePath && !isAppsFolder && !isUrl) {
      throw new Error(`launch target inválido: ${target}`);
    }

    if (isExePath) {
      // Executa o .exe usando a própria pasta como cwd (/D).
      // Alguns apps (OBS, NinjaTrader, jogos, etc.) procuram arquivos relativos
      // ao próprio diretório e falham se forem lançados de outra pasta.
      const workdir = path.dirname(target);
      exec(`start "" /D "${workdir}" "${target}"`, { windowsHide: true });
    } else if (isAppsFolder) {
      // UWP / apps modernos precisam do explorer para abrir via shell:
      exec(`explorer.exe "${target}"`, { windowsHide: true });
    } else {
      exec(`start "" "${target}"`, { windowsHide: true });
    }
    return `launch: ${target}`;
  }

  if (action === 'open_url') {
    const url = String(msg.url || '').trim();
    if (!/^https?:\/\/[^\s"']+$/.test(url)) throw new Error('open_url exige http(s) válido');
    exec(`start "" "${url}"`, { windowsHide: true });
    return `open_url: ${url}`;
  }

  if (action === 'type_text') {
    const text = String(msg.text || '');
    if (!text) throw new Error('type_text exige "text"');
    if (text.length > 500) throw new Error('type_text limitado a 500 chars');
    kbd.typeText(text);
    return `type_text: ${text.slice(0, 40)}...`;
  }

  if (action === 'widget') {
    // Widgets são visuais — não disparam nada no host
    return `widget: ${msg.widget || '?'} (sem ação no host)`;
  }

  if (action === 'mic') {
    // Controle do microfone padrão do Windows via Core Audio.
    // mode: 'toggle' (padrão), 'on' (unmute), 'off' (mute)
    const mode = String(msg.mode || 'toggle');
    if (mode === 'toggle')      kbd._send(`$r = [MicCtl]::Toggle(); Write-Host "mic mute = $r"`);
    else if (mode === 'off')    kbd._send(`[MicCtl]::Set($true); Write-Host "mic mute = true"`);
    else if (mode === 'on')     kbd._send(`[MicCtl]::Set($false); Write-Host "mic mute = false"`);
    else throw new Error('mic mode inválido: ' + mode);
    return `mic: ${mode}`;
  }

  if (action === 'play_audio') {
    // Toca um arquivo de áudio no PC (soundboard) via MCI no keybridge.
    // mode: 'play' (sobrepõe) | 'restart' (para tudo e toca) | 'stop' (para tudo)
    const mode = String(msg.mode || 'play');
    if (mode === 'stop') {
      kbd._send('Stop-Audio');
      return 'play_audio: stop';
    }
    if (mode !== 'play' && mode !== 'restart') {
      throw new Error('play_audio mode inválido: ' + mode);
    }

    // src aceita:
    //  1) /icons/<arquivo>.<ext>  (upload feito pelo editor, salvo em icons/)
    //  2) caminho completo no PC   C:\sons\alerta.mp3
    const src = String(msg.src || '').trim();
    let filePath;
    if (/^\/icons\/[a-zA-Z0-9._-]+\.(mp3|wav|ogg|m4a|aac)$/i.test(src)) {
      filePath = path.join(ICONS_DIR, src.slice('/icons/'.length));
    } else if (/^[a-zA-Z]:\\[^<>|?*]+\.(mp3|wav|ogg|m4a|aac|wma|flac)$/i.test(src)) {
      filePath = src;
    } else {
      throw new Error('play_audio src inválido: ' + src);
    }
    if (!fs.existsSync(filePath)) throw new Error('áudio não encontrado: ' + src);

    // volume opcional 0..100 → 0..1000 (unidades MCI); ausente = não altera (-1)
    let volArg = -1;
    if (msg.volume != null && isFinite(Number(msg.volume))) {
      const pct = Math.max(0, Math.min(100, Number(msg.volume)));
      volArg = Math.round(pct * 10);
    }
    const escaped = filePath.replace(/'/g, "''");
    kbd._send(`Play-Audio -Path '${escaped}' -Volume ${volArg} -Mode '${mode}'`);
    return `play_audio: ${src} (${mode})`;
  }

  if (action === 'control_value') {
    return handleControlValue(msg);
  }

  if (action === 'shell') {
    // Comandos precisam estar cadastrados em shell-allowlist.json (array de strings)
    const cmd = String(msg.cmd || '').trim();
    const allow = loadShellAllowlist();
    if (!allow.includes(cmd)) {
      throw new Error(`shell não autorizado: ${cmd} (adicione em shell-allowlist.json)`);
    }
    exec(cmd, { windowsHide: true });
    return `shell: ${cmd}`;
  }

  throw new Error(`Ação desconhecida: ${action}`);
}

// ---------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------
function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return { grid: { cols: 4, rows: 3 }, pages: [] };
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}
function writeConfig(cfg) {
  // Faz backup rotativo do último config
  if (fs.existsSync(CONFIG_PATH)) {
    fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + '.bak');
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

// ---------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.svg':  'image/svg+xml',
  '.webp': 'image/webp',
  '.ico':  'image/x-icon',
  '.mp4':  'video/mp4',
  '.webm': 'video/webm',
  '.mp3':  'audio/mpeg',
  '.wav':  'audio/wav',
  '.ogg':  'audio/ogg',
  '.m4a':  'audio/mp4',
  '.aac':  'audio/aac',
};

function serveFile(res, filePath, statusCode = 200) {
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(statusCode, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

function readBody(req, limitBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('payload muito grande')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// ---------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------
function getSystemStats() {
  return new Promise(resolve => {
    // typeperf é embutido no Windows e mais leve que WMI
    exec(
      'typeperf "\\Processor(_Total)\\% Processor Time" "\\Memory\\Available MBytes" -sc 1',
      { windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err) return resolve({ cpu: null, memAvailMB: null });
        // stdout tem cabeçalho + 1 linha de dados
        const line = stdout.split('\n').find(l => l.startsWith('"'));
        if (!line) return resolve({ cpu: null, memAvailMB: null });
        const parts = line.split(',').map(s => s.replace(/"/g, '').trim());
        // parts: [timestamp, cpu, memMB]
        const cpu = parseFloat(parts[1]);
        const mem = parseFloat(parts[2]);
        resolve({ cpu: isFinite(cpu) ? cpu : null, memAvailMB: isFinite(mem) ? mem : null });
      }
    );
  });
}

// ---------------------------------------------------------------
// Hardware ao vivo (visores animados): CPU, RAM, disco, rede, GPU,
// temperaturas. Amostragem PREGUIÇOSA: só roda enquanto algum cliente
// pediu /api/widgets/hw nos últimos 30s, e todos compartilham o mesmo
// cache — 10 visores na tela não disparam 10 processos.
//  - CPU/RAM: módulo os do Node (sem processo externo).
//  - Disco:  fs.promises.statfs (Node ≥18.15) no drive do sistema.
//  - Rede:   `netstat -e` (bytes totais) → diferença por segundo.
//  - GPU:    `nvidia-smi` (só NVIDIA; sem ela, fica null).
//  - Temp. CPU: LibreHardwareMonitor/OpenHardwareMonitor via WMI (se
//    estiverem abertos) → senão ACPI (MSAcpi_ThermalZoneTemperature,
//    nem todo PC expõe). Sem sensor = null. Nunca inventa valor.
// ---------------------------------------------------------------
const os = require('os');
const hw = {
  cpu: null, ramPct: null, ramUsedGB: null, ramTotalGB: null,
  diskPct: null, diskFreeGB: null, netDown: null, netUp: null,
  gpu: null, gpuTemp: null, gpuMemPct: null, gpuName: null,
  cpuTemp: null, cpuTempSrc: null, ts: 0,
};
let hwWantedAt = 0, hwFastTimer = null, hwSlowTimer = null;
let hwLastCpu = null, hwLastNet = null;

function hwCpuPercent() {
  let idle = 0, total = 0;
  os.cpus().forEach(c => { for (const k in c.times) total += c.times[k]; idle += c.times.idle; });
  const prev = hwLastCpu; hwLastCpu = { idle, total };
  if (!prev) return null;
  const dt = total - prev.total, di = idle - prev.idle;
  return dt > 0 ? Math.max(0, Math.min(100, (1 - di / dt) * 100)) : null;
}
function hwExec(cmd, timeout = 4000) {
  return new Promise(resolve => {
    exec(cmd, { windowsHide: true, timeout }, (err, stdout) => resolve(err ? null : String(stdout || '')));
  });
}
async function hwSampleFast() {
  hw.cpu = hwCpuPercent();
  const tot = os.totalmem(), free = os.freemem();
  hw.ramTotalGB = tot / 1073741824;
  hw.ramUsedGB  = (tot - free) / 1073741824;
  hw.ramPct     = tot ? ((tot - free) / tot) * 100 : null;
  try {
    if (fs.promises.statfs) {
      const root = process.platform === 'win32' ? ((process.env.SystemDrive || 'C:') + '\\') : '/';
      const s = await fs.promises.statfs(root);
      const total = s.blocks * s.bsize, avail = s.bavail * s.bsize;
      hw.diskFreeGB = avail / 1073741824;
      hw.diskPct = total ? ((total - avail) / total) * 100 : null;
    }
  } catch { /* sem statfs */ }
  if (process.platform === 'win32') {
    const out = await hwExec('netstat -e', 3000);
    // Primeira linha com dois números grandes = bytes recebidos / enviados
    const line = out && out.split(/\r?\n/).find(l => /\d{4,}\s+\d{4,}\s*$/.test(l));
    if (line) {
      const [rx, tx] = line.trim().split(/\s+/).slice(-2).map(Number);
      const now = Date.now();
      if (hwLastNet && now > hwLastNet.t && rx >= hwLastNet.rx && tx >= hwLastNet.tx) {
        const sec = (now - hwLastNet.t) / 1000;
        hw.netDown = (rx - hwLastNet.rx) / sec;
        hw.netUp   = (tx - hwLastNet.tx) / sec;
      }
      hwLastNet = { rx, tx, t: now };
    }
  }
  hw.ts = Date.now();
}
const HW_TEMP_PS = `
$t=$null; $src=$null
foreach ($ns in 'root/LibreHardwareMonitor','root/OpenHardwareMonitor') {
  if ($t) { break }
  try {
    $s = Get-CimInstance -Namespace $ns -ClassName Sensor -ErrorAction Stop |
      Where-Object { $_.SensorType -eq 'Temperature' -and $_.Identifier -match 'cpu' }
    $pk = $s | Where-Object { $_.Name -match 'Package|Tctl|Tdie' }
    if (-not $pk) { $pk = $s }
    if ($pk) { $t = ($pk | Measure-Object -Property Value -Maximum).Maximum; $src = if ($ns -match 'Libre') {'lhm'} else {'ohm'} }
  } catch {}
}
if (-not $t) {
  try {
    $z = Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop
    if ($z) { $t = (($z | Measure-Object -Property CurrentTemperature -Maximum).Maximum / 10) - 273.15; $src = 'acpi' }
  } catch {}
}
if ($t -and $t -gt 0 -and $t -lt 130) { '{0}|{1}' -f [math]::Round($t,1), $src } else { 'null|' }
`.trim();
async function hwSampleSlow() {
  if (process.platform !== 'win32') return;
  const [smi, temp] = await Promise.all([
    hwExec('nvidia-smi --query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total,name --format=csv,noheader,nounits', 4000),
    // -EncodedCommand (UTF-16LE base64) evita qualquer problema de aspas/quebras de linha
    hwExec(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(HW_TEMP_PS, 'utf16le').toString('base64')}`, 8000),
  ]);
  if (smi && smi.trim()) {
    const [u, t, mu, mt, ...name] = smi.trim().split(/\r?\n/)[0].split(',').map(s => s.trim());
    hw.gpu = isFinite(+u) ? +u : null;
    hw.gpuTemp = isFinite(+t) ? +t : null;
    hw.gpuMemPct = (isFinite(+mu) && +mt > 0) ? (+mu / +mt) * 100 : null;
    hw.gpuName = name.join(',') || null;
  } else { hw.gpu = hw.gpuTemp = hw.gpuMemPct = null; }
  const m = temp && temp.trim().match(/^([\d.]+|null)\|(\w*)/m);
  if (m && m[1] !== 'null') { hw.cpuTemp = +m[1]; hw.cpuTempSrc = m[2] || null; }
  else { hw.cpuTemp = null; hw.cpuTempSrc = null; }
}
function hwEnsureRunning() {
  hwWantedAt = Date.now();
  if (hwFastTimer) return;
  const stopIfIdle = () => {
    if (Date.now() - hwWantedAt > 30000) {
      clearInterval(hwFastTimer); clearInterval(hwSlowTimer);
      hwFastTimer = hwSlowTimer = null; hwLastCpu = null; hwLastNet = null;
      return true;
    }
    return false;
  };
  hwCpuPercent();                                           // 1ª leitura só prepara a base…
  setTimeout(() => hwSampleFast().catch(() => {}), 400);    // …e a 2ª já dá o uso real
  hwSampleSlow().catch(() => {});
  hwFastTimer = setInterval(() => { if (!stopIfIdle()) hwSampleFast().catch(() => {}); }, 2000);
  hwSlowTimer = setInterval(() => { if (!stopIfIdle()) hwSampleSlow().catch(() => {}); }, 6000);
}

function getMediaNowPlaying() {
  return new Promise(resolve => {
    // Usa a SMTC do Windows (API assíncrona WinRT) via PowerShell
    const ps = `
$ErrorActionPreference = 'Stop'
try {
  [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime] > $null
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | ? { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
  function Await($op, $t) {
    $task = $asTaskGeneric.MakeGenericMethod($t).Invoke($null, @($op))
    $task.Wait(-1) | Out-Null
    $task.Result
  }
  $mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $s = $mgr.GetCurrentSession()
  if ($s -eq $null) { '{}' } else {
    $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    $info = @{ title = $props.Title; artist = $props.Artist; album = $props.AlbumTitle; app = $s.SourceAppUserModelId }
    $info | ConvertTo-Json -Compress
  }
} catch { '{}' }
`;
    execFile('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true, timeout: 3500 },
      (err, stdout) => {
        try { resolve(JSON.parse((stdout || '{}').trim() || '{}')); }
        catch { resolve({}); }
      }
    );
  });
}
const { execFile } = require('child_process');

// ---------------------------------------------------------------
// Lista janelas visíveis do usuário (para o editor)
// ---------------------------------------------------------------
function listOpenWindows() {
  return new Promise(resolve => {
    execFile('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
       "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object @{n='process';e={$_.ProcessName}}, @{n='title';e={$_.MainWindowTitle}} | ConvertTo-Json -Compress"],
      { windowsHide: true, timeout: 5000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        try {
          const t = (stdout || '').trim();
          if (!t) return resolve([]);
          const p = JSON.parse(t);
          resolve(Array.isArray(p) ? p : [p]);
        } catch { resolve([]); }
      }
    );
  });
}

// ---------------------------------------------------------------
// Busca de apps instalados via Get-StartApps + varredura de Start Menu
// Retorna [{ name, target }] onde target pode ser um caminho .exe/.lnk
// ou "shell:AppsFolder\<AppID>" para UWP.
// ---------------------------------------------------------------
function searchInstalledApps(query) {
  return new Promise(resolve => {
    const q = String(query || '').trim().replace(/'/g, "''");
    const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$results = @()

# 1) Apps do Menu Iniciar (UWP + clássicos que aparecem no Start)
$apps = Get-StartApps | Where-Object { $_.Name -like '*${q}*' } | Select-Object -First 30
foreach ($a in $apps) {
  $target = 'shell:AppsFolder\\' + $a.AppID
  $results += [PSCustomObject]@{ name = $a.Name; target = $target; kind = 'start' }
}

# 2) Atalhos .lnk em Start Menu (User + AllUsers) — resolve para o .exe alvo
$paths = @(
  [Environment]::GetFolderPath('StartMenu'),
  [Environment]::GetFolderPath('CommonStartMenu')
)
$sh = New-Object -ComObject WScript.Shell
foreach ($base in $paths) {
  if (-not (Test-Path $base)) { continue }
  $lnks = Get-ChildItem -Path $base -Recurse -Filter *.lnk -ErrorAction SilentlyContinue |
          Where-Object { $_.BaseName -like '*${q}*' } | Select-Object -First 30
  foreach ($lnk in $lnks) {
    try {
      $sc = $sh.CreateShortcut($lnk.FullName)
      if ($sc.TargetPath -and $sc.TargetPath.ToLower().EndsWith('.exe') -and (Test-Path $sc.TargetPath)) {
        $results += [PSCustomObject]@{ name = $lnk.BaseName; target = $sc.TargetPath; kind = 'exe' }
      }
    } catch {}
  }
}

# Remove duplicados por target, limita a 25
$results | Sort-Object name -Unique | Select-Object -First 25 | ConvertTo-Json -Compress
`;
    execFile('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        try {
          const txt = (stdout || '').trim();
          if (!txt) return resolve([]);
          const parsed = JSON.parse(txt);
          resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch { resolve([]); }
      }
    );
  });
}

// ---------------------------------------------------------------
// HTTP router
// ---------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  // Página principal (iPad)
  if (url === '/' || url === '/index.html') {
    return serveFile(res, path.join(ROOT, 'index.html'));
  }

  // Editor
  if (url === '/editor' || url === '/editor.html') {
    return serveFile(res, path.join(ROOT, 'editor.html'));
  }

  // Ícone do app (aba do navegador e "Adicionar à Tela de Início" no iPad)
  if (url === '/favicon.ico')          return serveFile(res, path.join(ROOT, 'assets', 'icon.ico'));
  if (url === '/apple-touch-icon.png' || url === '/icon.png') return serveFile(res, path.join(ROOT, 'assets', 'icon-180.png'));

  // QR code (SVG) de um endereço — usado na tela "Conectar iPad" do editor
  if (url === '/api/qr') {
    const text = new URL(req.url, 'http://x').searchParams.get('text') || '';
    if (!/^https?:\/\/[\w.:\-\/]{1,200}$/.test(text)) { res.writeHead(400); res.end('texto inválido'); return; }
    const qr = require('qrcode-generator')(0, 'M');
    qr.addData(text); qr.make();
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    res.end(qr.createSvgTag({ cellSize: 8, margin: 2, scalable: true }));
    return;
  }

  // Informações do servidor: nome, versão, endereços para abrir no iPad
  if (url === '/api/info') {
    const pkg = (() => { try { return require('./package.json'); } catch { return {}; } })();
    refreshPrimaryIp().then(() => json(res, { name: APP_NAME, version: pkg.version || null, port: PORT, lan: lanAddresses(), dataDir: DATA_DIR }));
    return;
  }

  // API: config
  if (url === '/api/config' && req.method === 'GET') {
    try { return json(res, readConfig()); }
    catch (e) { return json(res, { error: e.message }, 500); }
  }
  if (url === '/api/config' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      if (!body || !Array.isArray(body.pages)) throw new Error('formato inválido');
      writeConfig(body);
      broadcast({ type: 'config_updated' });
      return json(res, { ok: true });
    } catch (e) { return json(res, { error: e.message }, 400); }
  }

  // API: meta (teclas, ações, variants, binds)
  if (url === '/api/meta') {
    return json(res, {
      keys: AVAILABLE_KEYS,
      actions: ['press_key', 'shortcut', 'launch', 'open_url', 'type_text', 'shell', 'widget', 'mic', 'play_audio', 'control_value'],
      widgets: ['clock', 'system', 'media'],
      variants: ['button', 'toggle', 'visor', 'encoder', 'fader-v', 'fader-h', 'drag-h', 'drag-v', 'scroll', 'xy'],
      visorSources: ['clock', 'system', 'cpu', 'ram', 'gpu', 'cpu-temp', 'gpu-temp', 'disk', 'net', 'media', 'image', 'video', 'live-timer', 'viewers', 'bitrate', 'dropped-frames', 'obs-status', 'telemetry'],
      visorStyles: ['number', 'gauge', 'spark', 'thermo', 'analog'],
      controlBinds: ['system_volume', 'mic_volume', 'brightness', 'zoom', 'key_repeat', 'mouse_wheel', 'mouse_move'],
      mouseButtons: MOUSE_BUTTONS_META,
    });
  }

  // API: upload de ícone (base64)
  if (url === '/api/icons' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const m = String(body.dataUrl || '').match(/^data:(image|video|audio)\/([\w.+-]+);base64,(.+)$/);
      if (!m) throw new Error('dataUrl inválida');
      const kind = m[1], sub = m[2].toLowerCase();
      const isVideo = kind === 'video';
      const isAudio = kind === 'audio';
      const IMG = { 'png':'png', 'jpeg':'jpg', 'jpg':'jpg', 'gif':'gif', 'svg+xml':'svg', 'webp':'webp' };
      const VID = { 'mp4':'mp4', 'webm':'webm' };
      const AUD = { 'mpeg':'mp3', 'mp3':'mp3', 'wav':'wav', 'x-wav':'wav', 'wave':'wav', 'vnd.wave':'wav', 'ogg':'ogg', 'mp4':'m4a', 'x-m4a':'m4a', 'm4a':'m4a', 'aac':'aac' };
      const ext = isAudio ? AUD[sub] : isVideo ? VID[sub] : IMG[sub];
      if (!ext) throw new Error('formato não suportado: ' + kind + '/' + sub);
      const buf = Buffer.from(m[3], 'base64');
      const limit = (isVideo || isAudio) ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
      if (buf.length > limit) throw new Error((isVideo || isAudio) ? 'arquivo > 8MB' : 'ícone > 2MB');
      const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
      const filename = `${hash}.${ext}`;
      fs.writeFileSync(path.join(ICONS_DIR, filename), buf);
      return json(res, { ok: true, url: `/icons/${filename}` });
    } catch (e) { return json(res, { error: e.message }, 400); }
  }

  // Serve ícones estáticos
  if (url.startsWith('/icons/')) {
    const fname = url.slice('/icons/'.length);
    if (!/^[a-zA-Z0-9._-]+$/.test(fname)) { res.writeHead(400); res.end('nome inválido'); return; }
    return serveFile(res, path.join(ICONS_DIR, fname));
  }

  // Widgets
  if (url === '/api/widgets/system') return json(res, await getSystemStats());
  if (url === '/api/widgets/hw') { hwEnsureRunning(); return json(res, hw); }
  if (url === '/api/widgets/media')  return json(res, await getMediaNowPlaying());

  // Estado atual do PC (volume/mute/mic/brilho) — usado pelo cliente para
  // sincronizar os controles no momento em que a página é aberta.
  if (url === '/api/state') {
    const st = await kbd.getState();
    return json(res, st || {});
  }

  // Busca de apps instalados (Menu Iniciar) — usado pelo editor
  if (url.startsWith('/api/apps/search')) {
    const q = new URL(req.url, 'http://x').searchParams.get('q') || '';
    return json(res, await searchInstalledApps(q));
  }

  // Lista de janelas abertas no momento — para o campo "Enviar para janela"
  if (url === '/api/windows') {
    return json(res, await listOpenWindows());
  }

  // Ação teste (usado pelo editor)
  if (url === '/api/test-action' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const result = handleAction(body);
      return json(res, { ok: true, result });
    } catch (e) { return json(res, { error: e.message }, 400); }
  }

  res.writeHead(404); res.end('Not found');
});

// ---------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------
const wss = new WebSocket.Server({ server });
wss.on('error', () => {});   // erros de listen (ex.: porta em uso) são tratados em server.on('error')

function broadcast(obj) {
  const s = JSON.stringify(obj);
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(s); });
}

wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress;
  console.log(`[WS] cliente conectado: ${ip}`);
  ws.send(JSON.stringify({ ok: true, msg: 'conectado ao Tio Gu Deck' }));

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return ws.send(JSON.stringify({ ok: false, error: 'JSON inválido' })); }

    try {
      const result = handleAction(msg);
      console.log(`[OK] ${result}`);
      ws.send(JSON.stringify({ ok: true, result }));
    } catch (err) {
      console.error(`[ERR] ${err.message}`);
      ws.send(JSON.stringify({ ok: false, error: err.message }));
    }
  });

  ws.on('close', () => console.log(`[WS] desconectado: ${ip}`));
});

/* Endereços IPv4 da rede local (para mostrar "abra isto no iPad"). */
/* O IP certo é o da placa que o Windows usa para sair para a rede (a do
   roteador/Wi-Fi). Descobrimos qual é "conectando" um socket UDP a um IP
   externo: isso NÃO envia nenhum pacote, só pede ao sistema a rota e devolve
   o endereço local usado. Placas virtuais (VirtualBox 192.168.56.x, Hyper-V,
   WSL, VPN…) ficam por último, marcadas como `virtual`. */
let primaryIp = null;
function refreshPrimaryIp() {
  return new Promise(resolve => {
    try {
      const s = require('dgram').createSocket('udp4');
      const done = ip => { try { s.close(); } catch {} if (ip) primaryIp = ip; resolve(primaryIp); };
      s.on('error', () => done(null));
      s.connect(53, '8.8.8.8', () => { try { done(s.address().address); } catch { done(null); } });
      setTimeout(() => done(null), 1500);
    } catch { resolve(primaryIp); }
  });
}
refreshPrimaryIp();
setInterval(refreshPrimaryIp, 30000).unref();

const VIRTUAL_NAME = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|Loopback|docker|Host-Only|Radmin|Hamachi|ZeroTier|Tailscale|TAP|VPN/i;
const VIRTUAL_NET  = /^(192\.168\.56\.|192\.168\.99\.|172\.(1[6-9]|2\d|3[01])\.)/;   // VirtualBox, docker-machine, Hyper-V/WSL/Docker
function lanAddresses() {
  const out = [];
  const ifs = require('os').networkInterfaces();
  for (const [name, list] of Object.entries(ifs)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const primary = a.address === primaryIp;
      const virtual = !primary && (VIRTUAL_NAME.test(name) || VIRTUAL_NET.test(a.address));
      out.push({ name, address: a.address, url: `http://${a.address}:${PORT}`, primary, virtual });
    }
  }
  // Principal primeiro, depois as "reais", virtuais por último
  out.sort((x, y) => (y.primary - x.primary) || (x.virtual - y.virtual));
  return out;
}
function openInBrowser(url) {
  if (process.platform === 'win32') exec(`start "" "${url}"`, { windowsHide: true });
  else if (process.platform === 'darwin') exec(`open "${url}"`);
  else exec(`xdg-open "${url}"`);
}

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    // Já tem um Tio Gu Deck rodando: só abre o editor dele e sai (instância única)
    console.log(`${APP_NAME} já está rodando na porta ${PORT}.`);
    if (ARGS.has('--open')) openInBrowser(`http://localhost:${PORT}/editor?conectar=1`);
    setTimeout(() => process.exit(0), 300);
    return;
  }
  console.error('[server]', err);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', async () => {
  await refreshPrimaryIp();
  const pkg = (() => { try { return require('./package.json'); } catch { return {}; } })();
  console.log(`\n${APP_NAME} ${pkg.version || ''} rodando — feche esta janela para desligar.\n`);
  console.log(`  Editor (neste PC):  http://localhost:${PORT}/editor`);
  const lan = lanAddresses();
  if (lan.length) lan.forEach((a, i) => console.log(`  ${i === 0 ? 'No iPad/celular:   ' : '  (outra placa)    '} ${a.url}${a.virtual ? '  (placa virtual — provavelmente não é esta)' : ''}`));
  else console.log(`  No iPad/celular:    http://<IP-deste-PC>:${PORT}`);
  console.log(`  Dados salvos em:    ${DATA_DIR}\n`);
  // Na primeira vez abre direto a tela "Conectar iPad" (endereço + QR code)
  if (ARGS.has('--open')) openInBrowser(`http://localhost:${PORT}/editor${FIRST_RUN ? '?conectar=1' : ''}`);
});
