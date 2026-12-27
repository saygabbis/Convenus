'use strict';

// Live do YouTube ainda rolando: baixa do começo (ou os últimos minutos) até o ponto atual, sem
// esperar a live acabar. O yt-dlp com --live-from-start ficaria gravando até o fim; aqui a gente usa
// ele só pra achar os links (`--live-from-start -J`), pergunta ao YouTube qual é o pedaço mais novo e
// baixa os pedaços numerados (&sq=N) em paralelo com o curl, pelo mesmo caminho de rede da busca.
// Live sem os pedaços numerados: usa a playlist HLS, que guarda a última hora (ou menos).

const fs = require('node:fs');
const path = require('node:path');
const vod = require('./vod');

const MAX_SEC = vod.MAX_SEC;
const BATCH = 64;
const PACE_MS = 1100; // um lote a cada tanto: mais que uns 60 pedaços por segundo e o YouTube recusa
const PARALLEL = 8; // pedidos ao mesmo tempo em cada lote
const BATCHES = 4; // lotes ao mesmo tempo
const MAX_TRIES = 12;
let slot = 0; // quando sai o próximo lote (vale pro site todo: o limite é por IP, não por live)
const isHttps = (u) => /^https:\/\/[a-z0-9.-]+\.(googlevideo|youtube)\.com\//i.test(u || '');

/** Quantos segundos pegar: `last` (0 = desde o começo), nunca mais que o que existe nem que 4 h. */
const wantedSec = (last, total) => Math.min(last > 0 ? last : total, total, MAX_SEC);

const byQuality = (quality) => (a, b) => {
  const avc = (f) => /^avc1/.test(f.vcodec || '');
  const ok = (f) => !quality || f.height <= quality;
  return (ok(b) - ok(a)) || (ok(a) ? b.height - a.height : a.height - b.height) || (avc(b) - avc(a)) || ((b.fps || 0) - (a.fps || 0));
};

/** Escolhe os links: { video, audio } pra pedaços numerados. */
function pickDash(formats, kind, quality) {
  const fs_ = (formats || []).filter((f) => f.is_from_start && isHttps(f.url));
  const audio = fs_.filter((f) => f.vcodec === 'none' && f.acodec !== 'none')
    .sort((a, b) => (/mp4a/.test(b.acodec) - /mp4a/.test(a.acodec)) || (b.tbr || 0) - (a.tbr || 0))[0];
  const video = fs_.filter((f) => f.vcodec !== 'none' && f.height).sort(byQuality(quality))[0];
  if (kind !== 'mp4') return audio ? { audio } : null;
  return video && audio ? { video, audio } : null;
}

/** O mesmo, na playlist HLS (vídeo com som junto, ou vídeo e áudio separados). */
function pickHls(formats, kind, quality) {
  const hls = (formats || []).filter((f) => /m3u8/.test(f.protocol || '') && isHttps(f.url));
  const audio = hls.filter((f) => f.vcodec === 'none').sort((a, b) => (b.tbr || b.quality || 0) - (a.tbr || a.quality || 0))[0];
  const only = hls.filter((f) => f.vcodec !== 'none' && f.height && f.acodec === 'none').sort(byQuality(quality))[0];
  const both = hls.filter((f) => f.vcodec !== 'none' && f.height && f.acodec !== 'none').sort(byQuality(quality))[0];
  if (kind !== 'mp4') return audio ? { audio } : both ? { audio: both } : null;
  if (only && audio) return { video: only, audio };
  return both ? { video: both } : null;
}

const sqUrl = (url, n) => (/[?&]/.test(url) && url.includes('?') ? `${url}&sq=${n}` : `${url.replace(/\/$/, '')}/sq/${n}`);

/**
 * exec(cmd, args, opts) roda um programa e devolve { code, stdout, stderr }; stopped() diz se foi cancelado.
 * extract(fromStart) devolve o JSON do yt-dlp. Resolve com { inputs: [{ file, type }], len, note } ou lança.
 */
