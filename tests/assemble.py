"""仮想の貼り合わせ試験（後半）。
tests/make-pdfs.js が作った PDF の各ページを画像にし、手順どおりに紙を切って、番号順に重ねて貼り、
できあがりを原稿と比べる。白いすじになるはずの所は、白くなっているかを確かめる。

使い方: python3 tests/assemble.py <出力フォルダ> <原稿PNG>   （pypdfium2 と pillow が必要）
"""
import json, sys, glob, os
import pypdfium2 as pdfium
from PIL import Image, ImageChops, ImageFilter, ImageStat

S = 4  # 1mm あたりのピクセル数
out_dir, src_png = sys.argv[1], sys.argv[2]
src = Image.open(src_png).convert('RGB')
bad = 0

def px(v):
    return int(round(v * S))

for jf in sorted(glob.glob(os.path.join(out_dir, '*.json'))):
    name = os.path.basename(jf)[:-5]
    d = json.load(open(jf))
    p, X, Y, c = d['p'], d['X'], d['Y'], d['consts']
    W, H, m = p['W'], p['H'], p['m']
    pdf = pdfium.PdfDocument(os.path.join(out_dir, name + '.pdf'))
    assert len(pdf) == len(X) * len(Y) + 1, f'{name}: ページ数が違う'
    ox, oy = X[0]['pa0'], Y[0]['pa0']                       # 台紙の原点（紙の外形の左上）
    board = Image.new('RGB', (px(X[-1]['pa1'] - ox), px(Y[-1]['pa1'] - oy)), (255, 0, 255))   # 紙のない所はピンク
    i = 1                                                    # 0ページ目は組み立て図
    for y in Y:
        for x in X:
            page = pdf[i]; i += 1
            pw, ph = page.get_size()
            assert abs(pw / 72 * 25.4 - p['paperW']) < 0.01 and abs(ph / 72 * 25.4 - p['paperH']) < 0.01, f'{name}: 用紙の大きさが違う'
            img = page.render(scale=S * 25.4 / 72).to_pil().convert('RGB')
            if img.size != (px(p['paperW']), px(p['paperH'])):   # 画像化で端数が切り上がるぶんを戻す
                img = img.resize((px(p['paperW']), px(p['paperH'])), Image.BILINEAR)
            if m > 0:                                        # プリンタは余白に印刷できない
                w, h = img.size; blank = Image.new('RGB', img.size, (255, 255, 255))
                blank.paste(img.crop((px(m), px(m), w - px(m), h - px(m))), (px(m), px(m))); img = blank
            # 紙を切る：切り取り線の内側、仕上がり線
            x0, y0, x1, y1 = x['pa0'], y['pa0'], x['pa1'], y['pa1']
            if x['startType'] == 'cut': x0 = x['vs'] - c['BLEED'] + 0.25   # 点線の「すぐ内側」を切る
            if y['startType'] == 'cut': y0 = y['vs'] - c['BLEED'] + 0.25
            if p['trim']:
                if x['startType'] == 'edge': x0 = 0
                if x['endType'] == 'edge': x1 = W
                if y['startType'] == 'edge': y0 = 0
                if y['endType'] == 'edge': y1 = H
            piece = img.crop((px(x0 - x['pa0']), px(y0 - y['pa0']), px(x1 - x['pa0']), px(y1 - y['pa0'])))
            board.paste(piece, (px(x0 - ox), px(y0 - oy)))  # あとの紙が上
    got = board.crop((px(-ox), px(-oy), px(-ox) + px(W), px(-oy) + px(H)))
    want = src.resize(got.size, Image.BOX)
    mask = Image.new('L', got.size, 255)                    # 比べる所（白いすじを除く）
    streak = Image.new('L', got.size, 0)
    for arr, vert in ((X, True), (Y, False)):
        for s in arr:
            if s['streak']:
                a, b = px(s['streak'][0]) - 1, px(s['streak'][1]) + 1
                box = (a, 0, b, got.size[1]) if vert else (0, a, got.size[0], b)
                mask.paste(0, box)
                inner = (a + 2, 0, b - 2, got.size[1]) if vert else (0, a + 2, got.size[0], b - 2)
                streak.paste(255, inner)
    # 1ピクセル以内の位置の端数は差に数えない：原稿のまわり 5×5 の最小〜最大の幅から外れたぶんだけを差とする
    hi, lo = want.filter(ImageFilter.MaxFilter(5)), want.filter(ImageFilter.MinFilter(5))
    diff = ImageChops.lighter(ImageChops.subtract(got, hi), ImageChops.subtract(lo, got))
    diff = ImageChops.lighter(ImageChops.lighter(diff.getchannel(0), diff.getchannel(1)), diff.getchannel(2))
    mean = ImageStat.Stat(diff, mask).mean[0]
    worst = sorted(Image.composite(diff, Image.new('L', got.size, 0), mask).tobytes())[-max(1, got.size[0] * got.size[1] // 2000)]
    white = ImageStat.Stat(ImageChops.difference(got, Image.new('RGB', got.size, (255, 255, 255))).convert('L'), streak).mean[0] if any(s['streak'] for s in X + Y) else 0
    ok = mean < 0.5 and worst < 24 and white < 1
    bad += 0 if ok else 1
    board.save(os.path.join(out_dir, name + '-board.png'))
    print(f"{'OK ' if ok else 'NG '} {name}: 平均の差 {mean:.2f}/255, 上位0.05%の差 {worst}, 白いすじの白さのずれ {white:.2f}")
sys.exit(1 if bad else 0)
