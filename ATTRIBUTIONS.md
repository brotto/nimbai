# Atribuições de dados

O código do NimbAI é MIT. Os **dados** que ele consome têm termos próprios; quem opera o serviço é responsável por respeitá-los. Textos obrigatórios:

| Fonte | Licença | Texto de atribuição |
|---|---|---|
| NOAA / NWS / SPC / MRMS / GLM / NOAA STAR | domínio público (sem implicar endosso) | "Source: NOAA/NWS" |
| NOAA Open Data on AWS (GOES, Himawari, HRRR, GFS) | aberto | "NOAA Open Data Dissemination" |
| NASA GIBS | aberto | "We acknowledge the use of imagery provided by services from NASA's Global Imagery Browse Services (GIBS), part of NASA's Earth Science Data and Information System (ESDIS)." |
| EUMETSAT (EUMETView, Data Store — dados Core) | CC BY 4.0 | "Contains modified EUMETSAT Meteosat data 2026" |
| JMA Himawari (relay NOAA NODD) | **termos da JMA a confirmar por escrito** antes de uso comercial | "Source: Japan Meteorological Agency" |
| ECMWF Open Data (IFS, AIFS) | CC BY 4.0 | "Contains ECMWF Open Data (CC BY 4.0)" |
| DWD Open Data | CC BY 4.0 | "Quelle: Deutscher Wetterdienst" |
| Environment and Climate Change Canada | licença aberta (alertas sem alteração) | "Data Source: Environment and Climate Change Canada" |
| MeteoAlarm | CC BY 4.0 | "© MeteoAlarm. Data provided by EUMETNET members" |
| INMET | dado público federal | "Fonte: INMET" |
| USGS Water Services (NWIS) | domínio público (governo dos EUA) | "Source: U.S. Geological Survey, National Water Information System" |
| INA — Sistema de Alerta Hidrológico (Argentina) | dado público argentino; **termos de uso comercial a confirmar por escrito** (a API não serve documento de termos) | "Fuente: Instituto Nacional del Agua (INA), Argentina — Sistema de Alerta Hidrológico" |
| DECEA / REDEMET | chave de API; termos a confirmar | "Fonte: DECEA/REDEMET" |
| Open-Meteo (dados; inclui a Flood API, que serve vazão do GloFAS) | CC BY 4.0 nos dados, mas o **endpoint gratuito é de uso não comercial**: marcada `termsPending` em `sources.ts` e não liberada para produto pago (precisaria do plano pago deles ou de instância própria) | "Weather data by Open-Meteo.com" |
| SSEC RealEarth (se usado) | crédito obrigatório | "Source: SSEC RealEarth, UW-Madison" |
| OpenStreetMap (basemap via OpenFreeMap/Protomaps) | ODbL | "© OpenStreetMap contributors" (link para openstreetmap.org/copyright) |
| CelesTrak / Space-Track (TLE) | redistribuível com citação | "Orbital data: CelesTrak" |

Fontes com termos **pendentes de confirmação escrita** (não habilitar no produto pago até o retorno): DECEA/REDEMET, JMA Himawari via NOAA NODD, INA (Argentina). **Em uso e com pendência própria:** duas entradas do catálogo têm `termsPending: true` — **Open-Meteo** (endpoint gratuito de uso não comercial; a vazão do GloFAS chega por essa mesma entrada, pela Flood API) e **INA** (sem documento de termos servido com a API e nenhum no host). Ambas servem este servidor MIT da comunidade e nenhuma está liberada para versão paga.

**Atenção, ponto em aberto:** imagens do **Himawari (JMA)** são servidas pelo satélite e pelos loops na Ásia-Pacífico, por meio das camadas `Himawari_AHI_*` da NASA GIBS — isto é, pelo caminho da GIBS, e não pelo relay NOAA NODD listado acima. **Se os termos de uso comercial dos dados da JMA alcançam essa via, não foi confirmado.** Mesmo assim, a atribuição emitida nessas imagens é só a da GIBS: o crédito "Source: Japan Meteorological Agency" não é acrescentado. Resolver antes de qualquer uso comercial — ou acrescentando o crédito da JMA nessas camadas, ou desligando-as.

**Lacuna declarada, nível de rio no Brasil:** a ANA é o detentor do dado, mas o `hidrowebservice` novo exige credencial registrada (responde HTTP 401 sem ela) e o serviço legado `telemetriaws1.ana.gov.br` responde de forma intermitente (HTTP 500 sob carga) e só oferece o inventário inteiro — 4 MB por chamada. Nenhum dos dois entrou no catálogo. Por isso o `nimbai_get_river_level` mede rio na Argentina (INA; as estações uruguaias que ela lista não publicam série de nível) e nos EUA (USGS), e no Brasil entrega só vazão de modelo, dizendo que é modelo. Resolver quando houver credencial e termos.

Fontes **não utilizadas** por restrição de licença: Blitzortung/lightningmaps (não comercial), RainViewer (pessoal/educacional), CPTEC/INPE imagens (não comercial sem autorização), NICT Himawari (não comercial), Zoom Earth, Windy embed.
