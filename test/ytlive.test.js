'use strict';

// Live do YouTube em andamento, sem rede: o "curl" é uma função que cria os pedaços.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const live = require('../lib/ytlive');

const HEAD = 299; // pedaço mais novo (1 s cada)
const url = (n) => `https://rr1.googlevideo.com/videoplayback?itag=${n}`;
const info = {
  is_live: true,
  formats: [
    { format_id: '140', is_from_start: true, vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, target_duration: 1, url: url(140) },
    { format_id: '136', is_from_start: true, vcodec: 'avc1.4d', acodec: 'none', height: 720, tbr: 1500, target_duration: 1, url: url(136) },
    { format_id: '137', is_from_start: true, vcodec: 'avc1.64', acodec: 'none', height: 1080, tbr: 3000, target_duration: 1, url: url(137) },
  ],
};

function run(t, { last = 0, oldest = 0, flaky = false, kind = 'mp4', extract } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convenus-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let hits = 0;
  const exec = async (cmd, args) => {
    assert.equal(cmd, 'curl');
    if (args.includes('-I')) return { code: 0, stdout: `HTTP/2 200\r\nx-head-seqnum: ${HEAD}\r\n\r\n`, stderr: '' };
    const k = args.indexOf('-K');
    if (k < 0) {
      const n = Number(/sq=(\d+)/.exec(args.at(-1))?.[1] ?? /sq=(\d+)/.exec(args.join(' '))[1]);
      return n >= oldest && n <= HEAD ? { code: 0, stdout: 'ok', stderr: '' } : { code: 22, stdout: '', stderr: '' };
    }
    const cfg = fs.readFileSync(args[k + 1], 'utf8');
    let bad = false;
    for (const [, u, out] of cfg.matchAll(/url = "([^"]+)"\noutput = "([^"]+)"/g)) {
      hits++;
      if (flaky && hits % 40 === 0) { bad = true; continue; } // 401 de vez em quando
      fs.writeFileSync(out, `[${/itag=(\d+)/.exec(u)[1]}:${/sq=(\d+)/.exec(u)[1]}]`);
    }
    return { code: bad ? 22 : 0, stdout: '', stderr: bad ? 'curl: (22) 401' : '' };
  };
  return live.download({
    extract: extract || (async () => info), exec, stopped: () => false, dir, kind, quality: 720, last, proxy: () => '',
    onPhase() {}, onProgress() {}, freeBytes: () => 1e12,
  });
}
const parts = (r, type) => [...fs.readFileSync(r.inputs.find((x) => x.type === type).file, 'utf8').matchAll(/\[(\d+):(\d+)\]/g)].map((m) => [Number(m[1]), Number(m[2])]);

test('live: do começo até agora, em ordem, na qualidade pedida, mesmo com recusas no meio', async (t) => {
  const r = await run(t, { flaky: true });
  for (const [type, itag] of [['audio', 140], ['video', 136]]) {
    const got = parts(r, type);
    assert.ok(got.every(([i]) => i === itag));
    assert.ok(got.every(([, n], i) => i === 0 || n === got[i - 1][1] + 1), 'nenhum pedaço faltando nem fora de ordem');
    assert.equal(got[0][1], 0);
    assert.ok(got.at(-1)[1] >= HEAD - 3);
  }
});

test('live: só os últimos 2 minutos', async (t) => {
  const r = await run(t, { last: 120 });
  assert.ok(Math.abs(parts(r, 'video').length - 120) <= 3);
  assert.ok(Math.abs(r.len - 120) <= 3);
});

test('live: começo já apagado pelo YouTube vem do ponto mais antigo, com aviso', async (t) => {
  const r = await run(t, { oldest: 150, kind: 'mp3' });
  assert.ok(Math.abs(parts(r, 'audio')[0][1] - 150) <= 5);
  assert.match(r.note, /já apagou o começo/);
});

test('live que acabou no meio do caminho avisa pra baixar como vídeo normal', async (t) => {
  assert.deepEqual(await run(t, { extract: async () => ({ is_live: false }) }), { ended: true });
});