async function download({ extract, exec, stopped, dir, kind, quality, last, proxy, onPhase, onProgress, freeBytes }) {
  // proxy() só é sabido depois da busca (os links valem pro IP que buscou).
  const net = () => ['-sS', '--connect-timeout', '15', ...(proxy() ? ['-x', proxy().replace(/^socks5:/, 'socks5h:')] : [])];
  const cancel = () => { if (stopped()) throw new Error('cancelado'); };

  let info = null;
  try {
    info = await extract(true);
  } catch (e) {
    if (/robô|login|privado|indispon/i.test(e.message)) throw e;
  }
  cancel();
  if (info && !info.is_live) return { ended: true };

  let plan = null; // { video?: [urls], audio?: [urls], len, note }
  const dash = info && pickDash(info.formats, kind, quality);
  if (dash) plan = await planDash(dash);
  if (!plan) {
    cancel();
    const live = await extract(false);
    if (!live.is_live) return { ended: true };
    const hls = pickHls(live.formats, kind, quality);
    if (hls) plan = await planHls(hls);
  }
  if (!plan) throw new Error('O YouTube não liberou o que já passou dessa live. Tenta de novo quando ela acabar.');

  async function planDash(pick) {
    const ref = pick.audio;
    const h = await exec('curl', [...net(), '-I', '--max-time', '30', ref.url], {});
    const head = Number((/x-head-seqnum:\s*(\d+)/i.exec(h.stdout) || [])[1]);
    if (!Number.isInteger(head) || head < 2) return null;
    const each = Number(ref.target_duration) || Number((/x-head-time-sec:\s*(\d+)/i.exec(h.stdout) || [])[1]) / head || 5;
    const total = head * each;
    const end = head - 1; // o último ainda pode estar sendo escrito
    let start = Math.max(0, end - Math.ceil(wantedSec(last, total) / each) + 1);
    // Live muito longa: o YouTube joga fora o começo. Acha o pedaço mais antigo que ainda existe.
    const exists = async (n) => {
      cancel();
      const r = await exec('curl', [...net(), '--fail', '-r', '0-1', '--max-time', '20', '-o', '/dev/null', sqUrl(ref.url, n)], {});
      return r.code === 0;
    };
    let note = '';
    if (!(await exists(start))) {
      if (!(await exists(end))) return null;
      let lo = start, hi = end;
      while (hi - lo > Math.max(1, 5 / each)) {
        const mid = Math.floor((lo + hi) / 2);
        if (await exists(mid)) hi = mid; else lo = mid;
      }
      start = hi;
      note = 'O YouTube já apagou o começo dessa live: veio do ponto mais antigo que ainda existe';
    } else if (!last && total > MAX_SEC) note = 'Live com mais de 4 h: vieram as últimas 4 h';
    const list = (f) => Array.from({ length: end - start + 1 }, (_, i) => sqUrl(f.url, start + i));
    // Links vencidos, ou o IP de saída mudou no meio (WARP): busca de novo e segue do mesmo pedaço.
    const refresh = async () => {
      const again = pickDash((await extract(true)).formats, kind, quality);
      if (!again) return;
      for (const k of ['video', 'audio']) if (pick[k] && again[k]?.format_id === pick[k].format_id) plan[k] = list(again[k]);
    };
    return {
      refresh, ...(pick.video ? { video: list(pick.video) } : {}), audio: list(pick.audio), len: (end - start + 1) * each, note,
      kbps: (pick.video?.tbr || 0) + (pick.audio.tbr || 0),
    };
  }

  async function planHls(pick) {
    const read = async (f) => {
      const r = await exec('curl', [...net(), '--fail', '-L', '--max-time', '30', f.url], { maxStdout: 16 * 1024 * 1024 });
      if (r.code !== 0) throw new Error('O YouTube não respondeu com os pedaços dessa live. Tenta de novo.');
      return vod.parse(r.stdout, f.url);
    };
    const out = {};
    const lists = {};
    for (const k of ['video', 'audio']) if (pick[k]) lists[k] = await read(pick[k]);
    const total = Math.min(...Object.values(lists).map((l) => l.total));
    const want = wantedSec(last, total);
    for (const [k, l] of Object.entries(lists)) out[k] = l.segs.filter((s) => s.start + s.dur > l.total - want).map((s) => s.url);
    if (!Object.values(out).every((x) => x.length && x.every(isHttps))) return null;
    const min = Math.max(1, Math.round(total / 60));
    return {
      ...out, len: want, kbps: (pick.video?.tbr || 0) + (pick.audio?.tbr || 0),
      note: !last || last > total + 60 ? `O YouTube só guarda os últimos ${min} min dessa live: veio tudo que existe` : '',
    };
  }

  // Pedaços + arquivo montado = duas vezes o tamanho por um instante.
  if (plan.kbps && (plan.len * plan.kbps * 1000 / 8) * 2 > freeBytes()) throw new Error('Essa live é grande demais pro espaço livre agora. Escolhe um trecho menor.');

  // Pedaços numerados andam no mesmo ritmo; na playlist HLS o vídeo pesa bem mais que o som.
  const weightOf = (k) => (k === 'video' && !plan.refresh ? 5 : 1);
  const tracks = ['audio', 'video'].filter((k) => plan[k]);
  const count = tracks.reduce((a, k) => a + plan[k].length * weightOf(k), 0);
  let done = 0;
  const inputs = [];
  let renewals = 0;

  // Baixa os pedaços de uma faixa em lotes que se sobrepõem e monta o arquivo na ordem. Quase todo lote
  // tem um pedaço que fica mudo; ele é largado em 4 s e volta depois, sem segurar os outros.
  async function track(k) {
    const file = path.join(dir, `.live-${k}`);
    fs.rmSync(file, { force: true });
    const total = plan[k].length;
    const weight = weightOf(k);
    const seg = (i) => path.join(dir, `.seg-${k}-${i}`);
    const state = new Uint8Array(total); // 0 falta, 1 baixado, 2 desistiu
    const tries = new Uint8Array(total);
    const late = []; // { i, after }: pedaços pra tentar de novo
    const flying = new Set();
    let next = 0, written = 0, missing = 0, resume = 0, blocked = 0, n = 0, failed = null;

    const flush = () => {
      for (; written < total && state[written]; written++) {
        if (state[written] === 1) {
          fs.appendFileSync(file, fs.readFileSync(seg(written)), { mode: 0o600 });
          fs.rmSync(seg(written), { force: true });
        }
        done += weight;
      }
      onProgress(Math.min(1, done / count));
    };
    const fetchBatch = async (list) => {
      const cfg = path.join(dir, `.live-cfg-${k}-${n++}`);
      fs.writeFileSync(cfg, list.map((i) => `url = "${plan[k][i]}"\noutput = "${seg(i)}"\n`).join(''), { mode: 0o600 });
      await exec('curl', [...net(), '--fail', '--speed-limit', '1000', '--speed-time', '4', '--max-time', '60', '--remove-on-error',
        '--parallel', '--parallel-max', String(PARALLEL), '-K', cfg], {});
      fs.rmSync(cfg, { force: true });
      const lost = list.filter((i) => !fs.existsSync(seg(i)));
      for (const i of list) state[i] = 1;
      for (const i of lost) {
        state[i] = 0;
        if (++tries[i] >= MAX_TRIES) { state[i] = 2; missing++; } else late.push({ i, after: Date.now() + 1000 });
      }
      // Muitas recusas (401) de uma vez é ritmo: 1 s de pausa e o mesmo link volta a valer. Se nem assim vier
      // nada, o link venceu ou o IP de saída mudou: busca links novos.
      if (lost.length > 8) resume = Math.max(resume, Date.now() + (lost.length === list.length ? 2500 : 1000));
      if (lost.length < list.length) blocked = 0;
      else if (list.length > 8) blocked++;
      flush();
    };

    while (written < total) {
      cancel();
      if (failed) throw failed;
      if (missing > 3 && missing > total * 0.02) throw new Error('O YouTube parou de mandar os pedaços dessa live. Tenta de novo daqui a pouco.');
      if (blocked >= 2 && !flying.size) {
        if (!plan.refresh || renewals >= 6) throw new Error('O YouTube parou de mandar os pedaços dessa live. Tenta de novo daqui a pouco.');
        renewals++;
        blocked = 0;
        await plan.refresh();
      }
      const now = Date.now();
      let list = [];
      if (now >= resume && (!plan.refresh || now >= slot) && flying.size < BATCHES && blocked < 2) {
        // Os atrasados vão num lote só deles; os novos param se a fila de espera pra montar crescer demais.
        const ready = late.filter((x) => x.after <= now).slice(0, BATCH);
        if (ready.length) {
          for (const x of ready) late.splice(late.indexOf(x), 1);
          list = ready.map((x) => x.i);
        } else if (next < total && next - written < BATCH * 16) {
          for (; next < total && list.length < BATCH; next++) list.push(next);
        }
      }
      if (list.length) {
        if (plan.refresh) slot = now + PACE_MS * list.length / BATCH;
        const p = fetchBatch(list).catch((e) => { failed = e; }).finally(() => flying.delete(p));
        flying.add(p);
      } else await Promise.race([...flying, new Promise((ok) => setTimeout(ok, 100))]);
    }
    return file;
  }

  // Uma faixa de cada vez: o limite de pedaços por segundo do YouTube vale pro total (testado: as duas
  // juntas levam recusa em tudo).
  for (const k of tracks) {
    onPhase(k === 'video' ? 'Baixando a live' : 'Baixando o som da live');
    inputs.push({ file: await track(k), type: k });
  }
  return { inputs, len: plan.len, note: plan.note };
}

/** Junta (cópia, sem perder nada) ou converte o som. */
function muxArgs({ inputs, kind, quality, title, out }) {
  const v = inputs.findIndex((x) => x.type === 'video');
  const a = inputs.findIndex((x) => x.type === 'audio');
  const codec = kind === 'mp4'
    ? ['-map', `${v}:v:0`, '-map', a >= 0 ? `${a}:a:0` : `${v}:a:0?`, '-c', 'copy', '-movflags', '+faststart']
    : ['-map', `${a}:a:0`, '-vn', ...(kind === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', `${quality}k`] : ['-c:a', 'pcm_s16le'])];
  return ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...inputs.flatMap((x) => ['-i', `file:${x.file}`]), ...codec,
    '-map_metadata', '-1', '-metadata', `title=${title}`, '-progress', 'pipe:1', '-nostats', `file:${out}`];
}

module.exports = { download, muxArgs, pickDash, pickHls, wantedSec, sqUrl, MAX_SEC };
