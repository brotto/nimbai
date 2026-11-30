# Referência das tools NimbAI

Todas as tools são somente-leitura e devolvem `structuredContent` mais um espelho em texto. Toda
resposta de dados bem-sucedida traz `attribution` (uma lista, que pode vir vazia quando não há dado
de fonte para creditar — nesse caso leia `consulted`/`coverage`; respostas de erro não a trazem) —
**mostre o crédito ao usuário**. Respostas sobre alerta,
raio ou tempo severo trazem também `safety_notice`.

Um ponto é `lat` + `lon`. Quase toda tool aceita `bbox` `[oeste, sul, leste, norte]` como
alternativa; quando só o `bbox` é dado, o centro dele é usado como ponto.

| Tool | Entrada mínima | Campos-chave da saída |
|---|---|---|
| `nimbai_search_location` | `query`, ou `lat`+`lon` | `candidates[] {id, name, admin, country, countryCode, lat, lon, timezone, population}` |
| `nimbai_get_summary` | ponto ou `bbox` (+ `detail`) | `observed` (inclui `qc[] {code, field?, note, level}` e `suspect`), `observed_coverage`, `modelled`, `forecast`, `rain_outlook` **ou `null`** `{peakMmH, peakAt?, wmo, cemadenRj, text}`, `alerts[]`, `alerts_upcoming[]`, `alerts_coverage`, `alerts_consulted`, `unavailable` |
| `nimbai_get_forecast` | ponto ou `bbox` (+ `hours` ou `days`) | `forecast {model, run, times[], variables{nome:{unit, values[]}}}` |
| `nimbai_get_alerts` | ponto ou `bbox` (+ `severity[]`) | `alerts[] {event, severity, urgency, certainty, tags[], areaDescription, areaMatch?, onset, expires, text, url}`, `upcoming[]` (mesmos campos), `coverage`, `consulted[]` |
| `nimbai_get_satellite_latest` | ponto ou `bbox` (+ `product`) | `image`, `satellite`, `coverage` |
| `nimbai_get_radar_latest` | ponto ou `bbox` | `image`, `sites[] {id, name, lat, lon, rangeKm}`, `coverage`, `gaps[]` |
| `nimbai_get_imagery_loop` | `layer` + ponto ou `bbox` (+ `frames`) | `frames[]` (cronológico, ≤24), `coverage` |
| `nimbai_get_lightning` | ponto ou `bbox` (+ `minutes`) | `image` **ou `null`**, `caveat`, `coverage`, `gaps[]` |
| `nimbai_get_sounding` | ponto ou `bbox` (+ `hours_ahead`) | `sounding {validTime, levels[], thermodynamics, kinematics, model, gaps[]}` |
| `nimbai_get_river_level` | ponto ou `bbox` (+ `maxDistanceKm`, `days`) | `gauge` **ou `null`** `{gauge{network, stationId, name, river?, lat, lon, distanceKm, country?, operator?}, observedAt, ageMin, levelM, dischargeCms, changeM24h, changeM, changeOverMin, thresholds?, status?, provisional, qc[]}`, `modelled` **ou `null`** `{model, cell{lat, lon, distanceKm}, times[], unit, discharge[], ensembleMean?, ensembleMax?, ensembleMin?}`, `coverage`, `consulted[] {network, state, reason?}` |
| `nimbai_get_severe_risk` | ponto ou `bbox` | `items[] {kind, label, detail, probability, validFrom, validTo, url}`, `upcoming[]` (mesmos campos), `coverage`, `gaps[]`, `warnings` |
| `nimbai_get_sources_status` | — | `statuses[] {source, ok, latencyMs, typicalLatencyMin, note}`, `checkedAt` |

## `image` (todo `ImageRef`)

`{ url, thumbnailUrl?, mimeType, validTime?, bbox?, layer, legend?, sourceLatencyMin?, attribution }`

`validTime` é UTC. **Se `validTime` estiver ausente, a fonte não carimbou a hora** — não invente
uma; use `sourceLatencyMin` para dizer ao usuário a defasagem típica. Converta para o fuso dele e
diga há quantos minutos a imagem foi gerada.

## `kind` em `nimbai_get_severe_risk` — não são intercambiáveis

| `kind` | O que é | Como falar com o usuário |
|---|---|---|
| `official_warning` | Aviso/alerta emitido por autoridade | Lidere com ele, cite a autoridade e a hora |
| `official_outlook` | Prognóstico probabilístico oficial (ex. SPC Day 1) | "A autoridade estima X% de chance" |
| `favourable_environment` | Índices calculados (STP/SCP) | "Ambiente **favorável**" — é previsão de potencial, **nunca** um aviso |
| `automated_guidance` | Orientação automática de radar/satélite | Diga que é automático, não um aviso humano |

