# Convenus

Baixador privado: YouTube, YouTube Music, Spotify, Deezer, Apple Music, X/Twitter, Instagram, TikTok, Bluesky, Facebook, SoundCloud, Twitch, Vimeo, Pinterest, Tumblr e outros sites que o yt-dlp suporta → **MP4** (até 4K), **MP3** (128–320 kbps), **WAV**, **legendas (.srt ou dentro do MP4)**, **fotos de posts**, **capas**, **avatares** e **banners**. Sem propaganda, sem pop-up.

Também tem um **conversor de arquivos** (aba "Arquivos", ou é só soltar/colar um arquivo em qualquer lugar da página): vídeo, áudio, imagem (até HEIC, AVIF, PSD e SVG), PDF, Word/ODT, PowerPoint, Excel, CSV/TSV/JSON, legendas, texto e .gz, pra dezenas de formatos (e ZIP/GZ/Base64 pra qualquer arquivo). Imagens prontas têm botão de copiar.

Rodando em https://convert.amysuu.cloud.

## Como funciona

- `server.js`: servidor Node sem dependências externas. Chama o [yt-dlp](https://github.com/yt-dlp/yt-dlp) + ffmpeg, com fila, progresso e histórico. A fila tem três faixas (downloads, recodificação de vídeo e coisas rápidas), pra uma foto não esperar um vídeo terminar.
- `lib/ytlive.js`: live do YouTube ainda rolando, do começo (ou dos últimos minutos) até agora, sem esperar acabar. Baixa os pedaços numerados em lotes que se sobrepõem, num ritmo que o YouTube aceita (uns 60 por segundo).
- `lib/proc.js`: processos externos com timeout total e de inatividade, saída limitada, kill do grupo inteiro e término único.
- `lib/store.js`: tarefas e histórico em SQLite (`node:sqlite`, embutido no Node 22). Tudo sobrevive a reinícios.
- `lib/auth.js`: acesso privado. Entra com o código do `admin.token` e recebe uma sessão assinada num cookie `HttpOnly`.
- `lib/cookies.js`: cookies do YouTube. A renovação valida num arquivo temporário antes de trocar (de forma atômica) e guarda a versão anterior.
- `lib/health.js`: estado do yt-dlp, ffmpeg, WARP, PO token e disco (`/api/status`).
- `lib/convert.js`: conversor de arquivos. Descobre o tipo pelos bytes (nunca pelo nome) e chama ffmpeg, ImageMagick ou Ghostscript com o leitor forçado e limites (`prlimit`: CPU, memória, tamanho; prioridade baixa; ambiente sem segredos).
- `lib/fileconv.js`: conversões em Node puro (dados, documentos, legendas, PDF de texto, ZIP/GZ/Base64), sempre num processo separado.
- `providers.js`: posts e perfis com o arquivo original, por APIs e páginas públicas (X via FxTwitter, Bluesky, Instagram embed, TikTok via TikWM, Vimeo, Pinterest, Tumblr). Spotify, Deezer e Apple Music viram lista de faixas, e o áudio vem da mesma música no YouTube Music.
- `public/`: a página (instalável como app; aceita o "Compartilhar" do celular, com links e com arquivos). O `sw.js` só recebe o compartilhamento: guarda os arquivos no aparelho e a página manda pro conversor; não guarda nada do site (sempre a versão nova).
  - **Nada baixa sozinho:** só tocando no Baixar.
  - **Copiar:** o navegador só aceita imagem e texto na área de transferência. Vídeo, áudio, GIF e PDF usam o Compartilhar do celular (até 300 MB) ou copiam o link temporário.
  - **F5:** a fila vem do servidor; o arquivo que está subindo fica no IndexedDB (até 500 MB) e o envio continua sozinho. Maior que isso, a página pede o mesmo arquivo e segue de onde parou.
  - Atalhos: `/?modo=links`, `/?modo=arquivos&fazer=converter|comprimir|dois`.

O YouTube bloqueia IP de datacenter. Com a conta logada (`cookies.txt`), o yt-dlp sai direto pelo IP da VPS. Sem login, sai pelo **Cloudflare WARP** (`wireproxy`, proxy SOCKS local) e **sem cookie nenhum**. O [bgutil PO token provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider) roda só sob demanda: o plugin do yt-dlp chama o script dele quando o YouTube pede um token (o servidor fixo ficou opcional, `CONVENUS_POT_SERVER=1`).

## Rodar

```bash
npm run setup      # instala ffmpeg, yt-dlp, wireproxy, WARP e o PO token provider
npm run start:vps  # modo screen: WARP + PO token + site em 127.0.0.1:5180
npm test           # testes (unidade + integração com yt-dlp falso, sem rede)
```

Em produção, o recomendado são os serviços systemd de `deploy/systemd/` (veja `docs/IMPLANTACAO.md`).

- **Acesso:** o site é aberto. Só a administração (`/renovar` e `/api/cookies`) pede o código, que fica em `admin.token` (`cat ~/Bots/Convert/admin.token`). Pra trocar o código e deslogar todos os aparelhos: `printf 'novo' > admin.token` e reinicie o site.
- **Histórico por aparelho:** cada navegador ganha um id aleatório no cookie `cv_dev` (HttpOnly) e só vê, baixa e apaga as próprias conversões. Conversão de outro aparelho responde 404.
- **Cookies do YouTube:** pela página `/renovar`, no site. Eles nunca vão pro git.
- **Velocidade:** a busca fica guardada 30 min e o download parte dela (`--load-info-json`, sem cookies), então não extrai tudo de novo nem espera a vez no YouTube. Se o link salvo for recusado, refaz do jeito completo sozinho. Vídeo do YouTube aparece em ~0,5 s: título e canal pelo oEmbed e capas pelo i.ytimg, enquanto a busca completa (resoluções, legendas) segue por trás e completa o card sozinha (`POST /api/info` com `full: true`). Cada busca registra o tempo no log (`[busca] YouTube em X s`). As buscas usam um yt-dlp sempre aberto (`lib/ytdlp_worker.py`, ~1,4 s a menos por busca): um pedido por vez, cookies lidos e gravados a cada pedido como no normal; ocupado, travado ou sem Python, cai pro yt-dlp normal, e recicla sozinho quando o yt-dlp é atualizado. `YTDLP_WORKER=0` desliga.
- **Conversor de arquivos:** envio em streaming direto pro disco (até `UPLOAD_MAX_MB`), id `u…` por envio, só o mesmo aparelho usa. O ffmpeg só abre arquivo local e só com os leitores da lista (`AV_FORMATS`: nada de playlist HLS/concat que leria outros arquivos); o ImageMagick recebe o leitor certo na frente (`png:`, `jpeg:`…) e limites de pixels/memória; o Ghostscript roda com `-dSAFER`; SVG vira PNG no navegador (no servidor abriria brecha). Bombas de compressão param no limite (gz 2 GB, cada parte de .docx/.xlsx 64 MB).
- **Proteção:** CSP com hash de cada script (nada de script de fora nem inline novo), HSTS, `frame-ancestors 'none'`, COOP/CORP, `Permissions-Policy`; limite de pedidos por IP no app (busca 40/min, tarefas 240/min, envios 300/10 min, API 1200/min) e no nginx; no máximo 4 buscas no yt-dlp ao mesmo tempo; arquivos criados com permissão só do dono (`umask 077`). As páginas de admin só abrem pelos caminhos delas.
- **Progresso:** uma barra só do começo ao fim. O download vem do yt-dlp e a conversão/junção do próprio ffmpeg (`-progress` num arquivo `.progresso` na pasta da tarefa, dividido pela duração), com o tempo que falta estimado.
- **Playlists e Mix:** playlist, álbum ou lista de faixas (YouTube, YouTube Music, SoundCloud, Spotify, Deezer, Apple Music) vira uma lista pra marcar: baixa só as escolhidas ou todas, em MP4/MP3/WAV. Vídeo aberto dentro de uma Mix (`list=RD…`) continua sendo o vídeo, com a Mix opcional embaixo pra abrir e escolher outros.
- **Arquivos:** tudo some 1 h depois de pronto (`JOB_TTL_MIN`): o arquivo em `downloads/` e a linha do histórico. "Limpar" no site apaga na hora. O start **não** apaga nada antes do prazo; a limpeza roda a cada 2 min e nunca toca tarefa ativa.

### Variáveis opcionais

| Variável | Padrão | O que é |
|---|---|---|
| `PORT` / `HOST` | `5180` / `127.0.0.1` | onde o site escuta |
| `DATA_DIR` | pasta do projeto | banco, `admin.token`, cookies, `downloads/` |
| `YTDLP` | `~/.local/bin/yt-dlp` | binário do yt-dlp |
| `YTDLP_PROXY` | `socks5://127.0.0.1:40000` | WARP (vazio = sem proxy) |
| `POT_URL` | `http://127.0.0.1:4416` | PO token provider (só pro status) |
| `MAX_RUNNING` | `2` | conversões ao mesmo tempo |
| `JOB_TTL_MIN` | `60` | minutos até o arquivo pronto e o histórico serem apagados |
| `JOB_TIMEOUT_MIN` / `JOB_IDLE_MIN` | `240` / `10` | tempo máximo de uma tarefa / sem progresso = travada |
| `INFO_TIMEOUT_SEC` | `120` | tempo máximo de uma busca |
| `MIN_FREE_GB` | `2` | abaixo disso, recusa tarefas novas |
| `UPLOAD_MAX_MB` | `4096` | tamanho máximo de cada arquivo enviado (o nginx aceita até 4200 MB em `/api/upload` e precisa de `http2_body_preread_size 1m` + `client_body_buffer_size 1m`: sem isso o envio por HTTP/2 fica preso em ~4 MB/s; precisa de 3× o tamanho livre em disco) |
| `MAX_INFO` | `4` | buscas no yt-dlp ao mesmo tempo |

### Rotas

Todas são abertas, menos `/renovar` e `/api/cookies` (pedem o código de acesso). `/api/status` sem login só diz `{ok, youtube, admin}`. O `/health` público só diz `{"ok":true}`; o detalhe só aparece pra pedidos feitos de dentro da VPS. Pedidos que mudam estado vindos de outro site (cabeçalho `Origin` diferente) são recusados.

| Rota | O que faz |
|---|---|
| `POST /api/login` / `POST /api/logout` | entra (com limite de tentativas) / sai |
| `POST /api/info` | busca um link (`{url, page}`; playlists vêm em páginas de 200). Vídeo do YouTube pode voltar com `partial: true` (card rápido); `full: true` espera a busca completa. `mix: true` lista a Mix do vídeo (páginas de 25) |
| `POST /api/upload` | envia um arquivo pro conversor (corpo cru, nome em `x-file-name`); devolve o tipo e os formatos possíveis |
| `POST /api/upload/start` | começa um envio que dá pra continuar (`{name, size, hint}` → `{id, offset}`) |
| `POST /api/upload?id=…&offset=N` | manda o arquivo a partir do byte N; se a conexão cair, o que chegou fica guardado (409 devolve o ponto certo) |
| `GET /api/upload`, `GET /api/upload/:id` | envios deste aparelho ainda no prazo (inteiros ou parados) |
| `DELETE /api/upload/:id` | apaga o arquivo enviado |
| `GET /api/jobs` | histórico deste aparelho, só da última hora |
| `POST /api/jobs` | cria uma tarefa (`mp4`, `mp3`, `wav`, `srt`; legenda em `subs: {lang, embed}`), ou converte um envio (`{upload, to}`; `to: "compress"` com `compress: {mb, format}` converte e comprime numa passada só). `img` põe uma foto na fila; live do YouTube aceita `liveLast` em segundos (0 = do começo) |
| `GET /api/jobs/:id`, `DELETE`, `/file` | acompanha, cancela (ativa) ou apaga de vez (terminada), baixa |
| `POST /api/jobs/:id/link` → `GET /a/<token>/<nome>` | link temporário do arquivo pronto: abre em qualquer aparelho e morre junto com o arquivo |
| `GET /api/media` | baixa foto/vídeo direto de CDNs permitidos |
| `GET /api/status` | saúde completa pra admin (yt-dlp, ffmpeg, WARP, PO token, disco, fila, login do YouTube) |
| `POST /api/cookies` | renova os cookies do YouTube (valida antes de trocar) |

## yt-dlp

`scripts/update-ytdlp.sh` atualiza com segurança, em vez do `yt-dlp -U` direto em produção:
1. baixa a versão nova à parte e testa num link público, sem cookies;
2. espera a fila esvaziar;
3. guarda a anterior em `yt-dlp.prev` e troca de forma atômica;
4. testa de novo e, se falhar, volta a anterior.

Ele roda a cada 12 h, pelo timer do systemd ou pelo `start-vps.sh`.
