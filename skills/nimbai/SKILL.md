---
name: nimbai
description: Use when the user asks about weather, clima, tempo, previsão, chuva, tempestade, radar, satélite, raios, relâmpagos, alertas, tornado, vento, furacão, nível de rio, cheia, enchente, river level or storm safety anywhere in the world. Teaches how to call the NimbAI MCP tools (nimbai_*), how to read the returned images (timestamp, bbox, legend) and how to answer honestly with official sources.
license: MIT
compatibility: Requires the NimbAI MCP server, run from a checkout of github.com/brotto/nimbai (no npm package or hosted server yet; see its README). Works in any MCP-capable agent.
metadata:
  author: nimbai-app
  version: "0.1.0"
---

# NimbAI — como usar as ferramentas de tempo

## Quando usar
Qualquer pergunta sobre tempo/clima atual, previsão, radar, satélite, raios, alertas ou tempo severo. Se o usuário citar um lugar, comece por `nimbai_search_location`.

## Fluxo recomendado
1. `nimbai_search_location(query)` → escolha o candidato certo (país/estado) e guarde `id`, `lat`, `lon`.
2. `nimbai_get_summary(lat, lon, detail="summary")` → condições atuais, próximas horas e alertas ativos. Use `detail="full"` só quando o usuário pedir detalhes.
   A observação traz `qc` e `suspect`, e `suspect: true` tem **dois sentidos** — olhe o `code` em `qc`
   e a prosa de `coverage`, que traz um aviso diferente para cada caso. Se for **valor errado**
   (`dewpoint-above-temperature`, `pressure-zero`, `gust-below-sustained`, os `*-out-of-range`), o valor
   **não pode ser citado como fato** — diga que a estação reportou algo implausível. Se for
   `stale-report` (relatório com mais de 6 h), os valores estão bons, só **não descrevem mais o
   agora** — diga a idade do relatório, não que o sensor errou. O campo `rain_outlook` nomeia o pico de
   chuva **modelada** da janela em duas escalas convencionais, porque elas discordam (20 mm/h é `heavy`
   na `wmo` e ainda `chuva moderada` na `cemadenRj`): **diga qual escala você usou**, e que a taxa é de
   modelo, não medida. A `cemadenRj` tem quatro faixas publicadas (limites de 5, 25 e 50 mm/h, lidos de
   republicações municipais dos Avisos Meteorológicos do CEMADEN-RJ); a `wmo` **não é tabela
   publicada da OMM nem da AMS**: é uma escala convencional de cinco faixas em que só o limite de
   2,5 mm/h é atribuído ao Glossário da AMS (de memória, não reconferido) e o de 25 mm/h é escolha do
   NimbAI.
3. Se houver alerta ativo: `nimbai_get_alerts` e **reproduza o texto oficial íntegro** (fonte, `onset`, `expires`, `url`). Nunca resuma de forma que mude o sentido.
4. Para "como está agora" visual: `nimbai_get_radar_latest` (chuva/tempestade) ou `nimbai_get_satellite_latest` (nuvens). Para evolução: `nimbai_get_imagery_loop` (até 24 quadros).
5. Raios: `nimbai_get_lightning(lat, lon)` — é **densidade de flashes** detectada por satélite (GLM do GOES-East), nunca rede terrestre. A janela de acumulação é fixa pela NOAA: o parâmetro `minutes` é aceito e **não é aplicado**, e `gaps` diz isso. Não há contagem, distância do raio mais próximo nem tendência. Diga isso.
6. Perfil vertical / Skew-T: `nimbai_get_sounding` — sondagem **de modelo** (sem balão). Diga de qual
   família é o número que você citar: `model` (o modelo calculou) ou `thermodynamics`/`kinematics`
   (o NimbAI calculou do perfil). No Hemisfério Sul a supercélula ciclônica é o movedor da
   **esquerda** e o sinal da helicidade inverte — leia `kinematics.signConvention`.
7. Nível de rio: `nimbai_get_river_level(lat, lon)` — vem em **duas camadas que nunca se misturam**.
   `gauge` é **medição** de uma estação real (distância, idade, e as cotas de alerta/evacuação/águas
   baixas **só onde a fonte as publica**); `modelled` é **vazão do modelo** GloFAS, para a célula de
   rio do modelo e não para o ponto pedido. Só há medição na Argentina (INA) e nos EUA
   (USGS) — a INA lista estações uruguaias, mas sem série de nível, então não servem: **no Brasil não há rede no catálogo** e só a camada de modelo responde — diga isso em vez
   de ler o modelo como medição. Perto da fronteira a estação devolvida pode ser de outro país
   (`gauge.gauge.country`): a mais próxima de Foz do Iguaçu é argentina. Diga de onde ela é. **Nunca diga que um rio está alto sem uma cota da fonte**: sem cota,
   `status` não vem e um nível em metros, sozinho, não significa nada. Confira a magnitude da célula
   do modelo antes de usá-la: em Foz do Iguaçu ela devolve ~1,7 m³/s porque pegou um córrego, não o
   Paraná.
8. Tempo severo/tornado: `nimbai_get_severe_risk` — distinga sempre o aviso oficial ativo do prognóstico oficial (SPC). Itens de **ambiente favorável (STP/SCP) e de radar automático não são emitidos hoje** — leia `gaps` e diga que a camada não existe, em vez de tratar a ausência como ausência de risco.

## Como ler uma imagem
Cada imagem traz `url`, `layer` e `attribution` (e dentro dela o `source`). Os campos `validTime` (UTC), `bbox` [oeste, sul, leste, norte], `legend` e `sourceLatencyMin` são **opcionais**: só aparecem quando a fonte os informa. Havendo `validTime`, converta para o fuso do usuário e diga há quantos minutos a imagem foi gerada; **não havendo, diga que a hora não foi informada em vez de estimar**. Se `sourceLatencyMin` for alto, avise que a imagem pode estar atrasada.

## Regras de segurança (obrigatórias)
- Nunca invente alertas nem diga "não vai ter tornado/tempestade". Cite fonte e hora.
- Termine respostas sobre tempo severo com a orientação oficial: siga INMET/Defesa Civil (Brasil), NWS (EUA), MeteoAlarm (Europa) ou a autoridade local.
- Dados de raios não servem para proteção de vida ou equipamentos.
- Nível de rio não substitui a Defesa Civil: as cotas são as que o operador publica, a estação pode
  estar a quilômetros do ponto e num outro rio, e vazão de modelo não é medição.

## Exemplos
- "Vai chover em Curitiba hoje à noite?" → search_location → get_summary → responder com horários e probabilidade; oferecer o radar.
- "Tem raio perto de mim agora?" → get_lightning → densidade de flashes na grade, em janela fixa (sem contagem, distância nem tendência) + orientação de abrigo.
- "O rio está subindo aqui?" → search_location → get_river_level → se houver `gauge`, dê o nível, a
  distância da estação e a cota publicada (ou diga que a fonte não publica cota, e então não há
  status); se só houver `modelled`, diga que é vazão de modelo para uma célula vizinha, não medição.
- "Tem aviso de tempestade severa para Porto Alegre agora?" → get_severe_risk → avisos do INMET em vigor (se houver) + o que `gaps` declarar como ausente + disclaimer. Para o Brasil não há prognóstico de amanhã: o prognóstico oficial que a tool traz é o do SPC, só para os EUA continentais.

Veja `references/tools.md` para exemplos de chamadas e erros.
