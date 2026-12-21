/* 仮想の貼り合わせ試験（前半）：いくつかの設定で印刷用PDFを作り、割り付けの値を JSON に書き出す。
 * 使い方: node tests/make-pdfs.js <出力フォルダ> <原稿PNG> <ラベル用PNG>
 * 後半は tests/assemble.py（PDFを画像にして、紙を順番に重ね、原稿と比べる）。
 */
'use strict';
const fs = require('fs'), path = require('path');
const PDFLib = require('../vendor/pdf-lib.min.js');
const Core = require('../core.js')(PDFLib);

const [outDir, srcPng, labelPng] = process.argv.slice(2);
const labelBytes = fs.readFileSync(labelPng);
// 画面がないので、案内の文字は灰色の四角で代用する（大きさだけ本物に近づける）
const label = async (spec) => (spec.kind === 'v'
  ? { bytes: labelBytes, w: spec.size * 1.3, h: Array.from(spec.text).length * spec.size * 1.08 + spec.size * 0.4 }
  : { bytes: labelBytes, w: spec.maxW, h: spec.lines.reduce((a, l) => a + l.s * 1.25, 0) + 0.35 * (spec.lines.length - 1) });

const paper = (key, land) => { const [a, b] = Core.PAPERS[key]; return land ? { paperW: b, paperH: a } : { paperW: a, paperH: b }; };
const CASES = [
  { name: 'banner-lap', ...paper('A4', true), m: 5, join: 'lap', glue: 15, trim: false, count: [5, 1] },
  { name: 'banner-cut', ...paper('A4', true), m: 5, join: 'cut', glue: 15, trim: false, count: [5, 1] },
  { name: 'banner-lap-trim', ...paper('A4', true), m: 5, join: 'lap', glue: 15, trim: true, count: [4, 1] },
  { name: 'grid-lap', ...paper('A4', false), m: 5, join: 'lap', glue: 15, trim: false, count: [3, 3] },
  { name: 'grid-cut', ...paper('A4', false), m: 5, join: 'cut', glue: 15, trim: false, count: [3, 2] },
  { name: 'grid-cut-trim', ...paper('B5', true), m: 4, join: 'cut', glue: 12, trim: true, count: [2, 3] },
  { name: 'grid-lap-trim-a3', ...paper('A3', true), m: 6.5, join: 'lap', glue: 20, trim: true, count: [2, 2] },
  { name: 'borderless', ...paper('A4', false), m: 0, join: 'lap', glue: 10, trim: false, count: [2, 2] },
  { name: 'mm-lap', ...paper('A4', true), m: 5, join: 'lap', glue: 15, trim: false, size: [1000, 330] },
  { name: 'mm-cut', ...paper('B4', false), m: 3, join: 'cut', glue: 15, trim: false, size: [700, 500] },
  { name: 'single', ...paper('A4', true), m: 5, join: 'lap', glue: 15, trim: true, size: [200, 120] },
];

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const bytes = fs.readFileSync(srcPng);
  for (const c of CASES) {
    const { name, count, size, ...base } = c;
    const sz = size ? { W: size[0], H: size[1] } : Core.sizeFor(base, count[0], count[1]);
    const pl = Core.plan({ ...base, ...sz });
    if (!pl.ok) { console.log(name, 'NG', pl.reason); process.exitCode = 1; continue; }
    if (count && (pl.cols !== count[0] || pl.rows !== count[1])) { console.log(name, '枚数が合わない', pl.cols, pl.rows); process.exitCode = 1; }
    const pdf = await Core.buildPdf(pl, { kind: 'image', mime: 'image/png', bytes }, label, { paperLabel: 'テスト' });
    fs.writeFileSync(path.join(outDir, name + '.pdf'), pdf);
    fs.writeFileSync(path.join(outDir, name + '.json'), JSON.stringify({ p: pl.p, X: pl.X, Y: pl.Y, consts: Core.consts }));
    console.log(name, `${pl.cols}x${pl.rows}`, `${sz.W}x${sz.H}mm`, Core.guide(pl, 'テスト').order);
  }
  const t = await Core.buildTestPdf(paper('A4', true), label, { paperLabel: 'A4' });
  fs.writeFileSync(path.join(outDir, 'testprint.pdf'), t);
})();
