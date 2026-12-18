// Generates 8 story-continuation comic fixtures (p2, p3 for ja/ko/zh/en) alongside existing page 1 fixtures.
// Keeps existing tests/fixtures/comics/{ja,ko,zh,en}.{jpg,gt.json} untouched.
// Usage: node tools/phase5-verify/gen-story-fixtures.mjs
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
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find(existsSync);
if (!CHROME) throw new Error('Chrome/Edge not found');

const W = 800, H = 1130;

const PAGES = {
  'ja-p2': {
    lang: 'ja', page: 2, direction: 'rtl', style: 'slice_of_life',
    font: "'Yu Gothic','MS Gothic',sans-serif",
    items: [
      { text: '健二、もう止めるな。', type: 'speech', x: 560, y: 60, w: 150, h: 310, vertical: true, size: 28 },
      { text: '俺たちは仲間だろ！', type: 'speech', x: 110, y: 70, w: 150, h: 290, vertical: true, size: 28 },
      { text: 'ゴゴゴ', type: 'sfx', x: 430, y: 630, w: 230, h: 120, size: 70 },
      { text: '一人で決着をつける。', type: 'speech', x: 90, y: 590, w: 155, h: 330, vertical: true, size: 28 }
    ]
  },
  'ja-p3': {
    lang: 'ja', page: 3, direction: 'rtl', style: 'slice_of_life',
    font: "'Yu Gothic','MS Gothic',sans-serif",
    items: [
      { text: '健二！無茶をするな！', type: 'speech', x: 560, y: 60, w: 155, h: 320, vertical: true, size: 28 },
      { text: '心配するな、すぐ戻る。', type: 'speech', x: 110, y: 70, w: 155, h: 330, vertical: true, size: 28 },
      { text: 'こうして二人は別れた。', type: 'narration', x: 430, y: 600, w: 320, h: 85, size: 24 }
    ]
  },
  'ko-p2': {
    lang: 'ko', page: 2, direction: 'ltr', style: 'slice_of_life',
    font: "'Malgun Gothic',sans-serif",
    items: [
      { text: '민수야, 가방 두고 갔잖아!', type: 'speech', x: 60, y: 65, w: 330, h: 175, size: 28 },
      { text: '어? 진짜네, 고마워 지수야!', type: 'speech', x: 420, y: 310, w: 330, h: 185, size: 27 },
      { text: '맨날 깜빡하냐, 진짜.', type: 'speech', x: 80, y: 700, w: 320, h: 170, size: 28 }
    ]
  },
  'ko-p3': {
    lang: 'ko', page: 3, direction: 'ltr', style: 'slice_of_life',
    font: "'Malgun Gothic',sans-serif",
    items: [
      { text: '지수야, 방과 후에 떡볶이 먹을래?', type: 'speech', x: 60, y: 65, w: 350, h: 185, size: 26 },
      { text: '좋아! 대신 네가 사는 거야!', type: 'speech', x: 420, y: 315, w: 330, h: 180, size: 27 },
      { text: '알았어, 약속할게!', type: 'speech', x: 85, y: 700, w: 300, h: 165, size: 28 }
    ]
  },
  'zh-p2': {
    lang: 'zh', page: 2, direction: 'ltr', style: 'wuxia',
    font: "'Microsoft YaHei','SimSun',sans-serif",
    items: [
      { text: '师妹，此剑寒气逼人，不可轻触。', type: 'speech', x: 55, y: 60, w: 355, h: 195, size: 26 },
      { text: '师兄，这莫非就是传说中的霜月剑？', type: 'speech', x: 415, y: 310, w: 350, h: 195, size: 26 },
      { text: '正是。师父闭关前曾托我寻回它。', type: 'speech', x: 65, y: 660, w: 350, h: 205, size: 26 }
    ]
  },
  'zh-p3': {
    lang: 'zh', page: 3, direction: 'ltr', style: 'wuxia',
    font: "'Microsoft YaHei','SimSun',sans-serif",
    items: [
      { text: '魔教的人已经盯上青云山了。', type: 'speech', x: 60, y: 65, w: 345, h: 185, size: 27 },
      { text: '师兄放心，我定与你并肩作战！', type: 'speech', x: 420, y: 315, w: 340, h: 190, size: 27 },
      { text: '好，今夜我们便去见师父。', type: 'speech', x: 75, y: 680, w: 335, h: 185, size: 27 }
    ]
  },
  'en-p2': {
    lang: 'en', page: 2, direction: 'ltr', style: 'mystery',
    font: "'Comic Sans MS',Arial,sans-serif",
    items: [
      { text: 'Elena, grab the lantern and run!', type: 'speech', x: 60, y: 65, w: 340, h: 180, size: 26 },
      { text: "No, Marcus! I'm not leaving you here!", type: 'speech', x: 420, y: 315, w: 340, h: 190, size: 25 },
      { text: 'The stairs are collapsing! Move!', type: 'speech', x: 75, y: 680, w: 335, h: 180, size: 26 }
    ]
  },
  'en-p3': {
    lang: 'en', page: 3, direction: 'ltr', style: 'mystery',
    font: "'Comic Sans MS',Arial,sans-serif",
    items: [
      { text: 'Marcus, look—the light hurts it!', type: 'speech', x: 60, y: 65, w: 340, h: 180, size: 26 },
      { text: "Keep shining it! I'll seal the gate!", type: 'speech', x: 420, y: 315, w: 340, h: 185, size: 26 },
      { text: 'Just one more second... got it!', type: 'speech', x: 75, y: 685, w: 335, h: 175, size: 26 }
    ]
  }
};

function itemHtml(it, i) {
  const base = `position:absolute;left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px;display:flex;align-items:center;justify-content:center;`;
  const textStyle = `font-size:${it.size}px;line-height:1.25;font-weight:700;text-align:center;word-break:keep-all;${it.vertical ? 'writing-mode:vertical-rl;' : `max-width:${it.w - 48}px;`}`;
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

function pageHtml(p) {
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

for (const [id, p] of Object.entries(PAGES)) {
  const htmlPath = join(SRC, `${id}.html`);
  writeFileSync(htmlPath, pageHtml(p), 'utf8');
  const url = pathToFileURL(htmlPath).href;
  const common = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${W},${H}`, '--virtual-time-budget=3000'];
  const jpg = join(OUT, `${id}.jpg`);
  execFileSync(CHROME, [...common, `--screenshot=${jpg}`, url], { stdio: 'ignore' });
  const dom = execFileSync(CHROME, [...common, '--dump-dom', url], { encoding: 'utf8' });
  const m = dom.match(/<pre id="gt">([\s\S]*?)<\/pre>/);
  if (!m || !m[1].trim()) throw new Error(`No ground truth for ${id}`);
  const items = JSON.parse(m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
  const buf = readFileSync(jpg);
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error(`${id}.jpg is not JPEG`);
  writeFileSync(join(OUT, `${id}.gt.json`), JSON.stringify({ id, lang: p.lang, page: p.page, direction: p.direction, style: p.style, width: W, height: H, image: `${id}.jpg`, items }, null, 2) + '\n');
  console.log(`${id}: ${items.length} items, ${buf.length} bytes`);
}
