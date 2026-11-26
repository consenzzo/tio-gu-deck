# CLAUDE.md

Guia para agentes de código trabalhando neste repositório.

## Rodar

```powershell
npm start
```

Serve HTTP + WebSocket na porta 3000 (`TIOGU_PORT` muda). `--open` abre o editor no navegador. Se já houver uma instância na porta, a nova só abre o editor e sai (instância única).

Nome do produto: **Tio Gu Deck** (não usar "Stream Deck" na interface — marca da Elgato; os nomes dos aparelhos só aparecem nos modelos de layout).

- `http://localhost:3000`          — cliente (iPad Safari na LAN)
- `http://localhost:3000/editor`   — editor visual (abrir no PC)

Sem build step, sem testes, sem linter.

## Arquitetura

Quatro arquivos fazem tudo (+ `assets/` com o ícone, `config.example.json` e `installer/`):

**`server.js`** — processo Node que:
1. Serve `index.html`, `editor.html`, uploads em `/icons/*`, `/favicon.ico` e `/apple-touch-icon.png` (de `assets/`) na porta 3000.
2. Aceita WebSocket na mesma porta. Quando o editor salva, faz broadcast `{type:'config_updated'}` e o cliente iPad recarrega sozinho.
3. Faz spawn de **1** processo PowerShell rodando `keybridge.ps1` (persistente).
4. Expõe REST:
   - `GET  /api/config` / `POST /api/config` — lê/salva `config.json` (com backup `.bak`).
   - `GET  /api/meta` — teclas suportadas + tipos de ação + tipos de widget.
   - `GET  /api/qr?text=<url>` — QR code em SVG (lib `qrcode-generator`, sem dependências) para a tela "📱 Conectar iPad" do editor, que abre sozinha na primeira execução (`/editor?conectar=1`).
   - `GET  /api/info` — nome, versão, porta, endereços IPv4 da LAN (mostrados no editor em "Conectar iPad") e pasta de dados.
   - `POST /api/icons` — upload de imagem base64 → devolve `/icons/<hash>.<ext>`.
   - `GET  /api/widgets/system` — CPU% + RAM livre (via `typeperf`).
   - `GET  /api/widgets/media`  — mídia tocando (SMTC/WinRT).
   - `GET  /api/widgets/hw`     — hardware ao vivo p/ visores animados: CPU/RAM (módulo `os`), disco (`fs.statfs`), rede (`netstat -e`), GPU + temp. GPU (`nvidia-smi`, só NVIDIA), temp. CPU (LibreHardwareMonitor/OpenHardwareMonitor via WMI → senão ACPI). Amostragem preguiçosa com cache compartilhado; para 30s depois do último pedido. Sem sensor = `null`.
   - `GET  /api/apps/search?q=` — apps do Menu Iniciar (Get-StartApps + varredura de .lnk).
   - `GET  /api/windows` — janelas abertas com título e nome do processo.
   - `POST /api/test-action` — dispara uma ação (usado pelo botão "Testar" do editor).

**`keybridge.ps1`** — script PowerShell persistente. Faz `Add-Type` uma vez para:
- `[Kbd]` — `user32::keybd_event` (VKs de teclado).
- `[Win]` — foco/janela (`SetForegroundWindow`, `AttachThreadInput` etc.).
- `[MicCtl]` — Core Audio (COM) para mute/toggle do microfone padrão.

Depois entra em loop `[Console]::In.ReadLine()` executando cada linha via `Invoke-Expression`. Node manda comandos simples via stdin (`[Kbd]::keybd_event(...)`, `Send-KeysToWindow ...`, `[MicCtl]::Toggle()`).

**`index.html`** — cliente SPA. Mantém a tela do aparelho ligada (`Awake`): Screen Wake Lock quando há contexto seguro, senão um vídeo mudo minúsculo em loop (data URI) — ativa no primeiro toque, religa no `visibilitychange`, preferência em `localStorage` (`sd.keepAwake`). Busca `/api/config` no boot e a cada `config_updated`. Grade CSS adaptativa por página. Suporta ícones emoji **ou** `/icons/xxx.png`. Renderiza widgets como células ao vivo.

**`editor.html`** — servido em `/editor`. Sidebar de páginas (drag para reordenar). Grade central com drag-drop entre slots (cada página tem seu próprio tamanho). Inspector à direita com todos os tipos de ação, upload de ícone, busca de app, seletor de janela alvo, e "Copiar p/ outra página". `Ctrl+S` salva.

## Ações suportadas

JSON enviado via WebSocket ao pressionar um botão:

