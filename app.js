/* かくピタくん mini app: 画面の操作、原稿の読み込み、PDFの作成と保存 */
(function () {
  'use strict';
  const Core = window.MiniCore, Labels = window.KakudaiLabels, Preview = window.MiniPreview, Editor = window.KakudaiEditor;
  const $ = (id) => document.getElementById(id);
  const fmt = Core.fmt;
  const K = Core.consts.K;
  const PDFJS = 'vendor/';                       // pdf.js（PDF原稿のプレビュー用）も同梱のものを使う
  const STORE = 'kakupita-mini:v1';
  const MODE = 'kakupita-mini:mode';
  const S = { src: null, bmp: null, plan: null, busy: false, mode: 'design', sizes: { design: null, file: null } };

  // ---------- 保存（claude.ai では downloads 機能、手元のファイルでは通常のダウンロード） ----------
  const downloadsReady = window.claude && typeof window.claude.use === 'function'
    ? window.claude.use('downloads').catch(() => null) : Promise.resolve(null);
  async function offerFile(filename, bytes, mime) {
    const blob = new Blob([bytes], { type: mime || 'application/pdf' });
    const d = await downloadsReady;
    if (d) {
      try { await d.save({ filename, data: blob }); return 'saved'; }
      catch (e) {
        if (e && e.code === 'declined') return 'declined';
        if (e && e.code === 'rate_limited') return 'busy';
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return window.claude ? 'maybe' : 'saved';
  }
  function status(msg, kind) { const el = $('status'); el.textContent = msg; el.dataset.kind = kind || ''; }

  // ---------- 設定 ----------
  const num = (id) => parseFloat($(id).value);
  const radio = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
  const setRadio = (name, v) => { const r = document.querySelector(`input[name="${name}"][value="${v}"]`); if (r) r.checked = true; };
  const FIELDS = ['paper', 'margin', 'join', 'glue', 'outer', 'cols', 'rows'];
  const CHECKS = ['borderless'];
  const RADIOS = ['porient', 'sizeMode'];
  function paperInfo() {
    const key = $('paper').value, [a, b] = Core.PAPERS[key] || Core.PAPERS.A4, land = radio('porient') === 'land';
    const w = land ? b : a, h = land ? a : b;
    return { key, paperW: w, paperH: h, land, label: `${key} ${land ? '横置き' : '縦置き'}（${w}×${h}mm）`, short: `${key}${land ? '横' : '縦'}` };
  }
  /** 割り付けの条件（絵の大きさを除く） */
  function base() {
    const pi = paperInfo();
    return { paperW: pi.paperW, paperH: pi.paperH, m: $('borderless').checked ? 0 : num('margin'),
      join: $('join').value, glue: num('glue'), trim: $('outer').value === 'trim' };
  }
  function saveSettings() {
    try {
      const v = {};
      for (const k of FIELDS) v[k] = $(k).value;
      for (const k of CHECKS) v[k] = $(k).checked;
      for (const k of RADIOS) v[k] = radio(k);
      localStorage.setItem(STORE, JSON.stringify(v));
    } catch (e) { /* 保存できない環境でも動く */ }
  }
  function loadSettings() {
    try {
      const v = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (!v) return;
      for (const k of FIELDS) if (v[k] != null && $(k)) $(k).value = v[k];
      for (const k of CHECKS) if (v[k] != null) $(k).checked = !!v[k];
      for (const k of RADIOS) if (v[k]) setRadio(k, v[k]);
    } catch (e) { /* 既定値のまま */ }
  }

  // ---------- 原稿の読み込み ----------
  function loadImg(url) {
    return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('画像を読み込めませんでした')); im.src = url; });
  }
  function canvasBytes(canvas, type, q) {
    return new Promise((res, rej) => canvas.toBlob(async (b) => (b ? res(new Uint8Array(await b.arrayBuffer())) : rej(new Error('画像の変換に失敗しました'))), type, q));
  }
  function jpegOrientation(b) {
    if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
    let i = 2;
    while (i + 10 < b.length && b[i] === 0xff) {
      const marker = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
      if (marker === 0xda) break;
      if (marker === 0xe1 && String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]) === 'Exif') {
        const t = i + 10, le = b[t] === 0x49;
        const u16 = (o) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
        const u32 = (o) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3])) >>> 0;
        const ifd = t + u32(t + 4), n = u16(ifd);
        for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (u16(e) === 0x0112) return u16(e + 8); }
        break;
      }
      i += 2 + len;
    }
    return 1;
  }
  function previewBitmap(source, w, h) {          // 画面用に縮小した絵（大きな画像でも軽く描ける）
    const s = Math.min(1, 2400 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(source, 0, 0, c.width, c.height);
    return c;
  }
  async function loadImageSource(bytes, mime, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    try {
      const im = await loadImg(url);
      const w = im.naturalWidth, h = im.naturalHeight;
      let outBytes = bytes, outMime = mime;
      const needsConvert = !(mime === 'image/png' || mime === 'image/jpeg') || (mime === 'image/jpeg' && jpegOrientation(bytes) !== 1);
      if (needsConvert) {                          // PNG/JPEG 以外、または回転情報つきの写真は描き直す
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d').drawImage(im, 0, 0);
        outMime = mime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
        outBytes = await canvasBytes(c, outMime, 0.92);
      }
      return { kind: 'image', bytes: outBytes, mime: outMime, name, pxW: w, pxH: h, aspect: w / h, bmp: previewBitmap(im, w, h) };
    } finally { URL.revokeObjectURL(url); }
  }
  function pdfPageInfo(src) {
    const pg = src.pdfDoc.getPage(src.pageIndex), cb = pg.getCropBox();
    const rot = (((pg.getRotation().angle || 0) % 360) + 360) % 360;
    let w = cb.width, h = cb.height;
    if (rot % 180) [w, h] = [h, w];
    src.mmW = w / K; src.mmH = h / K; src.aspect = w / h;
  }
  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(src)); document.head.appendChild(s); });
  }
  let pdfjsReady = null;
  function getPdfjs() {
    if (!pdfjsReady) {
      pdfjsReady = (async () => {
        await loadScript(PDFJS + 'pdf.min.js');
        await loadScript(PDFJS + 'pdf.worker.min.js');   // 別スレッドを使わず画面側で描く
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';
        return window.pdfjsLib;
      })().catch((e) => { pdfjsReady = null; throw e; });
    }
    return pdfjsReady;
  }
  async function renderPdfPreview(src) {
    const pdfjs = await getPdfjs();
    const doc = await pdfjs.getDocument({ data: src.bytes.slice(), isEvalSupported: false }).promise;
    try {
      const page = await doc.getPage(src.pageIndex + 1);
      const v1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(6, 1800 / Math.max(v1.width, v1.height)) });
      const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: x, viewport: vp }).promise;
      return c;
    } finally { doc.destroy(); }
  }
  async function refreshPdfPreview() {
    const src = S.src;
    S.bmp = null; schedule();
    $('srcNote').textContent = 'プレビューを準備しています…';
    try {
      const bmp = await renderPdfPreview(src);
      if (S.src === src) { S.bmp = bmp; $('srcNote').textContent = ''; schedule(); }
    } catch (e) {
      if (S.src === src) $('srcNote').textContent = 'プレビューは表示できませんでしたが、PDFは作れます。';
    }
  }
  function sniff(b) {
    if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
    return 'image/other';
  }
  async function useFile(file) {
    status('');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const mime = sniff(bytes);
      if (mime === 'application/pdf') {
        const pdfDoc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
        const src = { kind: 'pdf', bytes, name: file.name, pdfDoc, pageIndex: 0, pageCount: pdfDoc.getPageCount(), encrypted: pdfDoc.isEncrypted };
        pdfPageInfo(src);
        setSource(src);
        refreshPdfPreview();
      } else {
        setSource(await loadImageSource(bytes, mime === 'image/other' ? (file.type || 'image/png') : mime, file.name));
      }
    } catch (e) {
      status('このファイルは読み込めませんでした。PDF・PNG・JPEG の原稿を選んでください。', 'error');
    }
  }
  function setSource(src) {
    S.src = src; S.bmp = src.bmp || null;
    $('lock').checked = true;
    renderSourceInfo();
    update();
  }
  function renderSourceInfo() {
    const src = S.src, info = $('srcInfo');
    $('pageRow').hidden = !(src && src.kind === 'pdf' && src.pageCount > 1);
    if (!src) { info.textContent = 'まだ選ばれていません'; return; }
    if (src.kind === 'pdf') {
      info.textContent = `${src.name}（PDF・${src.pageCount}ページ・${fmt(src.mmW)}×${fmt(src.mmH)}mm）`;
      const sel = $('page');
      if (sel.options.length !== src.pageCount) {
        sel.innerHTML = '';
        for (let i = 0; i < src.pageCount; i++) sel.add(new Option(`${i + 1}ページ目`, String(i)));
      }
      sel.value = String(src.pageIndex);
    } else {
      info.textContent = `${src.name}（画像・${fmt(src.pxW)}×${fmt(src.pxH)}ピクセル）`;
    }
  }

  // ---------- サンプル原稿（色地の横断幕。白いすじの出方を確かめられる） ----------
  async function makeSample() {
    const W = 7000, H = 1000, c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, '#0d4f63'); g.addColorStop(1, '#16807a');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.fillStyle = 'rgba(255,255,255,0.07)';
    for (let i = 0; i < 30; i++) { x.beginPath(); x.arc((i * 997) % W, (i * 613) % H, 60 + (i * 37) % 160, 0, Math.PI * 2); x.fill(); }
    x.strokeStyle = '#f2c94c'; x.lineWidth = 24; x.strokeRect(60, 60, W - 120, H - 120);
    const font = (px) => `700 ${px}px ${Labels.FONT}`;
    const fit = (text, px, maxW) => { x.font = font(px); const w = x.measureText(text).width; return w > maxW ? px * maxW / w : px; };
    const t = 'ようこそ　○○小学校の文化祭へ';
    try { await document.fonts.load(font(100), t); } catch (e) { /* 代わりのフォント */ }
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillStyle = '#ffffff'; x.font = font(fit(t, 560, W - 600)); x.fillText(t, W / 2, H * 0.52);
    const bytes = await canvasBytes(c, 'image/jpeg', 0.9);
    return { kind: 'image', bytes, mime: 'image/jpeg', name: 'サンプル原稿（文化祭の横断幕）', pxW: W, pxH: H, aspect: W / H, bmp: previewBitmap(c, W, H), sample: true };
  }

  // ---------- 大きさの決め方 ----------
  const art = () => (S.mode === 'file' ? S.src : null);
  /** 「枚数で決める」とき、横○枚 × 縦○段で作れる大きさ。原稿の比率を保つときは、その中に収まる大きさ */
  function sizeFromCount() {
    const b = base(), cols = Math.max(1, Math.floor(num('cols')) || 1), rows = Math.max(1, Math.floor(num('rows')) || 1);
    const cap = Core.sizeFor(b, cols, rows);
    if (!cap) return null;
    const src = art();
    if (src && $('lock').checked) {
      const W = Math.min(cap.W, cap.H * src.aspect);
      return { W: Math.floor(W), H: Math.floor(W / src.aspect), cap, fitted: true };
    }
    return { W: cap.W, H: cap.H, cap };
  }
  function setSizeMode(mode) { setRadio('sizeMode', mode); }

  // ---------- 計算と表示 ----------
  let raf = 0;
  function schedule() { cancelAnimationFrame(raf); raf = requestAnimationFrame(drawAll); }
  function drawAll() {
    const pl = S.plan;
    $('previews').hidden = !(pl && pl.ok);
    if (!pl || !pl.ok) return;
    const bmp = S.mode === 'design' ? Editor.bitmap(2400) : S.bmp;
    Preview.drawFinal($('cvFinal'), pl, bmp, 320);
    Preview.drawSheets($('cvSheets'), pl, bmp, 460);
    const p = pl.p;
    $('finalCap').textContent = (pl.streaks ? `白い線は、上に重ねた紙の印刷できない余白（約${fmt(p.m)}mm）が見える所です。` : '') +
      (p.trim ? '外周は仕上がり線で切り落としたときの形です。' : p.m > 0 ? '外周の白いフチは、紙の印刷できない余白です。' : '');
    $('sheetsCap').textContent = '灰色の帯は印刷できない余白、淡い帯はのりしろ、マゼンタの細い実線はとなりの紙の端を合わせる線' +
      (pl.lap ? '' : '、マゼンタの点線は切り取り線') + (p.trim ? '、灰色の点線は仕上がり線' : '') + 'です。';
  }
  let sized = null;   // 最後に決まった絵の大きさ（デザイン画面に渡す）
  function update() {
    const b = base();
    let W = num('W'), H = num('H'), fitted = false;
    if (radio('sizeMode') === 'count') {
      const s = sizeFromCount();
      if (s) { W = s.W; H = s.H; fitted = !!s.fitted; $('W').value = W; $('H').value = H; }
    }
    const pl = Core.plan({ ...b, W, H });
    if (pl.ok && radio('sizeMode') === 'mm') { $('cols').value = pl.cols; $('rows').value = pl.rows; }
    S.plan = pl; S.fitted = fitted;
    const changedSize = !sized || sized.W !== W || sized.H !== H;
    sized = { W, H };
    $('countRow').classList.toggle('is-derived', radio('sizeMode') === 'mm');
    renderSummary(pl);
    saveSettings();
    schedule();
    if (S.mode === 'design') { if (changedSize) Editor.sizeChanged(); else Editor.draw(); }
  }
  function setMode(mode) {
    if (S.mode !== mode) {
      S.sizes[S.mode] = { sizeMode: radio('sizeMode'), W: num('W'), H: num('H') };
      S.mode = mode;
      const sz = S.sizes[mode];
      if (sz && sz.sizeMode === 'mm' && sz.W > 0 && sz.H > 0) { setSizeMode('mm'); $('W').value = Math.round(sz.W); $('H').value = Math.round(sz.H); }
    }
    const design = mode === 'design';
    $('modeDesign').setAttribute('aria-pressed', String(design));
    $('modeFile').setAttribute('aria-pressed', String(!design));
    $('editor').hidden = !design; $('srcSection').hidden = design;
    $('lockRow').hidden = design; $('sizeHint').hidden = !design;
    $('designPdfBtn').hidden = !design;
    try { localStorage.setItem(MODE, mode); } catch (e) { /* 覚えられなくても動く */ }
    Editor.setActive(design);
    status('');
    update();
  }
  function setCollapsed(on) {                      // デザイン欄をたたむ／開く
    $('editor').classList.toggle('is-collapsed', on);
    $('edToggle').textContent = on ? '開いて編集する ▼' : 'たたむ ▲';
    $('edToggle').setAttribute('aria-expanded', String(!on));
    try { localStorage.setItem('kakupita-mini:collapsed', on ? '1' : ''); } catch (e) { /* 覚えられなくても動く */ }
    if (!on) Editor.draw();
  }

  function renderSteps(pl) {
    const pi = paperInfo(), steps = [];
    if (!$('borderless').checked) steps.push(['余白を測る（最初の1回）', '「テスト印刷用PDF」を倍率100%で印刷し、四辺の目盛りが何mmから印刷されているかを読んで「印刷できない余白」に入れます。初期値（5mm）のままでも印刷はできます。']);
    const g = pl && pl.ok ? Core.guide(pl, pi.label) : null;
    if (g) steps.push(...g.steps);
    $('steps').innerHTML = steps.map(([t, d]) => `<li><b>${t}</b>　${d}</li>`).join('');
  }
  function renderSummary(pl) {
    const box = $('summary'), warns = [], pi = paperInfo();
    $('makeBtn').disabled = !(pl.ok && (S.mode === 'design' || S.src)) || S.busy;
    $('designPdfBtn').disabled = S.busy;
    renderSteps(pl);
    if (!pl.ok) { box.innerHTML = `<p class="sum-error">${pl.reason}</p>`; $('warns').innerHTML = ''; return; }
    const p = pl.p;
    const o = p.trim ? { x0: 0, y0: 0, x1: p.W, y1: p.H } : pl.outer;
    const seamText = [pl.cols > 1 ? `縦 ${pl.cols - 1}本` : '', pl.rows > 1 ? `横 ${pl.rows - 1}本` : ''].filter(Boolean).join('・') || 'なし';
    box.innerHTML = `
      <p class="sum-main"><span class="sum-n">${pl.sheets}</span>枚に分けて印刷します</p>
      <p class="sum-paper">プリンタに設定する用紙<b>${pi.label}</b><span>倍率100%（実際のサイズ）で印刷します。どのページも同じ用紙です。1ページ目は組み立て図なので、PDFは${pl.sheets + 1}ページになります。</span></p>
      <dl class="sum-grid">
        <div><dt>並べ方</dt><dd>横 ${pl.cols}枚 × 縦 ${pl.rows}段</dd></div>
        <div><dt>絵の大きさ</dt><dd class="num">${fmt(p.W)} × ${fmt(p.H)} mm</dd></div>
        <div><dt>${p.trim ? '仕上がり（外周を切る）' : '貼り合わせた外形'}</dt><dd class="num">${fmt(o.x1 - o.x0)} × ${fmt(o.y1 - o.y0)} mm</dd></div>
        <div><dt>継ぎ目</dt><dd>${seamText}</dd></div>
      </dl>`;
    // 白いすじ：いちばん気になる所なので、出るか出ないかを必ず書く
    if (pl.sheets > 1) {
      if (pl.streaks) {
        const where = pl.cols > 1 && pl.rows > 1 ? '格子状に' : pl.cols > 1 ? '縦に' : '横に';
        warns.push(['warn', `継ぎ目に、幅 約${fmt(p.m)}mm の白いすじが${where}出ます（上に重ねる紙の、印刷できない余白）。白地なら目立ちません。色地や写真で気になるときは、つなぎ方を「点線で切って重ねる」にしてください（A4などの辺は短いので、定規とカッターでまっすぐ切れます）。フチなし印刷ができるプリンタなら、それでも消せます。`]);
      } else if (!pl.lap) {
        warns.push(['ok', '点線で切って重ねるので、継ぎ目に白いすじは出ません。切る側には 3mm の塗り足しと、下の紙ののりしろに同じ絵があるので、数mmずれても白い筋が出ません。']);
      } else {
        warns.push(['ok', 'フチなし印刷なので、継ぎ目に白いすじは出ません。']);
      }
    }
    if (p.m === 0) warns.push(['warn', 'フチなし印刷では、多くのプリンタが絵を少し拡大して紙の外へはみ出させるため、継ぎ目で絵がわずかにずれます。プリンタの設定で「はみ出し量」をいちばん少なくし、組み立て図の 100mm の線を測って確かめてください。ずれが気になるときは、フチなしを使わず「点線で切って重ねる」がおすすめです。']);
    if (!p.trim) {                                  // 外周の白いフチ（実際の幅を左右・上下で）
      const lr = [-pl.outer.x0, pl.outer.x1 - p.W], tb = [-pl.outer.y0, pl.outer.y1 - p.H];
      const w = (a) => (Math.abs(a[0] - a[1]) < 0.5 ? `約${fmt(a[0])}mm` : `約${fmt(Math.min(...a))}〜${fmt(Math.max(...a))}mm`);
      if (Math.max(...lr, ...tb) >= 0.5) warns.push(['info', `外周に白いフチが残ります（左右 ${w(lr)}、上下 ${w(tb)}）。気になるときは「外周の白いフチ」を「切り落とす」にしてください。`]);
    }
    {                                               // 紙の向きを変えると枚数が減るなら知らせる
      const other = Core.plan({ ...p, paperW: p.paperH, paperH: p.paperW });
      if (other.ok && other.sheets < pl.sheets) warns.push(['warn', `同じ大きさの絵が、紙を${pi.land ? '縦置き' : '横置き'}にすると ${other.sheets}枚（横 ${other.cols}枚 × 縦 ${other.rows}段）で作れます。`]);
    }
    if (p.trim && pl.sheets > 1) warns.push(['info', `外周を切り落とすので、貼る前に、紙の外側の辺を灰色の点線で切ります（切る辺は合わせて ${2 * (pl.cols + pl.rows)}本）。`]);
    if (S.fitted) warns.push(['info', `原稿の縦横の比率を保つため、横 ${num('cols')}枚 × 縦 ${num('rows')}段の範囲に収まる大きさにしています。紙いっぱいに広げたいときは「原稿の縦横の比率を保つ」を外してください（絵が伸び縮みします）。`]);
    if (S.mode === 'design') {
      warns.push(['info', '文字は輪郭の線（ベクター）で印刷するので、拡大してもくっきり印刷されます。']);
      warns.push(...Editor.warnings());
    } else if (!S.src) warns.push(['info', '原稿を選ぶと、印刷用のPDFを作れます。']);
    const src = art();
    if (src && src.kind === 'image') {
      const dpi = Math.min(src.pxW / (p.W / 25.4), src.pxH / (p.H / 25.4));
      if (dpi < 50) warns.push(['warn', `原稿の解像度が低めです（約${Math.round(dpi)}dpi）。近くで見ると粗く見えます。大きめの画像かPDFの原稿がおすすめです。`]);
      else warns.push(['info', `画像の解像度は約${Math.round(dpi)}dpiです（教室の掲示なら 100dpi 前後あれば十分です）。`]);
    }
    if (src && src.kind === 'pdf') {
      warns.push(['info', `PDFの原稿は拡大率 ${Math.round((p.W / src.mmW) * 100)}% です。文字や図形は拡大してもくっきり印刷されます。`]);
      if (src.encrypted) warns.push(['warn', 'このPDFには保護がかかっているため、正しく印刷できないことがあります。']);
    }
    $('warns').innerHTML = warns.map(([k, t]) => `<li data-kind="${k}">${t}</li>`).join('');
  }

  // ---------- PDF を作る ----------
  async function makePdf() {
    const pl = S.plan, design = S.mode === 'design';
    if (!pl || !pl.ok || (!design && !S.src) || S.busy) return;
    const pi = paperInfo();
    S.busy = true; $('makeBtn').disabled = true; $('makeBtn').textContent = 'PDFを作っています…'; status('');
    try {
      const src = design ? { kind: 'pdf', bytes: await Editor.toPdf(), pageIndex: 0 } : S.src;
      const bytes = await Core.buildPdf(pl, src, Labels.renderLabel, { paperLabel: pi.label });
      const name = `かくピタくんmini_${pi.short}_${pl.cols}x${pl.rows}枚.pdf`;
      const size = (bytes.length / 1048576).toFixed(1);
      const res = await offerFile(name, bytes);
      if (res === 'declined') status('保存を取り消しました。');
      else if (res === 'busy') status('保存の確認がまだ開いています。閉じてからもう一度押してください。', 'warn');
      else status(`「${name}」（${size}MB・${pl.sheets + 1}ページ）を保存しました。用紙を ${pi.label} にして、倍率100%（実際のサイズ）で印刷してください。1ページ目は組み立て図です。`, 'ok');
    } catch (e) {
      console.error(e);
      status('PDFを作れませんでした。原稿のファイルを確かめて、もう一度お試しください。', 'error');
    } finally {
      S.busy = false; $('makeBtn').textContent = '印刷用PDFを作る';
      $('makeBtn').disabled = !(S.plan && S.plan.ok && (S.mode === 'design' || S.src));
    }
  }
  async function makeDesignPdf() {
    if (S.busy) return;
    const W = num('W'), H = num('H');
    S.busy = true; $('designPdfBtn').disabled = true; status('');
    try {
      const bytes = await Editor.toPdf();
      const name = `かくピタくんmini_仕上がり_${Math.round(W)}x${Math.round(H)}mm.pdf`;
      const res = await offerFile(name, bytes);
      if (res === 'declined') status('保存を取り消しました。');
      else if (res !== 'busy') status(`「${name}」を保存しました。仕上がりの大きさ1枚のPDFです（印刷業者に頼むときや、縮小して確かめるときに使えます）。`, 'ok');
    } catch (e) {
      console.error(e);
      status('PDFを作れませんでした。もう一度お試しください。', 'error');
    } finally { S.busy = false; $('designPdfBtn').disabled = false; }
  }
  async function makeTestPdf() {
    const pi = paperInfo();
    try {
      const bytes = await Core.buildTestPdf(pi, Labels.renderLabel, { paperLabel: pi.label });
      const name = `かくピタくんmini_テスト印刷_${pi.short}.pdf`;
      const res = await offerFile(name, bytes);
      if (res !== 'declined' && res !== 'busy') status(`「${name}」を保存しました。用紙を ${pi.label} にして倍率100%で印刷し、四辺の目盛りで余白を読んでください。`, 'ok');
    } catch (e) {
      console.error(e);
      status('テスト印刷用のPDFを作れませんでした。', 'error');
    }
  }

  // ---------- イベント ----------
  function bind() {
    $('file').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) useFile(f); e.target.value = ''; });
    const drop = $('drop');
    ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
    ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('is-over'); }));
    drop.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) useFile(f); });
    $('sampleBtn').addEventListener('click', async () => setSource(await makeSample()));
    $('page').addEventListener('change', () => {
      S.src.pageIndex = parseInt($('page').value, 10); pdfPageInfo(S.src);
      if ($('lock').checked && radio('sizeMode') === 'mm') $('H').value = Math.round(num('W') / S.src.aspect);
      renderSourceInfo(); update(); refreshPdfPreview();
    });
    // 大きさ：mm を入れたら「mm で指定」、枚数を入れたら「枚数で決める」に切りかわる
    const fileLock = () => S.mode === 'file' && $('lock').checked && S.src;
    $('W').addEventListener('input', () => { setSizeMode('mm'); if (fileLock() && num('W') > 0) $('H').value = Math.round(num('W') / S.src.aspect); update(); });
    $('H').addEventListener('input', () => { setSizeMode('mm'); if (fileLock() && num('H') > 0) $('W').value = Math.round(num('H') * S.src.aspect); update(); });
    for (const id of ['cols', 'rows']) $(id).addEventListener('input', () => { setSizeMode('count'); update(); });
    document.querySelectorAll('input[name="sizeMode"], input[name="porient"]').forEach((r) => r.addEventListener('change', update));
    $('lock').addEventListener('change', () => { if ($('lock').checked && S.src && radio('sizeMode') === 'mm') $('H').value = Math.round(num('W') / S.src.aspect); update(); });
    $('borderless').addEventListener('change', () => { $('margin').disabled = $('borderless').checked; update(); });
    for (const id of ['paper', 'margin', 'join', 'glue', 'outer']) $(id).addEventListener('input', update);
    $('modeDesign').addEventListener('click', () => setMode('design'));
    $('modeFile').addEventListener('click', () => setMode('file'));
    $('designPdfBtn').addEventListener('click', makeDesignPdf);
    $('edToggle').addEventListener('click', () => setCollapsed(!$('editor').classList.contains('is-collapsed')));
    $('makeBtn').addEventListener('click', makePdf);
    $('testBtn').addEventListener('click', makeTestPdf);
    let rt = 0;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { schedule(); Editor.draw(); }, 120); });
  }

  loadSettings();
  $('margin').disabled = $('borderless').checked;
  bind();
  let mode0 = 'design';
  try { if (localStorage.getItem(MODE) === 'file') mode0 = 'file'; } catch (e) { /* 既定はこの画面で作る */ }
  makeSample().then((src) => {
    if (S.src) return;
    if (S.mode === 'file') setSource(src);
    else { S.src = src; S.bmp = src.bmp; renderSourceInfo(); }
  }).catch(() => {});
  Editor.init({
    getSize: () => ({ W: num('W'), H: num('H') }),
    // 元に戻す・デザインを開いたときなど、大きさを mm で指定されたとき
    setSize: (W, H) => {
      const s = radio('sizeMode') === 'count' ? sizeFromCount() : null;
      if (!(s && Math.abs(s.W - W) < 1 && Math.abs(s.H - H) < 1)) setSizeMode('mm');
      $('W').value = Math.round(W); $('H').value = Math.round(H); update();
    },
    // ひな形：用紙・向き・枚数もいっしょに切りかえる
    useTemplate: (t) => {
      if (t.layout) {
        $('paper').value = t.layout.paper; setRadio('porient', t.layout.orient);
        $('cols').value = t.layout.cols; $('rows').value = t.layout.rows; setSizeMode('count');
      }
      update();
    },
    getPlan: () => S.plan,
    onChange: () => { if (S.mode === 'design' && S.plan) { renderSummary(S.plan); schedule(); } },
    loadImage: (bytes, mime, name) => loadImageSource(bytes, mime, name),
    status, offerFile,
  }).then((restored) => {
    try { if (localStorage.getItem('kakupita-mini:collapsed')) setCollapsed(true); } catch (e) { /* 開いたまま */ }
    setMode(mode0);
    if (restored && mode0 === 'design') status('前回のデザインの続きから表示しています。');
  });
  window.MiniApp = { state: S, useFile, update, setMode };
})();
