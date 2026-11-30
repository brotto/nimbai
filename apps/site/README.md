# @nimbai/site

Página do projeto em `nimbai.brotto.io`, servida por Cloudflare Workers Static Assets.
HTML estático, sem build e sem dependência de runtime — todo o conteúdo está em `public/index.html`.

Não confundir com `apps/web`, que é o SPA com mapa (MapLibre + deck.gl) planejado para a Fase 2.

O deploy usa o `wrangler` como ferramenta, instalado fora do workspace (`npm i -g wrangler`, ou
`npx wrangler`). Ele não entra como dependência do monorepo de propósito: traria 73 pacotes e um
conflito de peer dependency com o vitest para uma página que não compila nada.

```bash
pnpm --filter @nimbai/site dev      # local, em http://localhost:8787
pnpm --filter @nimbai/site deploy   # publica em nimbai.brotto.io
```
