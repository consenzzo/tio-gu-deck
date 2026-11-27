# Tio Gu Deck

Transforme um **iPad ou celular** em um **Stream Deck** para o seu PC com Windows, pela rede local.
Botões de atalho, abrir programas, controlar OBS, música, microfone e volume, soundboard, além de
medidores ao vivo de CPU, RAM, GPU e temperatura, e relógio analógico. Tudo montado num editor
visual, no formato de decks conhecidos (Mini, MK.2, XL, Stream Deck +, Loupedeck Live…) ou do seu jeito.

<p align="center">
  <a href="https://github.com/consenzzo/tio-gu-deck/releases/latest"><img alt="Baixar" src="https://img.shields.io/github/v/release/consenzzo/tio-gu-deck?label=baixar&color=4f8cff"></a>
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078d4">
  <img alt="Licença ISC" src="https://img.shields.io/badge/licen%C3%A7a-ISC-green">
  <a href="CONTRIBUTING.md"><img alt="Contribuições bem-vindas" src="https://img.shields.io/badge/contribui%C3%A7%C3%B5es-bem--vindas-ff7a3d"></a>
</p>

![Tio Gu Deck no iPad: relógio analógico, medidores de CPU e RAM, atalhos e knobs de volume](docs/screenshots/deck-ipad.png)

| Editor no PC | Modelos de deck | Conectar o iPad |
|---|---|---|
| ![Editor visual](docs/screenshots/editor.png) | ![Assistente de modelos](docs/screenshots/modelos.png) | ![Tela Conectar iPad com QR code](docs/screenshots/conectar.png) |

> Projeto independente, sem relação com a Elgato/Corsair. "Stream Deck" é marca da Elgato;
> os nomes dos aparelhos aparecem só para indicar o formato do layout.

---

## Instalar (usuário)

1. Baixe na página de **[Releases](https://github.com/consenzzo/tio-gu-deck/releases/latest)** o arquivo `TioGuDeck-Setup-<versão>.exe`.
2. Execute e siga o instalador. Se o Windows mostrar *"O Windows protegeu o computador"* (SmartScreen),
   clique em **Mais informações → Executar assim mesmo**. Isso acontece porque o instalador ainda não
   tem assinatura digital.
3. Ao terminar, o Tio Gu Deck abre sozinho, com o **editor** no navegador.

Não precisa instalar Node.js nem rodar nenhum comando: tudo já vem dentro do instalador.

**Prefere sem instalar?** Baixe `TioGuDeck-<versão>-portatil.zip`, extraia e dê dois cliques em
**`Abrir Tio Gu Deck.cmd`**.

### Requisitos
- Windows 10 ou 11 (64 bits)
- iPad/celular e PC na **mesma rede** Wi-Fi/cabo

## Usar

- **Editor (no PC):** abre sozinho. Endereço: `http://localhost:3000/editor`
- **No iPad/celular:** no editor, clique em **📱 Conectar iPad**. Aparece o endereço (algo como `192.168.0.10:3000`)
  e um **QR code**: aponte a câmera do iPad/celular e pronto. Na primeira vez essa tela abre sozinha.
  No Safari, toque em **Compartilhar → Adicionar à Tela de Início** para virar um app de tela cheia.
  Se o Safari mostrar **"Esta Conexão Não É Privada"** (Retransmissão Privada do iCloud), toque em **Mostrar Endereço IP**:
  é normal para endereços da rede de casa.
- **Tela sempre ligada:** depois do primeiro toque nos botões, o iPad/celular não apaga a tela enquanto o deck
  estiver aberto (indicador **☀ tela ligada** no rodapé; toque nele para desligar). Se o seu aparelho insistir em
  apagar, ajuste em Ajustes → Tela e Brilho → Bloqueio Automático → Nunca.
- **Ligar/desligar:** o app roda numa janela minimizada chamada **"Tio Gu Deck"** na barra de tarefas.
  Fechar essa janela desliga. Para abrir de novo, use o atalho no Menu Iniciar. No instalador dá pra marcar
  **"Abrir junto com o Windows"**.

### Dicas
- **Nova página:** escolha um modelo pronto ou "Personalizado" (colunas, linhas, coluna à direita, linha embaixo).
- **Ícone da página:** botão **✎ Nome e ícone** (emoji ou imagem sua).
- **Medidores animados:** **+ Controle → Medidor: CPU / RAM / GPU, Temperatura, Disco, Rede, Relógio analógico**.
  - Temperatura da CPU: deixe o [LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor) aberto (o Windows não informa sozinho).
  - GPU e temperatura da GPU: só placas NVIDIA.
- **OBS / Discord / outros apps:** cadastre teclas globais no próprio app (ex.: F13–F24 no OBS) e use essas teclas nos botões.
  Para mandar a tecla a um programa específico, preencha "Enviar para janela" no botão.

### Onde ficam meus botões?
Em `%APPDATA%\TioGuDeck` (config, ícones e sons). Atualizar ou desinstalar **não apaga** essa pasta.
Para fazer backup, copie essa pasta.

### Firewall
O instalador libera o Tio Gu Deck no Firewall do Windows **só em rede privada**. Se o iPad não conectar,
confira se a sua rede está marcada como **Privada** em Configurações → Rede e Internet.

---

## Desenvolvimento

Requer Node.js 18.15+ no Windows.

```powershell
npm install
npm start            # ou: npm run start:open  (abre o editor no navegador)
```

- Cliente: `http://localhost:3000` · Editor: `http://localhost:3000/editor`
- Variáveis opcionais: `TIOGU_PORT` (porta, padrão 3000) e `TIOGU_DATA` (pasta de dados). Veja `.env.example`.
- Na primeira execução, se existir um `config.json` antigo na pasta do projeto, ele e a pasta `icons/`
  são **copiados** para `%APPDATA%\TioGuDeck`. Depois disso, vale a cópia de lá.
- Arquitetura, ações e formato do config: veja [`CLAUDE.md`](CLAUDE.md).

### Gerar o instalador
- **Automático (GitHub Actions):** todo push que mexe no app gera o Setup e o zip em *Actions → Artifacts*.
  Para publicar uma versão para os usuários, atualize `version` no `package.json` e crie uma tag:
  ```powershell
  git tag v1.0.0
  git push origin v1.0.0
  ```
  A Release com os dois arquivos é criada sozinha.
- **Local (Windows):** instale o [Inno Setup 6](https://jrsoftware.org/isinfo.php) e rode
  `powershell -ExecutionPolicy Bypass -File installer\build.ps1`. Os arquivos saem em `installer\out\`.

## Como contribuir

O Tio Gu Deck é aberto pra comunidade melhorar. Qualquer ajuda conta:

- 🐞 **Achou um problema?** Abra uma [Issue de bug](https://github.com/consenzzo/tio-gu-deck/issues/new?template=bug.yml).
- 💡 **Tem uma ideia?** Abra uma [sugestão](https://github.com/consenzzo/tio-gu-deck/issues/new?template=sugestao.yml).
- 🛠️ **Quer programar?** Faça um fork, crie uma branch e mande um Pull Request. O passo a passo está no [CONTRIBUTING.md](CONTRIBUTING.md).
- ⭐ **Curtiu?** Deixe uma estrela no repositório. Isso ajuda outras pessoas a encontrarem o projeto.

## Licença
ISC. Veja [LICENSE](LICENSE).