- `{action:'press_key', key:'f13'}` — tecla única.
- `{action:'shortcut', keys:['control','shift','m']}` — combinação.
  - Ambos aceitam **`window`** opcional: `{action:'shortcut', keys:[...], window:'obs64'}` foca a janela → dispara → devolve o foco.
  - **Botões do mouse**: `key`/`keys` também aceitam `mouse_left`, `mouse_right`, `mouse_middle`, `mouse_x1`, `mouse_x2`. São disparados como clique real (SendInput, `[Mouse]::Click`) na posição atual do cursor. Em `shortcut`, teclas de teclado + um botão viram "chord" (ex.: `['control','mouse_left']` = Ctrl+Clique); `window` é ignorado para cliques. Também valem como `keyPos`/`keyNeg` no bind `key_repeat`. Aparecem nas comboboxes do editor via `/api/meta.mouseButtons`.
- `{action:'launch', target:'<val>'}` — abre app/URL. Aceita:
  - Nome curto (`chrome`, `calc`, `notepad`) — via App Paths do registro.
  - Caminho completo `.exe` — usa `start /D "<pasta>"` para setar o cwd (necessário pro OBS/NinjaTrader).
  - `shell:AppsFolder\<AppID>` — apps modernos/UWP.
  - URL `http(s)://…`.
- `{action:'open_url', url:'https://…'}` — abre URL no navegador padrão.
- `{action:'type_text', text:'olá'}` — SendKeys (máx 500 chars).
- `{action:'shell', cmd:'...'}` — comando externo; precisa constar em `shell-allowlist.json`.
- `{action:'widget', widget:'clock'|'system'|'media'}` — célula visual, não dispara nada no host.
  - Visores (`variant:'visor'`) usam `source` (`clock`, `system`, `cpu`, `ram`, `gpu`, `cpu-temp`, `gpu-temp`, `disk`, `net`, `media`, `image`, `video`, `live-timer`…) e `style` opcional: `gauge` (medidor circular), `spark` (gráfico), `thermo` (termômetro), `number`, e `analog` para o relógio. Implementado em `makeLiveVisor`/`updateLiveVisor` no `index.html`.
- `{action:'mic', mode:'toggle'|'on'|'off'}` — controla o microfone padrão do Windows via Core Audio.
- `{action:'play_audio', src, mode:'play'|'restart'|'stop', volume}` — toca um arquivo de som no PC (soundboard) pela saída padrão. `src` é `/icons/<hash>.mp3|wav|…` (upload pelo editor, aceito por `/api/icons`) ou um caminho completo (`C:\sons\x.mp3`). `mode`: `play` sobrepõe, `restart` para tudo e toca do início, `stop` só para. `volume` 0–100. Implementado via MCI (`winmm.dll::mciSendString`) nos tipos `[SdAudio]` do `keybridge.ps1` (funções `Play-Audio`/`Stop-Audio`).
- `{action:'control_value', id, bind, value, phase}` — controles contínuos (fader, encoder, scroll, drag, XY pad). O cliente envia `phase:'begin'|'move'|'end'`; o servidor aplica a função definida em `bind.kind`. `value` pode ser número (faders/encoder = posição 0–100; scroll/drag = delta) ou `[x,y]` 0–1 (XY pad).

### Binds de controle contínuo (bind.kind)

Cada TIPO de controle tem funções apropriadas ao seu uso:

- **Absolutos** (fader-v, fader-h, encoder — `value` = posição em `[min,max]`, use min 0 / max 100):
  - `system_volume` — volume master do alto-falante, absoluto e preciso (Core Audio `[AudioCtl]::SetScalar`).
  - `mic_volume` — volume do microfone, absoluto (Core Audio `[MicCtl]::SetScalar`, desmuta antes de ajustar).
  - `brightness` — brilho do monitor, absoluto via WMI (`Set-Brightness`/`WmiSetBrightness`). Só reenvia quando muda ≥1%.
  - `zoom` — zoom da Lupa do Windows: `Win+=`/`Win+-` proporcional à variação da posição. Campo: `step` (% por passo). Requer a Lupa aberta.
- **Relativos** (scroll, drag-h, drag-v — `value` = delta por movimento):
  - `mouse_wheel` — roda de scroll REAL do Windows (`[Mouse]::Wheel`/`HWheel`, via SendInput). Campos: `step` (px por notch), `invert`, `horizontal`.
  - `key_repeat` — cada tick de delta dispara `keyPos`/`keyNeg`. Campos: `step`, `window`.
- **XY pad** (xy — `value` = `[x,y]` 0–1):
  - `mouse_move` — move o cursor como trackpad (`[Mouse]::MoveBy`, via SendInput). Campos: `sensitivity` (px), `invertX`, `invertY`.

Todas as funções validam o formato do valor e ignoram com segurança o que não se aplica (número, `[x,y]` ou `null` no `end`). Mensagens são limitadas a ~33/s por controle (`CTL_MIN_INTERVAL_MS`). Bind desconhecido ou ausente = controle só visual. Comandos ao host vão envoltos em `try/catch` e erros aparecem no console como `[ctl-err] ...`.

Os tipos `[AudioCtl]` (volume da saída), o `SetScalar` do `[MicCtl]`, o `[Mouse]` (roda + cursor via SendInput) e a função `Set-Brightness` (WMI) são compilados/definidos uma vez em `keybridge.ps1`.