Confundir `favourable_environment` com `official_warning` é o erro mais grave que você pode
cometer com esta ferramenta.

## `nimbai_get_sounding` — duas famílias de número, nunca misture

A sondagem é **de modelo**, não de balão: nenhuma radiossonda foi lançada no ponto. A resposta
separa de propósito:

| Objeto | De onde vem | Como citar |
|---|---|---|
| `model` | O próprio modelo de previsão calculou para esta célula (`capeJkg`, `convectiveInhibitionJkg`, `liftedIndex`, `freezingLevelHeightM`) | "o modelo calcula X" |
| `thermodynamics` | O NimbAI levantou uma parcela pelos níveis reportados (`surfaceParcel`, `mixedLayerParcel`, `precipitableWaterMm`, taxas de lapso) | "calculado a partir do perfil" |
| `kinematics` | Cisalhamento, movimento de tempestade Bunkers e helicidade, do perfil de vento | ver convenção de sinal abaixo |

**O sinal do CIN é oposto entre as duas famílias**: `thermodynamics.*.cinJkg` é **negativo** (o
trabalho que falta à parcela para chegar ao LFC), `model.convectiveInhibitionJkg` é a **magnitude
positiva** como o Open-Meteo publica. Não some os dois nem diga "entre +1 e −20".

Quando `capeTruncated` é `true`, a parcela ainda estava flutuante no topo do perfil: o CAPE é
**piso**, não valor, e não há nível de equilíbrio — não cite o topo da integração como topo de
tempestade.

Os dois CAPEs **vão divergir** — o modelo roda na resolução nativa dele e com a definição de
parcela dele; o perfil aqui tem ~19 níveis. Divergência não é erro de nenhum dos dois, e dizer um
no lugar do outro é o erro mais fácil de cometer com esta tool.

### Hemisfério Sul — o sinal inverte

`kinematics.cyclonicMover` diz qual dos dois movedores de Bunkers gira ciclonicamente: **`right` no
Hemisfério Norte, `left` no Sul**. A SRH em `srh0to1kmM2S2`/`srh0to3kmM2S2` já vem com o sinal
corrigido, de modo que **positivo = favorável a supercélula ciclônica nos dois hemisférios**; os
valores crus da integral estão em `srh0to1kmRawM2S2`/`srh0to3kmRawM2S2`. Leia `kinematics.signConvention` antes de citar um
número. Aplicar a convenção do Norte ao Brasil aponta todo parâmetro de tornado para a tempestade
errada.

STP, SCP e SHIP **não são calculados**: as formulações publicadas são calibradas em dados do
Hemisfério Norte e não têm forma validada para o Sul.

### Para desenhar o Skew-T

`levels[]` traz `pressureHpa`, `heightM`/`heightAglM`, `temperatureC`, `dewPointC`, vento;
`thermodynamics.surfaceParcel.curve[]` traz a temperatura da parcela em cada nível. A área entre as
duas curvas é o CAPE.

## Lacunas desta fase — leia `gaps[]` e `coverage` sempre

- **Raios**: é densidade de flashes em grade, detectada opticamente por satélite. **Não** há
  contagem, distância do raio mais próximo nem tendência — isso exige ingestão própria e chega
  numa fase futura. Nunca apresente como serviço de proteção contra raios.
- **Ambiente favorável (STP/SCP) global**: ainda não existe. `nimbai_get_severe_risk` se limita a
  avisos e prognósticos oficiais onde a autoridade os publica.
- **Radar não é global**: não existe mosaico global gratuito e legalmente usável. Fora da cobertura
  NEXRAD a tool falha e, quando o NimbAI sabe quem opera radar ali (Argentina: SMN/SINARAME e OHMC;
  Brasil: REDEMET/DECEA), o `next_steps` nomeia o serviço para o usuário abrir direto. O NimbAI
  **não serve** essas imagens: nenhum desses operadores publica licença de reuso.
- **Sondagem é de modelo**: não há radiossonda. Sem CAPE observado, sem sondagem do Wyoming.
- **Brasil**: não existe aviso oficial de **tornado** por polígono. Os avisos do INMET trazem um
  `poligono`, mas é um envelope aproximado desenhado em volta da lista de municípios, e a
  simplificação corta municípios que o aviso lista: a área oficial é a lista, e o servidor não
  resolve em qual município o ponto está. Por isso o casamento aceita **25 km de folga** em volta do
  polígono. **Um aviso aceito por essa folga se identifica, e você precisa repassar isso:** ele traz
  `areaMatch {kind, distanceKm, toleranceKm}`, o `areaDescription` começa por
  `CASAMENTO APROXIMADO (NimbAI)` com a distância, e no `nimbai_get_severe_risk` — que não tem
  `areaDescription` — o `label` começa por `[ÁREA APROXIMADA`. Nesses casos **o local está FORA da
  área desenhada**: diga isso ao usuário e mande conferir a cidade dele na lista de municípios do
  documento oficial em `url` (é um CAP 1.2 com a lista completa; o `areaDescription` mostra só os 15
  primeiros). Um aviso listado pode não valer para o local exato, e estar fora do polígono não
  garante ausência de aviso.
