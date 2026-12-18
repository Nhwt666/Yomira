// Renders 4 real comic test pages (ja/ko/zh/en) with system CJK/Latin fonts via headless Chrome,
// and writes exact ground truth (boxes measured from the live DOM, normalized 0..1000 [ymin,xmin,ymax,xmax]).
// Usage: node tools/cf-vision-probe/gen-fixtures.mjs
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = join(ROOT, 'tests/fixtures/comics');
const SRC = join(OUT, 'src');
mkdirSync(SRC, { recursive: true });

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(existsSync);
if (!CHROME) throw new Error('Chrome/Edge not found');

const W = 800, H = 1130;

// x,y,w,h in CSS px. kind: speech | narration | sfx. vertical: JA tategaki.
const PAGES = {
  ja: {
    direction: 'rtl', font: "'Yu Gothic','MS Gothic',sans-serif",
    items: [
      { text: 'おい、待てよ！', type: 'speech', x: 560, y: 60, w: 150, h: 260, vertical: true, size: 30 },
      { text: 'もう遅いんだ…', type: 'speech', x: 120, y: 80, w: 140, h: 240, vertical: true, size: 30 },
      { text: 'ドン', type: 'sfx', x: 420, y: 640, w: 200, h: 120, size: 84 },
      { text: 'どこへ行くつもりだ？', type: 'speech', x: 90, y: 600, w: 160, h: 340, vertical: true, size: 28 }
    ]
  },
  ko: {
    direction: 'ltr', font: "'Malgun Gothic',sans-serif",
    items: [
      { text: '야, 어디 가는 거야?', type: 'speech', x: 70, y: 70, w: 300, h: 170, size: 30 },
      { text: '학교 늦었어! 먼저 갈게!', type: 'speech', x: 430, y: 330, w: 310, h: 180, size: 28 },
      { text: '잠깐만, 같이 가자!', type: 'speech', x: 90, y: 720, w: 300, h: 170, size: 30 }
    ]
  },
  zh: {
    direction: 'ltr', font: "'Microsoft YaHei','SimSun',sans-serif",
    items: [
      { text: '三年后，青云山。', type: 'narration', x: 40, y: 40, w: 300, h: 70, size: 28 },
      { text: '师兄，你终于回来了！', type: 'speech', x: 420, y: 140, w: 320, h: 180, size: 30 },
      { text: '这次下山，我找到了那把剑。', type: 'speech', x: 70, y: 660, w: 340, h: 200, size: 28 }
    ]
  },
  en: {
    direction: 'ltr', font: "'Comic Sans MS',Arial,sans-serif",
    items: [
      { text: 'Meanwhile, at the old lighthouse...', type: 'narration', x: 40, y: 40, w: 380, h: 80, size: 24 },
      { text: "Wait! Don't open that door!", type: 'speech', x: 430, y: 150, w: 310, h: 170, size: 28 },
      { text: "Too late... it's already awake.", type: 'speech', x: 80, y: 680, w: 320, h: 180, size: 28 }
    ]
  }
};

function itemHtml(it, i) {
  const base = `position:absolute;left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px;display:flex;align-items:center;justify-content:center;`;
  const textStyle = `font-size:${it.size}px;line-height:1.25;font-weight:700;text-align:center;word-break:keep-all;${it.vertical ? 'writing-mode:vertical-rl;' : `max-width:${it.w - 50}px;`}`;
  if (it.type === 'sfx') {
    return `<div class="it" data-i="${i}" data-type="sfx" style="${base}"><span class="t" style="${textStyle}max-width:none;white-space:nowrap;color:#fff;-webkit-text-stroke:4px #000;paint-order:stroke fill;font-weight:900;transform:rotate(-8deg)">${it.text}</span></div>`;
  }
  const shape = it.type === 'narration'
    ? 'background:#fff;border:3px solid #000;border-radius:2px;'
    : 'background:#fff;border:3px solid #000;border-radius:50%;';
  const tail = it.type === 'speech'
    ? `<div style="position:absolute;left:${it.w / 2 - 12}px;top:${it.h - 6}px;width:0;height:0;border-left:14px solid transparent;border-right:14px solid transparent;border-top:34px solid #000"></div>`
    : '';
  return `<div class="it" data-i="${i}" data-type="${it.type}" style="${base}${shape}box-sizing:border-box">${tail}<span class="t" style="${textStyle}color:#111">${it.text}</span></div>`;
}

