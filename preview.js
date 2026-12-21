/* かくピタくん mini preview: 画面上のプレビュー（貼り合わせたあとの見え方／印刷される紙）を canvas に描く */
(function (root) {
  'use strict';
  const Core = root.MiniCore;

  function fitCanvas(canvas, w, h) {
    const dpr = Math.min(2, root.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    canvas.style.width = Math.round(w) + 'px';
    canvas.style.height = Math.round(h) + 'px';
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }
  const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  function innerWidth(el) {
    const cs = getComputedStyle(el);
    return el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  }
  function badge(ctx, x, y, r, text) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#1b2420'; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#ffffff'; ctx.stroke();
    ctx.fillStyle = '#ffffff'; ctx.font = `700 ${Math.round(r * (text.length > 2 ? 0.8 : 1.15))}px "IBM Plex Mono", ui-monospace, monospace`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, x, y + 0.5);
  }
  const drawArt = (ctx, bmp, W, H) => {
    if (bmp) ctx.drawImage(bmp, 0, 0, W, H); else { ctx.fillStyle = '#c9d2cc'; ctx.fillRect(0, 0, W, H); }
  };

  /** 貼り合わせたあとの見え方：外周の白いフチ、継ぎ目の白いすじ、紙の番号 */
  function drawFinal(canvas, pl, bmp, maxH) {
    const p = pl.p, o = p.trim ? { x0: 0, y0: 0, x1: p.W, y1: p.H } : pl.outer;
    const ow = o.x1 - o.x0, oh = o.y1 - o.y0;
    const k = Math.min(innerWidth(canvas.parentElement) / ow, maxH / oh);
    const ctx = fitCanvas(canvas, ow * k, oh * k), px = 1 / k;
    ctx.save();
    ctx.scale(k, k); ctx.translate(-o.x0, -o.y0);          // ここから仕上がり座標（mm）
    ctx.fillStyle = '#ffffff'; ctx.fillRect(o.x0, o.y0, ow, oh);
    drawArt(ctx, bmp, p.W, p.H);
    ctx.fillStyle = '#ffffff';                              // 白いすじ（上に重ねた紙の、印刷できない余白）
    for (const x of pl.X) if (x.streak) ctx.fillRect(x.streak[0], o.y0, Math.max(x.streak[1] - x.streak[0], px), oh);
    for (const y of pl.Y) if (y.streak) ctx.fillRect(o.x0, y.streak[0], ow, Math.max(y.streak[1] - y.streak[0], px));
    ctx.strokeStyle = 'rgba(27,36,32,0.45)'; ctx.lineWidth = px;   // 紙の端（継ぎ目）
    for (const x of pl.X.slice(1)) { ctx.beginPath(); ctx.moveTo(x.vs, o.y0); ctx.lineTo(x.vs, o.y1); ctx.stroke(); }
    for (const y of pl.Y.slice(1)) { ctx.beginPath(); ctx.moveTo(o.x0, y.vs); ctx.lineTo(o.x1, y.vs); ctx.stroke(); }
    ctx.restore();
    for (const y of pl.Y) for (const x of pl.X) {
      const w = (x.ve - x.vs) * k, h = (y.ve - y.vs) * k, r = Math.max(6, Math.min(13, Math.min(w, h) / 3.2));
      badge(ctx, ((x.vs + x.ve) / 2 - o.x0) * k, (y.vs - o.y0) * k + Math.min(h / 2, r + 6), r, Core.badgeText(pl, y.k, x.k));
    }
  }

  /** 印刷される紙を、段と列のとおりに並べて描く */
  function drawSheets(canvas, pl, bmp, maxH) {
    const p = pl.p, PW = p.paperW, PH = p.paperH, m = p.m, gap = 10, pad = 2;
    const boxW = innerWidth(canvas.parentElement);
    const k = Math.min((boxW - pad * 2 - gap * (pl.cols - 1)) / (pl.cols * PW), (maxH - pad * 2 - gap * (pl.rows - 1)) / (pl.rows * PH));
    const ctx = fitCanvas(canvas, pl.cols * PW * k + gap * (pl.cols - 1) + pad * 2, pl.rows * PH * k + gap * (pl.rows - 1) + pad * 2);
    const { SAFE, CUT_W, GUIDE_IN, TRIM } = Core.consts, px = 1 / k;
    const cut = token('--cut') || '#d6007a';
    for (const y of pl.Y) for (const x of pl.X) {
      const ox = pad + x.k * (PW * k + gap), oy = pad + y.k * (PH * k + gap);
      ctx.save();
      ctx.translate(ox, oy); ctx.scale(k, k);              // 用紙座標（mm）
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, PW, PH);
      ctx.save();
      ctx.translate(-x.pa0, -y.pa0);                        // 仕上がり座標（mm）
      ctx.save();
      ctx.beginPath(); ctx.rect(x.cs, y.cs, x.ce - x.cs, y.ce - y.cs); ctx.clip();
      drawArt(ctx, bmp, p.W, p.H);
      ctx.restore();
      const seg = (X1, Y1, X2, Y2, color, w, dash) => {
        ctx.strokeStyle = color; ctx.lineWidth = Math.max(w, 1.5 * px); ctx.setLineDash(dash ? [6 * px, 4 * px] : []);
        ctx.beginPath(); ctx.moveTo(X1, Y1); ctx.lineTo(X2, Y2); ctx.stroke(); ctx.setLineDash([]);
      };
      const px0 = x.pa0 + m, px1 = x.pa1 - m, py0 = y.pa0 + m, py1 = y.pa1 - m;
      ctx.fillStyle = 'rgba(255,255,255,0.55)';             // のりしろ（淡い帯）と、紙の端を合わせる線
      if (x.endType === 'glue') {
        if (x.ce - x.hid0 - SAFE > 0) ctx.fillRect(x.hid0 + SAFE, y.cs, x.ce - x.hid0 - SAFE, y.ce - y.cs);
        seg(x.hid0 + GUIDE_IN, y.cs, x.hid0 + GUIDE_IN, y.ce, cut, 0.35);
      }
      if (y.endType === 'glue') {
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        if (y.ce - y.hid0 - SAFE > 0) ctx.fillRect(x.cs, y.hid0 + SAFE, x.ce - x.cs, y.ce - y.hid0 - SAFE);
        seg(x.cs, y.hid0 + GUIDE_IN, x.ce, y.hid0 + GUIDE_IN, cut, 0.35);
      }
      if (x.startType === 'cut') seg(x.cutPos, py0, x.cutPos, py1, cut, CUT_W, true);     // 切り取り線
      if (y.startType === 'cut') seg(px0, y.cutPos, px1, y.cutPos, cut, CUT_W, true);
      if (p.trim) {                                         // 仕上がり線
        const g = 'rgba(90,100,95,0.9)';
        const ya = Math.max(py0, y.cs - TRIM), yb = Math.min(py1, y.ce + TRIM), xa = Math.max(px0, x.cs - TRIM), xb = Math.min(px1, x.ce + TRIM);
        if (x.startType === 'edge') seg(-0.5, ya, -0.5, yb, g, 0.3, true);
        if (x.endType === 'edge') seg(p.W + 0.5, ya, p.W + 0.5, yb, g, 0.3, true);
        if (y.startType === 'edge') seg(xa, -0.5, xb, -0.5, g, 0.3, true);
        if (y.endType === 'edge') seg(xa, p.H + 0.5, xb, p.H + 0.5, g, 0.3, true);
      }
      ctx.restore();
      if (m > 0) {                                          // 印刷できない余白
        ctx.fillStyle = 'rgba(120,130,125,0.22)';
        ctx.fillRect(0, 0, PW, m); ctx.fillRect(0, PH - m, PW, m);
        ctx.fillRect(0, m, m, PH - 2 * m); ctx.fillRect(PW - m, m, m, PH - 2 * m);
      }
      ctx.strokeStyle = 'rgba(27,36,32,0.35)'; ctx.lineWidth = px; ctx.strokeRect(0, 0, PW, PH);
      ctx.restore();
      badge(ctx, ox + (PW * k) / 2, oy + (PH * k) / 2, Math.max(7, Math.min(13, Math.min(PW, PH) * k / 6)), Core.badgeText(pl, y.k, x.k));
    }
  }

  root.MiniPreview = { drawFinal, drawSheets };
})(typeof self !== 'undefined' ? self : this);