- **Avisos que ainda não começaram** (NWS e INMET): vêm em `upcoming` (`alerts_upcoming` no
  `nimbai_get_summary`), nunca em `alerts`/`items`. Não estão em vigor: apresente-os como "vem
  aí", jamais como ativos, e não os some à contagem dos ativos. O início é `onset` no NWS (na falta
  dele, ou se ilegível, `effective`) e `inicio` no INMET; em `nimbai_get_severe_risk` o rótulo começa por
  `[AINDA NÃO EM VIGOR` e traz `; início …` só quando há início publicado legível. Fusos: um carimbo do NWS traz o próprio deslocamento (p.ex.
  `-05:00`); o do INMET é horário de **Brasília** (UTC-3) sem marcador — não o leia como UTC. Um
  alerta do NWS sem início legível fica em `alerts` (não se esconde aviso oficial), então confira o
  texto dele. `upcoming` vazio **não** é "nada vem aí".
- **Nível de rio no Brasil**: não há rede de medição no catálogo. A ANA detém o dado, mas o
  `hidrowebservice` novo exige credencial registrada (HTTP 401 sem ela) e o serviço legado de
  telemetria responde de forma intermitente (HTTP 500 sob carga) e só entrega o inventário inteiro,
  4 MB por chamada. Em pontos brasileiros o `coverage` diz isso, e a vazão de modelo que sobra
  **não** fecha a lacuna — diga que é modelo.
- **Europa**: o feed do MeteoAlarm responde, mas identifica a área só por nome e código, sem
  geometria — não é possível dizer se um ponto está dentro de um aviso europeu. Nenhuma fonte de
  aviso europeia é consultada, e o `coverage` diz isso.
- Alerta ausente **não** é risco ausente. Nunca responda "não vai ter tempestade" porque a lista
  voltou vazia; diga o que foi consultado (`coverage`).

## `nimbai_get_river_level` — medição e modelo, nunca somados

Duas camadas independentes. Qualquer uma pode vir `null`, e `consulted[]` diz por quê: `ok`,
`outside` (rede não cobre o ponto — não foi nem consultada), `none` (consultada, nada achado) ou
`failed` (a consulta quebrou). **`failed` não é `none`:** a primeira significa "não sabemos", a
segunda "não tem". Se todas as redes consultadas falharem, a tool devolve erro em vez de inventar
um "rio normal".

| Campo | O que é |
|---|---|
| `gauge.levelM` | Cota medida na régua, em metros, **no datum da estação**. Não é profundidade do rio nem altura acima do solo. |
| `gauge.dischargeCms` | Vazão medida, m³/s. Só o USGS publica; a INA não. |
| `gauge.thresholds` | `{alertM?, evacuationM?, lowWaterM?}` — **as cotas que o próprio operador publica**. A chave **não existe** quando ele não publica nenhuma. O NimbAI não acrescenta cota. |
| `gauge.status` | `low_water` / `normal` / `alert` / `evacuation`. **Só vem quando há cota publicada para comparar** — e nunca `normal` sem cota de alerta. Ausente também quando as cotas publicadas são inconsistentes ou quando o **nível informado é fisicamente implausível** (um sentinela como 9999); aí o motivo está em `qc`. |
| `gauge.provisional` | O operador marcou o valor como provisório e sujeito a revisão (o USGS marca; qualifier `P`). Diga isso ao citar. |
| `gauge.qc[]` | Notas em texto sobre o que parece estranho na leitura: nível implausível, salto grande entre leituras, leitura velha, estação de teste. A ausência de tendência **não** está aqui: é um fato do feed, não uma suspeita, e vai no `coverage` — uma leitura limpa do USGS tem `qc: []`. |
| `modelled.cell` | A célula do modelo que respondeu, **não o ponto pedido**, com a distância em km. |