function pageHtml(lang, p) {
  // Panels + simple figures so the page reads as a comic, not a text card.
  const panels = `
    <div class="pn" style="left:20px;top:20px;width:760px;height:520px"></div>
    <div class="pn" style="left:20px;top:560px;width:370px;height:550px"></div>
    <div class="pn" style="left:410px;top:560px;width:370px;height:550px"></div>
    <div class="hd" style="left:300px;top:330px"></div><div class="bd" style="left:290px;top:440px"></div>
    <div class="hd" style="left:470px;top:380px;background:#999"></div><div class="bd" style="left:460px;top:490px;height:50px"></div>
    <div class="hd" style="left:250px;top:880px"></div><div class="bd" style="left:240px;top:990px;height:120px"></div>
    <div class="hd" style="left:600px;top:850px;background:#aaa"></div><div class="bd" style="left:590px;top:960px;height:150px"></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden;background:#fff;font-family:${p.font}}
    .pn{position:absolute;border:4px solid #000;box-sizing:border-box;background:repeating-linear-gradient(135deg,#fff 0 10px,#f0f0f0 10px 12px)}
    .hd{position:absolute;width:110px;height:110px;border-radius:50%;background:#ccc;border:3px solid #000}
    .bd{position:absolute;width:130px;height:100px;border-radius:40px 40px 0 0;background:#ddd;border:3px solid #000;border-bottom:none}
    #gt{display:none}
  </style></head><body>${panels}${p.items.map(itemHtml).join('')}<pre id="gt"></pre>
  <script>
    const n = (v, d) => Math.max(0, Math.min(1000, Math.round(v / d * 1000)));
    const box = (r) => [n(r.top, ${H}), n(r.left, ${W}), n(r.bottom, ${H}), n(r.right, ${W})];
    document.fonts.ready.then(() => {
      const out = [...document.querySelectorAll('.it')].map((el) => {
        const t = el.querySelector('.t').getBoundingClientRect();
        const b = el.getBoundingClientRect();
        const type = el.dataset.type;
        return { text: el.querySelector('.t').textContent, type, text_box: box(t), bubble_box: type === 'sfx' ? null : box(b) };
      });
      document.getElementById('gt').textContent = JSON.stringify(out);
    });
  </script></body></html>`;
}

for (const [lang, p] of Object.entries(PAGES)) {
  const htmlPath = join(SRC, `${lang}.html`);
  writeFileSync(htmlPath, pageHtml(lang, p), 'utf8');
  const url = pathToFileURL(htmlPath).href;
  const common = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${W},${H}`, '--virtual-time-budget=3000'];
  const jpg = join(OUT, `${lang}.jpg`);
  execFileSync(CHROME, [...common, `--screenshot=${jpg}`, url], { stdio: 'ignore' });
  const dom = execFileSync(CHROME, [...common, '--dump-dom', url], { encoding: 'utf8' });
  const m = dom.match(/<pre id="gt">([\s\S]*?)<\/pre>/);
  if (!m || !m[1].trim()) throw new Error(`No ground truth for ${lang}`);
  const items = JSON.parse(m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
  const buf = readFileSync(jpg);
  // JPEG SOI marker check: Chrome picks format from the extension.
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error(`${lang}.jpg is not JPEG`);
  writeFileSync(join(OUT, `${lang}.gt.json`), JSON.stringify({ lang, direction: p.direction, width: W, height: H, image: `${lang}.jpg`, items }, null, 2) + '\n');
  console.log(`${lang}: ${items.length} items, ${buf.length} bytes`);
}
