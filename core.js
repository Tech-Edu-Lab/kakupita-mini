/* かくピタくん mini core: 紙の割り付けの計算と、印刷用PDFの作成（ブラウザ / Node 共通）
 *
 * 座標の約束（すべて mm）
 *   仕上がり座標 (X, Y): 絵の左上が原点、X 右向き・Y 下向き。絵の大きさ W × H。
 *   用紙座標 (u, v): 用紙の左上が原点。u = X - x.pa0、v = Y - y.pa0。PDF は pt・左下原点に変換。
 *
 * 紙は「列（X 方向）」×「段（Y 方向）」の格子に並ぶ。横と縦は同じ計算（layout）を1回ずつ行う。
 * 重ねる順番はいつも「あとの紙が上」：左から右へ、上の段から下の段へ。
 *   → 各紙の見える範囲は [x.vs, x.ve] × [y.vs, y.ve] の長方形になる。
 *
 * 1方向の紙 k が持つ値
 *   pa0, pa1 : 紙の両端の位置        cs, ce : 絵を印刷する範囲
 *   vs, ve   : 見える範囲（継ぎ目）  startType : edge / lap（切らずに上に重ねる）/ cut（切って上に重ねる）
 *   endType  : edge / glue（のりしろ。次の紙が上に重なる）
 *   hid0     : 次の紙の端が来る位置（ここから先は隠れる）  cutPos : 切り取り線の位置  streak : 白いすじの範囲
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.MiniCore = factory(root.PDFLib);
})(typeof self !== 'undefined' ? self : this, function (PDFLib) {
  'use strict';

  const K = 72 / 25.4;      // mm → pt
  const PAPERS = { A4: [210, 297], A3: [297, 420], B4: [257, 364], B5: [182, 257] };   // 短辺 × 長辺
  const SAFE = 4;           // のりしろのうち、継ぎ目側の「淡くしない」幅（ずれの許容幅）
  const CUT_W = 0.5;        // 切り取り線の太さ
  const BLEED = 3;          // 切って重ねる側の塗り足し
  const TRIM = 2;           // 外周を切り落とすとき、仕上がり線の外に取る幅
  const GUIDE_IN = 0.6;     // 「紙の端を合わせる線」を、隠れる側へ寄せる量
  const MIN_ZONE = 6;       // 切らずに重ねるとき、のりしろのうち印刷できる幅の下限
  const MIN_PITCH = 40;     // 1枚あたりに進む長さの下限
  const MAX_SHEETS = 60;
  const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
  const num = (i) => CIRCLED[i] || `(${i + 1})`;
  const fmt = (v) => Math.round(v).toLocaleString('ja-JP');

  // 2D アフィン行列 [a b c d e f]（PDF の cm と同じ並び）。mul(A, B) は「B のあと A」。
  const mul = (A, B) => [
    A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1],
    A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3],
    A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5],
  ];
  const ap = (M, x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];

  /** 1方向の条件。A = その方向の紙の長さ。cap(n) = n枚で作れる絵の長さ、need(D) = 長さ D に必要な枚数 */
  function spec(A, p) {
    const t = p.trim ? TRIM : 0, m = p.m;
    if (!(p.glue > 0)) return { ok: false, reason: 'のりしろの幅を入力してください。' };
    if (p.join === 'cut') {
      const e = BLEED + CUT_W, ext = p.glue + e, P = A - 2 * m - 2 * t;
      if (P - ext < MIN_PITCH) return { ok: false, reason: '余白やのりしろが大きすぎて、1枚に入る絵の幅が残りません。' };
      return { ok: true, cut: true, A, m, e, g: p.glue, ext, P,
        cap: (n) => n * P - (n - 1) * ext,
        need: (D) => (D <= P + 1e-6 ? 1 : Math.ceil((D - ext) / (P - ext) - 1e-9)) };
    }
    const ov = p.glue, o = m + t;
    if (ov < m + MIN_ZONE) return { ok: false, reason: `のりしろの幅を ${Math.ceil(m + MIN_ZONE)}mm 以上にしてください（印刷できない余白より ${MIN_ZONE}mm 以上広くします）。` };
    if (A - ov < MIN_PITCH || A - 2 * o < MIN_PITCH) return { ok: false, reason: '余白やのりしろが大きすぎて、1枚に入る絵の幅が残りません。' };
    return { ok: true, cut: false, A, m, o, ov,
      cap: (n) => n * A - (n - 1) * ov - 2 * o,
      need: (D) => (D <= A - 2 * o + 1e-6 ? 1 : Math.ceil((D + 2 * o - ov) / (A - ov) - 1e-9)) };
  }

  /** 1方向の割り付け。長さ D の絵を、必要な枚数の紙に同じ間隔で割り付ける */
  function layout(sp, D) {
    const n = sp.need(D), A = sp.A, m = sp.m, out = [];
    if (sp.cut) {
      // 切って重ねる：どの紙も「印刷する幅」を同じにして、紙の中央に置く
      const c = (D + (n - 1) * sp.ext) / n, off = (A - c) / 2;
      let acc = 0;
      for (let k = 0; k < n; k++) {
        const first = k === 0, last = k === n - 1, se = first ? 0 : sp.e, ee = last ? 0 : sp.g;
        const vs = acc; acc += c - se - ee;
        const ve = last ? D : acc, cs = vs - se, ce = ve + ee, pa0 = cs - off;
        out.push({ k, pa0, pa1: pa0 + A, cs, ce, vs, ve, startType: first ? 'edge' : 'cut', endType: last ? 'edge' : 'glue',
          cutPos: first ? null : vs - BLEED - CUT_W / 2, hid0: last ? null : ve - BLEED, streak: null });
      }
      return out;
    }
    // 切らずに重ねる：紙を同じ間隔でずらして並べる。上になる紙の端（余白の幅）が白いすじになる
    const pitch = n > 1 ? (D + 2 * sp.o - A) / (n - 1) : 0, p0 = n > 1 ? -sp.o : (D - A) / 2;
    for (let k = 0; k < n; k++) {
      const first = k === 0, last = k === n - 1, pa0 = p0 + k * pitch, next = pa0 + pitch;
      out.push({ k, pa0, pa1: pa0 + A, cs: Math.max(0, pa0 + m), ce: Math.min(D, pa0 + A - m),
        vs: first ? 0 : pa0, ve: last ? D : next, startType: first ? 'edge' : 'lap', endType: last ? 'edge' : 'glue',
        cutPos: null, hid0: last ? null : next, streak: !first && m > 0 ? [pa0, pa0 + m] : null });
    }
    return out;
  }

  /** 割り付け全体。p: {W, H, paperW, paperH, m, join('lap'|'cut'), glue, trim} */
  function plan(p) {
    const fail = (reason) => ({ ok: false, reason, p });
    if (!(p.W > 0 && p.H > 0)) return fail('絵の大きさを入力してください。');
    if (!(p.m >= 0)) return fail('印刷できない余白を入力してください。');
    const sx = spec(p.paperW, p), sy = spec(p.paperH, p);
    if (!sx.ok) return fail(sx.reason);
    if (!sy.ok) return fail(sy.reason);
    const cols = sx.need(p.W), rows = sy.need(p.H), sheets = cols * rows;
    if (sheets > MAX_SHEETS) return fail(`${fmt(sheets)}枚に分かれます（${MAX_SHEETS}枚まで）。大きさや枚数を確かめてください。`);
    const X = layout(sx, p.W), Y = layout(sy, p.H), lap = p.join !== 'cut';
    return { ok: true, p, X, Y, cols, rows, sheets, lap,
      N: cols, M: rows, orient: 'cols',               // デザイン画面（本体と共通）が継ぎ目を描くための名前
      seams: X.slice(1).map((s) => s.vs), tseams: Y.slice(1).map((s) => s.vs),
      outer: { x0: X[0].pa0, x1: X[cols - 1].pa1, y0: Y[0].pa0, y1: Y[rows - 1].pa1 },   // 貼り合わせた紙の外形
      streaks: lap && p.m > 0 && sheets > 1 };
  }

  /** 横 cols 枚 × 縦 rows 段で作れる、いちばん大きい絵の大きさ */
  function sizeFor(p, cols, rows) {
    const sx = spec(p.paperW, p), sy = spec(p.paperH, p);
    if (!sx.ok || !sy.ok) return null;
    return { W: Math.floor(sx.cap(cols) + 1e-6), H: Math.floor(sy.cap(rows) + 1e-6) };
  }

  /** 紙の名前。1段（または1列）なら ①②③…、格子なら「段-左からの番号」 */
  const sheetName = (pl, r, c) => (pl.rows === 1 ? num(c) : pl.cols === 1 ? num(r) : `${r + 1}-${c + 1}`);
  const badgeText = (pl, r, c) => (pl.rows === 1 ? String(c + 1) : pl.cols === 1 ? String(r + 1) : `${r + 1}-${c + 1}`);

  /** 今の設定での手順の文章。{ order: 貼る順番, steps: [[見出し, 説明], …] } */
  function guide(pl, paperLabel) {
    const p = pl.p, n = pl.sheets, cols = pl.cols, rows = pl.rows;
    const nm = (r, c) => sheetName(pl, r, c);
    const steps = [];
    steps.push(['印刷する', `用紙は ${paperLabel}、倍率100%（実際のサイズ）で印刷します。「用紙に合わせる」は使いません。` +
      (p.m === 0 ? '「フチなし」で印刷し、はみ出し量はいちばん少なくします。' : '「フチなし」も使いません。') +
      '1ページ目の組み立て図にある 100mm の線を定規で測ると、倍率を確かめられます。']);
    if (n === 1) {
      const order = '紙は1枚なので、貼り合わせはありません。';
      steps.push(['仕上げる', p.trim ? '灰色の点線（仕上がり線）で外周を切り落とします。' : order]);
      return { order, steps };
    }
    const cutSides = [cols > 1 ? '左' : '', rows > 1 ? '上' : ''].filter(Boolean).join('と');
    if (!pl.lap) steps.push(['点線で切る', `マゼンタの点線が入っている辺（紙の${cutSides}）を、点線のすぐ内側で切ります。定規とカッターを使うとまっすぐ切れます。①${rows > 1 && cols > 1 ? '（1-1）' : ''}の紙には点線がありません。`]);
    if (p.trim) steps.push(['外周を切る', '灰色の点線（仕上がり線）が入っている辺を、貼る前に点線で切り落とします。']);
    steps.push(['並べる', '組み立て図（1ページ目）のとおりに、床や机に並べます。紙の番号は、重ねると隠れる「のりしろ」（絵が淡くなった帯）の中に入っています。最後の紙には番号がありません（PDFのページ順が番号順です）。']);
    const chain = (names, word) => {
      const step = (i) => (i === 0 ? `${names[0]}を置き` : `${names[i]}を${names[i - 1]}の${word}に重ね`);
      if (names.length <= 4) return names.map((_, i) => step(i)).join('、') + 'ます';
      return `${step(0)}、${step(1)}、${step(2)}…と、最後の${names[names.length - 1]}まで順に重ねます`;
    };
    const seq = (k, f) => Array.from({ length: k }, (_, i) => f(i));
    let order;
    if (rows === 1) order = `左から右へ番号順に並べ、${chain(seq(cols, (c) => nm(0, c)), '上')}。いつも「右の紙が上」です。`;
    else if (cols === 1) order = `上から下へ番号順に並べ、${chain(seq(rows, (r) => nm(r, 0)), '上')}。いつも「下の紙が上」です。`;
    else {
      order = `まず段ごとに、左から右へ順に重ねて横一列につなぎます（1段目は ${chain(seq(cols, (c) => nm(0, c)), '上')}）。` +
        `次に、1段目の下の端に2段目を重ね${rows > 2 ? '、その下に3段目…と、上の段から順に重ね' : ''}ます。いつも「右の紙が上、下の段が上」です。`;
    }
    steps.push(['貼る順番を守って重ねる', order]);
    steps.push(['線に合わせて貼る', `下になる紙の「のりしろ」に、マゼンタの細い線があります。上に重ねる紙の${pl.lap ? 'まっすぐな端' : '切った端'}を、その線がちょうど隠れる位置に置きます。継ぎ目に沿った向きは、となりの紙と端をそろえ、絵がつながるように合わせて、のりや両面テープで貼ります。`]);
    return { order, steps };
  }

  /** 原稿を PDF に埋め込み、原稿の座標 → 仕上がり座標 の行列を返す。 */
  async function embedSource(doc, src, p) {
    if (src.kind === 'pdf') {
      const sd = await PDFLib.PDFDocument.load(src.bytes, { ignoreEncryption: true });
      const sp = sd.getPage(src.pageIndex || 0);
      const cb = sp.getCropBox();
      const obj = await doc.embedPage(sp, { left: cb.x, bottom: cb.y, right: cb.x + cb.width, top: cb.y + cb.height });
      const rot = (((sp.getRotation().angle || 0) % 360) + 360) % 360;
      const w = cb.width, h = cb.height;
      let R = [1, 0, 0, 1, 0, 0], dw = w, dh = h;
      if (rot === 90) { R = [0, -1, 1, 0, 0, w]; dw = h; dh = w; }
      else if (rot === 180) { R = [-1, 0, 0, -1, w, h]; }
      else if (rot === 270) { R = [0, 1, -1, 0, h, 0]; dw = h; dh = w; }
      return { obj, M: mul([p.W / dw, 0, 0, -p.H / dh, 0, p.H], R) };
    }
    const obj = src.mime === 'image/png' ? await doc.embedPng(src.bytes) : await doc.embedJpg(src.bytes);
    return { obj, M: [p.W, 0, 0, -p.H, 0, p.H] };
  }

  /** 長い文章を、1行 n 文字までで折り返す */
  function wrap(text, n) {
    const chars = Array.from(text), out = [];
    let i = 0;
    while (i < chars.length) {
      let j = Math.min(chars.length, i + n);
      while (j < chars.length && '。、）」』'.includes(chars[j])) j++;   // 行頭に句読点や閉じかっこを置かない
      out.push(chars.slice(i, j).join('')); i = j;
    }
    return out;
  }

  /** 印刷用PDF。1ページ目が組み立て図、2ページ目からが紙（番号順）。label(spec) → {bytes(PNG), w, h}(mm) */
  async function buildPdf(pl, src, label, info) {
    const { PDFDocument, StandardFonts, rgb, PDFName, pushGraphicsState, popGraphicsState,
      concatTransformationMatrix, rectangle, clip, endPath, drawObject } = PDFLib;
    const p = pl.p, PW = p.paperW, PH = p.paperH, m = p.m;
    const paperLabel = (info && info.paperLabel) || `${fmt(PW)}×${fmt(PH)}mm`;
    const INK = rgb(0.1, 0.1, 0.12), GRAY = rgb(0.5, 0.5, 0.52), WHITE = rgb(1, 1, 1), MAGENTA = rgb(0.89, 0, 0.5);
    const doc = await PDFDocument.create();
    doc.setTitle(`かくピタくん mini ${fmt(p.W)}×${fmt(p.H)}mm（${pl.sheets}枚）`);
    doc.setCreator('かくピタくん mini（A4などの紙を貼り合わせる分割印刷）');
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    const source = await embedSource(doc, src, p);
    const srcKey = PDFName.of('KpSrc');
    const cache = new Map();
    const getLabel = async (spec) => {
      const key = JSON.stringify(spec);
      if (!cache.has(key)) {
        const r = await label(spec);
        cache.set(key, { img: await doc.embedPng(r.bytes), w: r.w, h: r.h });
      }
      return cache.get(key);
    };

    // ---------- 1ページ目：組み立て図 ----------
    {
      const page = doc.addPage([PW * K, PH * K]);
      const inset = m + 5, usable = PW - 2 * inset;
      const U = (u, v) => [u * K, (PH - v) * K];
      const putAt = (lab, u, v) => page.drawImage(lab.img, { x: u * K, y: (PH - v - lab.h) * K, width: lab.w * K, height: lab.h * K });   // 左上を (u, v) に
      const g = guide(pl, paperLabel);
      const head = await getLabel({ kind: 'h', maxW: usable, lines: [
        { t: 'かくピタくん mini　組み立て図', s: 5, b: true },
        { t: `全${pl.sheets}枚（横${pl.cols}枚 × 縦${pl.rows}段）　用紙 ${paperLabel}　絵の大きさ ${fmt(p.W)}×${fmt(p.H)}mm`, s: 3.2 },
      ] });
      putAt(head, inset, inset);
      // 説明文は、組み立て図の場所を残せる範囲で、なるべく大きな文字にする
      const room = PH - 2 * inset - head.h - 11, art = Math.min(usable * ((p.trim ? p.H : pl.outer.y1 - pl.outer.y0) / (p.trim ? p.W : pl.outer.x1 - pl.outer.x0)), room * 0.6);
      let lines = [];
      for (let ts = 4.2; ts >= 2.6; ts -= 0.2) {
        const perLine = Math.max(10, Math.floor(usable / ts) - 1);
        lines = [];
        g.steps.forEach(([title, text], i) => {
          wrap(`${i + 1}．${title}：${text}`, perLine).forEach((t, j) => lines.push({ t: (j ? '　　' : '') + t, s: Math.round(ts * 10) / 10 }));
        });
        if (lines.length * ts * 1.25 + (lines.length - 1) * 0.35 <= room - Math.max(art, room * 0.3) - 8) break;
      }
      const body = await getLabel({ kind: 'h', maxW: usable, lines });
      const footH = 11, bodyTop = PH - inset - footH - body.h;
      putAt(body, inset, bodyTop);
      // 完成図（紙の番号つき）
      const o = p.trim ? { x0: 0, y0: 0, x1: p.W, y1: p.H } : pl.outer;
      const ow = o.x1 - o.x0, oh = o.y1 - o.y0, top = inset + head.h + 4, bh = bodyTop - 4 - top;
      if (bh >= 20) {
        const s = Math.min(usable / ow, bh / oh), bx = inset + (usable - ow * s) / 2, by = top + (bh - oh * s) / 2;
        const D = (X, Y) => U(bx + (X - o.x0) * s, by + (Y - o.y0) * s);
        const rect = (X0, Y0, X1, Y1, opt) => { const [xa, ya] = D(X0, Y1), [xb, yb] = D(X1, Y0); page.drawRectangle({ x: xa, y: ya, width: xb - xa, height: yb - ya, ...opt }); };
        rect(o.x0, o.y0, o.x1, o.y1, { color: WHITE, borderColor: GRAY, borderWidth: 0.25 * K });
        page.node.setXObject(srcKey, source.obj.ref);
        const [cx0, cy0] = D(0, p.H), [cx1, cy1] = D(p.W, 0);
        page.pushOperators(pushGraphicsState(), rectangle(cx0, cy0, cx1 - cx0, cy1 - cy0), clip(), endPath(),
          concatTransformationMatrix(...mul([s * K, 0, 0, -s * K, (bx - o.x0 * s) * K, (PH - by + o.y0 * s) * K], source.M)),
          drawObject(srcKey), popGraphicsState());
        rect(0, 0, p.W, p.H, { color: WHITE, opacity: 0.35 });
        const seam = (X0, Y0, X1, Y1) => { const [xa, ya] = D(X0, Y0), [xb, yb] = D(X1, Y1); page.drawLine({ start: { x: xa, y: ya }, end: { x: xb, y: yb }, thickness: 0.3 * K, color: INK }); };
        for (const x of pl.X.slice(1)) seam(x.vs, o.y0, x.vs, o.y1);
        for (const y of pl.Y.slice(1)) seam(o.x0, y.vs, o.x1, y.vs);
        for (const y of pl.Y) for (const x of pl.X) {
          const str = badgeText(pl, y.k, x.k), [bxp, byp] = D((x.vs + x.ve) / 2, (y.vs + y.ve) / 2);
          const r = Math.max(1.8, Math.min(6, Math.min(x.ve - x.vs, y.ve - y.vs) * s * 0.3));
          page.drawCircle({ x: bxp, y: byp, size: r * K, color: INK });
          const size = r * (str.length > 2 ? 0.8 : str.length > 1 ? 1.05 : 1.3) * K, w = font.widthOfTextAtSize(str, size);
          page.drawText(str, { x: bxp - w / 2, y: byp - size * 0.36, size, font, color: WHITE });
        }
      }
      // 100mm の確認線
      const lv = PH - inset - 4;
      const ln = (u1, v1, u2, v2) => { const [xa, ya] = U(u1, v1), [xb, yb] = U(u2, v2); page.drawLine({ start: { x: xa, y: ya }, end: { x: xb, y: yb }, thickness: 0.35 * K, color: INK }); };
      ln(inset, lv, inset + 100, lv); ln(inset, lv - 2.5, inset, lv + 2.5); ln(inset + 100, lv - 2.5, inset + 100, lv + 2.5);
      const chk = await getLabel({ kind: 'h', maxW: Math.max(20, usable - 106), lines: [{ t: 'この線が 100mm なら倍率は合っています', s: 2.8 }] });
      putAt(chk, inset + 105, lv - chk.h / 2);
    }

    // ---------- 2ページ目から：紙（上の段から、左から右へ） ----------
    for (const y of pl.Y) for (const x of pl.X) {
      const page = doc.addPage([PW * K, PH * K]);
      const F2P = [K, 0, 0, -K, -x.pa0 * K, (PH + y.pa0) * K];     // 仕上がり座標 → PDF
      const pt = (X, Y) => ap(F2P, X, Y);
      const px0 = x.pa0 + m, px1 = x.pa1 - m, py0 = y.pa0 + m, py1 = y.pa1 - m;   // 印刷できる範囲
      const nm = sheetName(pl, y.k, x.k);

      // 1) 絵（この紙が受け持つ範囲だけを切り抜いて描く）
      page.node.setXObject(srcKey, source.obj.ref);
      const [x0, y0] = pt(x.cs, y.ce), [x1, y1] = pt(x.ce, y.cs);
      page.pushOperators(pushGraphicsState(), rectangle(x0, y0, x1 - x0, y1 - y0), clip(), endPath(),
        concatTransformationMatrix(...mul(F2P, source.M)), drawObject(srcKey), popGraphicsState());

      const line = (X1, Y1, X2, Y2, o = {}) => {
        const [xa, ya] = pt(X1, Y1), [xb, yb] = pt(X2, Y2);
        page.drawLine({ start: { x: xa, y: ya }, end: { x: xb, y: yb }, thickness: (o.w || 0.25) * K,
          color: o.color || INK, dashArray: o.dash ? o.dash.map((d) => d * K) : undefined });
      };
      const box = (X1, X2, Y1, Y2, color, opacity) => {
        const [xa, ya] = pt(X1, Y2), [xb, yb] = pt(X2, Y1);
        page.drawRectangle({ x: xa, y: ya, width: xb - xa, height: yb - ya, color, opacity });
      };
      const put = (lab, X, Y) => {                      // 中心を (X, Y) に
        const [cx, cy] = pt(X, Y);
        page.drawImage(lab.img, { x: cx - (lab.w * K) / 2, y: cy - (lab.h * K) / 2, width: lab.w * K, height: lab.h * K });
      };

      // 2) のりしろ（右・下）：淡くする帯、となりの紙の端を合わせる線、紙の番号
      if (x.endType === 'glue') {
        if (x.ce - x.hid0 - SAFE >= 1) box(x.hid0 + SAFE, x.ce, y.cs, y.ce, WHITE, 0.55);
        line(x.hid0 + GUIDE_IN, y.cs, x.hid0 + GUIDE_IN, y.ce, { w: 0.35, color: MAGENTA });
        const text = `${nm}　のりしろ　${sheetName(pl, y.k, x.k + 1)}を重ねる`, zone = x.ce - x.hid0 - 1.5;
        const size = Math.min(5, (zone - 0.5) / 1.3, (y.ve - y.vs - 10) / (Array.from(text).length * 1.08 + 0.4));
        if (size >= 2.2) put(await getLabel({ kind: 'v', text, size: Math.round(size * 10) / 10 }), x.hid0 + 1.5 + zone / 2, (y.vs + y.ve) / 2);
      }
      if (y.endType === 'glue') {
        if (y.ce - y.hid0 - SAFE >= 1) box(x.cs, x.ce, y.hid0 + SAFE, y.ce, WHITE, 0.55);
        line(x.cs, y.hid0 + GUIDE_IN, x.ce, y.hid0 + GUIDE_IN, { w: 0.35, color: MAGENTA });
        const zone = y.ce - y.hid0 - 1.5, size = Math.min(5, (zone - 0.5) / 1.3);
        if (size >= 2.2) {
          const lab = await getLabel({ kind: 'h', maxW: Math.max(30, x.ve - x.vs - 20),
            lines: [{ t: `${nm}　のりしろ（${sheetName(pl, y.k + 1, x.k)}を重ねる）`, s: Math.round(size * 10) / 10, b: true }] });
          put(lab, (x.vs + x.ve) / 2, y.hid0 + 1.5 + zone / 2);
        }
      }

      // 3) 切り取り線（左・上）：切って重ねるときだけ
      const cutStyle = { w: CUT_W, color: MAGENTA, dash: [3, 2] };
      if (x.startType === 'cut') line(x.cutPos, py0, x.cutPos, py1, cutStyle);
      if (y.startType === 'cut') line(px0, y.cutPos, px1, y.cutPos, cutStyle);

      // 4) 仕上がり線（外周を切り落とすときだけ）
      if (p.trim) {
        const st = { w: 0.3, color: GRAY, dash: [2, 2] };
        const ya = Math.max(py0, y.cs - TRIM), yb = Math.min(py1, y.ce + TRIM), xa = Math.max(px0, x.cs - TRIM), xb = Math.min(px1, x.ce + TRIM);
        if (x.startType === 'edge') line(-0.5, ya, -0.5, yb, st);
        if (x.endType === 'edge') line(p.W + 0.5, ya, p.W + 0.5, yb, st);
        if (y.startType === 'edge') line(xa, -0.5, xb, -0.5, st);
        if (y.endType === 'edge') line(xa, p.H + 0.5, xb, p.H + 0.5, st);
      }
    }
    return doc.save();
  }

  /** テスト印刷：余白（印刷できない幅）と倍率を確かめる1ページ。 */
  async function buildTestPdf(p, label, info) {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const INK = rgb(0.1, 0.1, 0.12);
    const W = p.paperW, H = p.paperH;
    const doc = await PDFDocument.create();
    doc.setTitle('かくピタくん mini テスト印刷');
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([W * K, H * K]);
    const L = (u1, v1, u2, v2, w = 0.2) => page.drawLine({ start: { x: u1 * K, y: (H - v1) * K }, end: { x: u2 * K, y: (H - v2) * K }, thickness: w * K, color: INK });
    const T = (str, u, v, size) => {
      const w = font.widthOfTextAtSize(str, size * K);
      page.drawText(str, { x: u * K - w / 2, y: (H - v) * K - size * K * 0.36, size: size * K, font, color: INK });
    };
    const tick = (n) => (n % 10 === 0 ? 6 : n % 5 === 0 ? 4 : 2.5);
    {                                           // 左右の端から 0〜20mm の目盛り
      const v0 = H * 0.25;
      L(0, v0, 20, v0); L(W - 20, v0, W, v0);
      for (let n = 0; n <= 20; n++) {
        L(n, v0, n, v0 + tick(n)); L(W - n, v0, W - n, v0 + tick(n));
        if (n % 5 === 0 && n) { T(String(n), n, v0 + 9, 2.4); T(String(n), W - n, v0 + 9, 2.4); }
      }
    }
    {                                           // 上下の端から 0〜20mm の目盛り
      const u0 = W * 0.25;
      L(u0, 0, u0, 20); L(u0, H - 20, u0, H);
      for (let n = 0; n <= 20; n++) {
        L(u0, n, u0 + tick(n), n); L(u0, H - n, u0 + tick(n), H - n);
        if (n % 5 === 0 && n) { T(String(n), u0 + 10, n, 2.4); T(String(n), u0 + 10, H - n, 2.4); }
      }
    }
    const cx = W / 2, hv = H - 32;              // 横の 100mm の確認線
    L(cx - 50, hv, cx + 50, hv, 0.35); L(cx - 50, hv - 4, cx - 50, hv + 4, 0.35); L(cx + 50, hv - 4, cx + 50, hv + 4, 0.35);
    T('100 mm', cx, hv + 6, 3);
    const ux = W - 38, cy = H / 2;              // 縦の 100mm の確認線
    L(ux, cy - 50, ux, cy + 50, 0.35); L(ux - 4, cy - 50, ux + 4, cy - 50, 0.35); L(ux - 4, cy + 50, ux + 4, cy + 50, 0.35);
    T('100 mm', ux, cy + 56, 3);
    const lab = await label({ kind: 'h', maxW: W - 100, lines: [
      { t: 'テスト印刷（倍率100%・実際のサイズで印刷）', s: 4.4, b: true },
      { t: '① 2本の 100mm の線を定規で測り、長さが合っているか確かめます。', s: 3.2 },
      { t: '② 四辺の目盛りが「何mmから」印刷されているかを読みます。', s: 3.2 },
      { t: '　 いちばん大きい数字が「印刷できない余白」です。', s: 3.2 },
      { t: `※ 用紙は ${(info && info.paperLabel) || ''} で印刷してください。`, s: 2.9 },
    ] });
    const img = await doc.embedPng(lab.bytes);
    page.drawImage(img, { x: (cx - 5 - lab.w / 2) * K, y: (H - (cy - 8) - lab.h / 2) * K, width: lab.w * K, height: lab.h * K });
    return doc.save();
  }

  return { plan, sizeFor, guide, sheetName, badgeText, buildPdf, buildTestPdf, mul, ap, num, fmt, PAPERS,
    consts: { K, SAFE, CUT_W, BLEED, TRIM, GUIDE_IN, MIN_ZONE, MAX_SHEETS } };
});