## Estado / persistência

**Pasta de dados** (`DATA_DIR` no `server.js`): `TIOGU_DATA` se definida, senão `%APPDATA%\TioGuDeck` (Windows) / `~/.config/tio-gu-deck`. Tudo que o usuário cria fica lá — nunca na pasta do código (que no app instalado é Program Files, somente leitura). Primeira execução: copia um `config.json` + `icons/` antigos da pasta do código, se existirem; senão copia `config.example.json`. `config.json` e `icons/` estão no `.gitignore`; o repositório distribui só `config.example.json` (sem `/icons/` nem `play_audio`).

- `config.json` — todas as páginas e botões. Cada página tem `{ id, name, icon, buttons[], grid: {cols, rows} }`. Editável à mão.
  - **Painéis são independentes da grade central.** Os controles do painel direito ficam em `dockButtons[]` e os do inferior em `bottomButtons[]` — arrays próprios da página, **sem vínculo** com a grade (`buttons[]`). A grade é posicional (índice = célula, pode ter buracos `null`); os painéis são listas densas. Visibilidade/tamanho por página: `dock` (bool) + `dockCols` (colunas) + `dockRows` (linhas, opcional; 0/ausente = automáticas); `bottomDock` (bool) + `bottomDockRows` (linhas) + `bottomDockCols` (colunas, opcional; 0/ausente = automáticas). Com linhas **e** colunas definidas, o painel vira uma matriz e os controles se distribuem nela. Grade central aceita até 30×30.
  - **Modelo da página (`layout`):** `p.layout = { model, uniform }`. `model` é o id do modelo escolhido no assistente do editor (`sd-mini`, `sd-mk2`, `sd-xl`, `sd-plus`, `lp-live`, … ou `custom`); a lista fica em `DECK_MODELS` no `editor.html`, e os modelos salvos pelo usuário em `config.deckModels[]`. Com `uniform: true` o cliente (`applyUniformLayout`) calcula **um** tamanho de tecla quadrada para grade + coluna direita + linha de baixo, como num deck físico — adicionar coluna reescala tudo por igual. Páginas sem `layout` mantêm o layout fluido antigo. Em telas ≤680px o cliente sempre usa o fluido.
  - **Migração automática:** configs no formato antigo (controles em `buttons[]` com flags `dock`/`bottomDock`) são convertidas para `dockButtons[]`/`bottomButtons[]` ao carregar, tanto no cliente quanto no editor (função `migratePanels`). Cada control tem `uid` estável — o estado (toggles/faders) segue o `uid`, não a posição.
- `config.json.bak` — backup do último salvamento.
- `icons/` — imagens carregadas via editor (nome = SHA1 do conteúdo).
- `shell-allowlist.json` — opcional; se ausente, ação `shell` fica desabilitada.

## Sobre teclas globais

Windows entrega eventos de teclado só para a **janela em foco**. Botões que precisam disparar em app específico devem usar o campo opcional `window` no payload (foca → dispara → restaura), ou o próprio app deve registrar hotkey global (OBS: Config → Atalhos; Discord: Config → Atalhos com botão "Registrar"; etc).

A tecla `Fn` **não pode** ser simulada por software — é interceptada pelo firmware do teclado antes do Windows.

## Adicionar novas teclas

Adicione ao mapa `VK` em `server.js` com o Windows Virtual Key code apropriado. Aparece automaticamente no dropdown do editor via `/api/meta`.

## Instalador

- `installer/build.ps1` (Windows): baixa o Node oficial 22 LTS win-x64 (SHA-256 verificado), monta `installer/build/TioGuDeck/{node/node.exe, app/…}` com `npm ci --omit=dev`, gera `installer/out/TioGuDeck-<ver>-portatil.zip` e, com Inno Setup 6, `TioGuDeck-Setup-<ver>.exe`. Versão vem do `package.json`.
- `installer/TioGuDeck.iss`: instala em Program Files (admin), atalhos rodam `node.exe app\server.js --open` minimizado, tarefa opcional de iniciar com o Windows (`{userstartup}`, sem `--open`), regra de firewall só em rede privada/domínio (removida ao desinstalar), para o node da instalação antes de atualizar/desinstalar. Dados em `%APPDATA%` não são apagados.
- `.github/workflows/build-installer.yml`: roda o build em `windows-latest` a cada push que mexe no app, testa o pacote (sobe o servidor e consulta `/api/info` e `/api/config`) e publica os artefatos; em tag `v*` cria a Release.
- Ao adicionar arquivo novo que o app precisa em runtime, inclua-o em `$appFiles` no `build.ps1`.

## Segurança

- `launch`, `open_url`: allowlist de formato (nome curto, caminho `.exe`, `shell:AppsFolder\…`, ou URL http/s).
- `shell`: allowlist explícita em `shell-allowlist.json`.
- Porta 3000 não deve ser exposta além da LAN.
- Upload de ícone limitado a 2MB.