Redes de medição no catálogo: **INA** (estações na Argentina; publica cotas de alerta,
evacuação e águas baixas em parte delas — 79 de 138 estações utilizáveis publicam cota de alerta, e
81 publicam alguma cota; as 138 são o que sobra do filtro entre 431 registros listados, e todas são
argentinas. A INA lista também quatro estações uruguaias, mas sem série de nível, então são
descartadas) e **USGS** (EUA; publica
nível e vazão, nenhuma cota). O ponto é roteado por geografia: a INA só é consultada dentro de uma
caixa sobre a bacia do Prata, que **também cobre Paraguai, Bolívia, Chile e o sul do Brasil** — onde
ela é consultada e tipicamente não tem estação, e o `consulted` diz `none`. A busca do USGS é uma
**caixa**, não um raio, então um medidor logo fora da borda é perdido enquanto um mais distante num
canto é devolvido; o `coverage` informa a extensão real na latitude pedida. **O Brasil não tem rede no catálogo** — lá só a camada de modelo responde.
Perto da fronteira a estação mais próxima de uma cidade brasileira pode ser estrangeira: a de Foz do
Iguaçu é Puerto Iguazú (INA), 7,7 km, no Rio Paraná.

**A vazão modelada é do GloFAS, pela Flood API da Open-Meteo**, e responde pela célula da rede de
rios do modelo. A ~0,05° a célula vizinha pode ser um córrego e não o rio que o usuário quer: em Foz
do Iguaçu ela devolve ~1,7 m³/s, enquanto o Paraná ali corre na casa dos milhares. **Confira a ordem
de grandeza antes de usar.**

## `qc`/`suspect` na observação — leitura marcada não se cita como fato

`nimbai_get_summary` (e o adaptador de observação) marcam leituras problemáticas de METAR. Cada item
de `qc` traz `code`, `note` e `level`. `suspect` tem **dois sentidos** — confira o `code`: um **valor
errado** (`dewpoint-above-temperature`, `pressure-zero`, `gust-below-sustained`, os `*-out-of-range`)
**não pode ser citado como fato**; já `stale-report` (mais de 6 h) tem valores corretos que apenas
**não descrevem mais o agora**. `caution` significa que é usável mas o usuário tem de ser avisado.
`suspect: true` no objeto resume isso, e a prosa de `coverage` e a frase de `summary` levam um aviso
diferente para cada caso.

Códigos: `temperature-out-of-range`, `dewpoint-out-of-range`, `dewpoint-above-temperature`,
`humidity-from-suspect-input`, `pressure-zero`, `pressure-out-of-range`, `wind-speed-negative`,
`wind-speed-out-of-range`, `wind-gust-negative`, `wind-gust-out-of-range`, `gust-below-sustained`,
`wind-direction-out-of-range`, `stale-report`.

Os limites são **frouxos de propósito**: marcar tempo severo real como defeito de sensor seria pior
que não checar. Rajada de 150 km/h, 960 hPa de furacão e -50 °C antárticos **não** são marcados.

## `rain_outlook` — duas escalas, porque elas discordam

O pico de chuva **modelada** da janela, nomeado em duas escalas: `wmo` (escala **convencional** de
cinco faixas, **não** uma tabela da OMM nem da AMS: só o limite de 2,5 mm/h entre fraca e moderada é
atribuído ao Glossário da AMS, de memória e não reconferido; o de 10 mm/h é convencional com citação
não verificada, e o de 25 mm/h é escolha do NimbAI; cada faixa traz `published`) e `cemadenRj`
(quatro faixas publicadas, com limites de 5, 25 e 50 mm/h, lidas de republicações municipais dos
Avisos Meteorológicos do CEMADEN-RJ; a faixa `sem chuva` e o piso de 0,1 mm/h são adições do NimbAI). Elas
discordam por um fator de dois no meio: **20 mm/h é `heavy` na `wmo` e ainda `moderate`
(chuva moderada) na do CEMADEN-RJ**. Diga qual você usou, e que é taxa de modelo, não medida.

## Erros

Lista de alertas vazia **não** é tudo limpo: leia `consulted` (por fonte: `ok`, `outside`,
`failed`). Se alguma fonte está `failed`, diga ao usuário que a fonte caiu e mande consultar a
autoridade oficial — não responda que não há aviso. O mesmo vale para `warnings` em
`nimbai_get_severe_risk`.

Vêm como `isError: true` com `{ error, next_steps }`. `next_steps` diz o que fazer em vez de
repetir a mesma chamada — siga-o. Padrões comuns: ponto ausente (chame
`nimbai_search_location` primeiro), nenhuma localização encontrada (peça país/estado ao usuário),
fonte indisponível (chame `nimbai_get_sources_status` e informe o usuário em vez de insistir).

## Fluxo típico

```
nimbai_search_location("Foz do Iguaçu")
  → escolha o candidato com country=Brazil, guarde lat/lon
nimbai_get_summary(lat, lon, detail="summary")
  → se alerts[] não estiver vazio: nimbai_get_alerts e reproduza text na íntegra
  → se o usuário quiser ver: nimbai_get_radar_latest ou nimbai_get_satellite_latest
  → evolução: nimbai_get_imagery_loop(layer="satellite", frames=12)
```
