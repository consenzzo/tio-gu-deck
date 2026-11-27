# Como contribuir com o Tio Gu Deck

Valeu por querer ajudar! O projeto é pequeno e simples de mexer: não tem build, framework nem bundler.

## Jeitos de ajudar

- **Relatar bug:** abra uma [Issue de bug](https://github.com/consenzzo/tio-gu-deck/issues/new?template=bug.yml) dizendo o que aconteceu, o que esperava e, se puder, um print.
- **Sugerir ideia:** abra uma [sugestão](https://github.com/consenzzo/tio-gu-deck/issues/new?template=sugestao.yml).
- **Programar:** veja abaixo. Issues marcadas com `good first issue` são um bom começo.
- **Testar e responder dúvidas** de outras pessoas nas Issues também ajuda muito.

## Rodando o projeto

Requer **Windows 10/11** e **Node.js 18.15+**.

```powershell
git clone https://github.com/<seu-usuario>/tio-gu-deck.git
cd tio-gu-deck
npm install
npm run start:open      # sobe o servidor e abre o editor
```

- Editor: `http://localhost:3000/editor`
- Deck: `http://localhost:3000` (ou o endereço da tela **📱 Conectar iPad** no iPad/celular)
- Para não misturar com o seu uso normal, use uma pasta de dados separada:
  `$env:TIOGU_DATA="$PWD\dev-data"; npm start`

## Como o código é organizado

Quatro arquivos fazem quase tudo:

| Arquivo | O que faz |
|---|---|
| `server.js` | Servidor HTTP + WebSocket, API REST, ações no Windows |
| `keybridge.ps1` | PowerShell persistente que aperta teclas, controla áudio, mouse e janelas |
| `index.html` | O deck (cliente do iPad/celular) |
| `editor.html` | O editor visual no PC |

A descrição detalhada (ações, binds, formato do `config.json`, instalador) está em [`CLAUDE.md`](CLAUDE.md). Leia antes de mexer em algo grande.

## Mandando um Pull Request

1. Faça um **fork** e crie uma branch: `git checkout -b minha-melhoria`.
2. Faça a mudança, de preferência **pequena e focada em uma coisa só**.
3. Teste no Windows: abra o editor, salve e confira no deck. Rode `npm run check` para garantir que o `server.js` compila.
4. Abra o Pull Request explicando **o que muda e por quê**. Prints/GIFs ajudam muito em mudanças visuais.

Cada push gera o instalador automaticamente (GitHub Actions). Se o build quebrar, aparece no próprio PR.

## Boas práticas do projeto

- **Sem framework novo, bundler ou etapa de build.** HTML, CSS e JS puros.
- **Não quebre configs existentes:** campos novos no `config.json` devem ser opcionais.
- **Interface em português**, simples e pensada para toque (sem depender de hover).
- **Segurança:** nada de expor a porta além da rede local; ações novas que executam coisas no PC precisam de validação/allowlist.
- **Não use o nome "Stream Deck" na interface** (marca da Elgato). Os nomes dos aparelhos só aparecem nos modelos de layout.
- Nunca commite seu `config.json`, ícones ou sons pessoais (o `.gitignore` já protege).

## Publicando uma versão (mantenedor)

1. Atualize `version` no `package.json` e no `package-lock.json`.
2. Crie uma Release com a tag `vX.Y.Z` (ex.: `v1.0.2`). O instalador e o zip são anexados sozinhos em alguns minutos.

Obrigado! 🙌
