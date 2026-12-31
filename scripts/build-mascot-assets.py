#!/usr/bin/env python3
"""从单张 256px 鲁宝宝位图派生「眼睛 + 表情」交互图层（只读 public/avatars/bot-256.webp）。

全部产物 512 网格（原图 2× 采样），角色长相一处不改，可重复构建：

  眼睛（全画布 512×512，原点对齐）
    bot-base.webp        底图：眼白 + 去掉眉毛与嘴（肤色扩散补全）
    bot-pupils.webp      瞳孔层：两只虹膜 / 高光
    bot-lid.webp         眼睑层：闭眼覆盖 + 睫毛线
  眉毛（紧裁片，各自可独立平移 / 旋转）
    bot-brow-l.webp      左眉（原图像素 + 羽化肤色边）
    bot-brow-r.webp      右眉
  嘴（紧裁片，三选一交叉淡入）
    bot-mouth-smile.webp 闭嘴微笑（原图）
    bot-mouth-grin.webp  开口笑（暖色口腔 + 舌头 + 唇高光）
    bot-mouth-o.webp     惊讶「O」（小圆口）
  笑眼（紧裁片，与瞳孔层互斥淡入）
    bot-eyes-happy.webp  弯月笑眼（肤质补全 + 两道上弯弧线）

坐标（512 网格）：
  眼裂  左 (191,344.8) 右 (317,344.8) rx 24.5 / ry 26.7
  眉    左 (188,291) 右 (323,291)
  嘴    (254.5,406)   开口笑宽 84 × 高 ~34
"""
from pathlib import Path
import math
import json
import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "public/avatars/bot-256.webp"
OUT = ROOT / "public/avatars/bot"

SCALE = 2                    # 256 -> 512
G = 512
SUP = 4                      # 掩膜超采样
SS = 4                       # 绘制超采样

EYES = [(95.5, 172.2, 11.3, 12.7), (158.5, 172.2, 11.3, 12.7)]
SOCKETS = [(95.5, 172.4, 12.25, 13.35), (158.5, 172.4, 12.25, 13.35)]
HAPPY_EYES = [(189.0, 344.6), (319.0, 344.4)]   # 实测眼眶外轮廓中心（含暗边）
BROWS = {"l": (188.0, 291.0), "r": (323.0, 291.0)}
MOUTH = (254.5, 406.0)


# ---------------------------------------------------------------- 通用工具
def gauss(img, sigma):
    return img.filter(ImageFilter.GaussianBlur(sigma))


def emask(cx, cy, rx, ry, blur=0.8, sup=SUP):
    m = Image.new("L", (G * sup, G * sup), 0)
    ImageDraw.Draw(m).ellipse([(cx - rx) * sup, (cy - ry) * sup, (cx + rx) * sup, (cy + ry) * sup], fill=255)
    if blur:
        m = m.filter(ImageFilter.GaussianBlur(blur * sup / 2))
    return m.resize((G, G), Image.LANCZOS)


def union(*masks):
    out = masks[0]
    for m in masks[1:]:
        out = Image.fromarray(np.maximum(np.asarray(out), np.asarray(m)))
    return out


def scaled(geom):
    return [(cx * SCALE, cy * SCALE, rx * SCALE, ry * SCALE) for cx, cy, rx, ry in geom]


def inpaint(rgba, mask_L, sigma=4, iters=80):
    """扩散补全：用掩膜外的像素向内扩散（PIL 高斯迭代，无外部依赖）。"""
    rgb = rgba.convert("RGB")
    orig = np.asarray(rgb).astype(np.float32)
    m = np.asarray(mask_L) > 12
    w = (~m).astype(np.float32)
    b = np.asarray(gauss(Image.fromarray((orig * w[..., None]).astype(np.uint8)), 14)).astype(np.float32)
    bw = np.asarray(gauss(Image.fromarray((w * 255).astype(np.uint8)), 14)).astype(np.float32) / 255.0
    cur = np.where(m[..., None], np.clip(b / np.maximum(bw[..., None], 1e-3), 0, 255), orig)
    for _ in range(iters):
        blurred = np.asarray(gauss(Image.fromarray(cur.astype(np.uint8)), sigma)).astype(np.float32)
        cur = np.where(m[..., None], blurred, orig)
    out = Image.fromarray(cur.astype(np.uint8)).convert("RGBA")
    out.putalpha(rgba.getchannel("A"))
    return out


def save_crop(layer, name, pad=2):
    """裁到 alpha 外接框（留 pad 像素），存 WebP，返回几何（512 网格）。"""
    bb = layer.getchannel("A").getbbox()
    x0, y0, x1, y1 = bb
    x0, y0 = max(0, x0 - pad), max(0, y0 - pad)
    x1, y1 = min(G, x1 + pad), min(G, y1 + pad)
    crop = layer.crop((x0, y0, x1, y1))
    crop.save(OUT / name, "WEBP", quality=94, method=6)
    return {"file": name, "x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}


# ---------------------------------------------------------------- 嘴部绘制
def lens_points(cx, cy, hw, top_sag, bot_sag, corner_dy=0.0, n=80):
    pts_top, pts_bot = [], []
    for i in range(n + 1):
        t = i / n
        x = cx - hw + 2 * hw * t
        s = math.sin(math.pi * t)
        y_corner = cy + corner_dy
        pts_top.append((x, y_corner + top_sag * (s ** 1.25)))
        pts_bot.append((x, y_corner + bot_sag * (s ** 0.85)))
    return pts_top, pts_bot


def draw_lens(im, cx, cy, hw, top_sag, bot_sag, corner_dy, fill, scale=SS):
    pts_top, pts_bot = lens_points(cx * scale, cy * scale, hw * scale, top_sag * scale, bot_sag * scale, corner_dy * scale)
    ImageDraw.Draw(im).polygon(pts_top + pts_bot[::-1], fill=fill)


def to512(ss_img):
    return ss_img.resize((G, G), Image.LANCZOS)


# ---------------------------------------------------------------- 主流程
def main():
    if not OUT.is_dir():
        OUT.mkdir()
    src = Image.open(SRC).convert("RGBA")
    up = src.resize((G, G), Image.LANCZOS)

    eyes = scaled(EYES)
    sockets = scaled(SOCKETS)

    # 1) 瞳孔层
    pa = Image.new("L", (G, G), 0)
    for cx, cy, rx, ry in eyes:
        pa = Image.composite(Image.new("L", (G, G), 255), pa, emask(cx, cy, rx, ry, 0.55))
    pupils = up.copy()
    pupils.putalpha(pa)
    pupils.save(OUT / "bot-pupils.webp", "WEBP", quality=92, method=6)

    # 2) 底图第一步：瞳孔区域换成眼白
    base = up.copy()
    px = base.load()
    for (cx, cy, rx, ry), (scx, scy, srx, sry) in zip(eyes, sockets):
        for y in range(int(scy - sry - 3), int(scy + sry + 4)):
            for x in range(int(scx - srx - 3), int(scx + srx + 4)):
                a = pa.getpixel((x, y)) / 255.0
                if a <= 0.01:
                    continue
                r, g, b, _ = px[x, y]
                dx, dy = (x - scx) / srx, (y - scy) / sry
                d = min(1.0, math.hypot(dx, dy))
                shade = 1.0 - 0.13 * d * d
                if dy < -0.15:
                    shade -= 0.09 * min(1.0, (-dy - 0.15) / 0.55)
                sr, sg, sb = int(249 * shade), int(245 * shade), int(237 * shade)
                px[x, y] = (int(r * (1 - a) + sr * a), int(g * (1 - a) + sg * a), int(b * (1 - a) + sb * a), 255)

    # 3) 眼裂联合掩膜 + 眼睑层（沿用既有做法）
    clip = Image.new("L", (G, G), 0)
    for cx, cy, rx, ry in sockets:
        clip = ImageChops.lighter(clip, emask(cx, cy, rx, ry, 0.8))
    hole = clip.point(lambda v: 255 if v > 40 else 0).filter(ImageFilter.GaussianBlur(2))
    blur18 = base.convert("RGB").filter(ImageFilter.GaussianBlur(18)).convert("RGBA")
    filled = Image.composite(blur18, base, hole)
    skin = Image.composite(filled.filter(ImageFilter.GaussianBlur(9)).convert("RGBA"), filled, hole)
    lid = Image.new("RGBA", (G, G), (0, 0, 0, 0))
    lp, sp, cp = lid.load(), skin.load(), clip.load()
    for cx, cy, rx, ry in sockets:
        for x in range(int(cx - rx - 1), int(cx + rx + 2)):
            xn = (x - cx) / rx
            if abs(xn) >= 1.0:
                continue
            arc = math.sqrt(1 - xn * xn)
            y_top, y_bot = cy - ry * arc, cy + ry * arc * 1.06
            for y in range(int(y_top), int(y_bot) + 2):
                if cp[x, y] == 0:
                    continue
                edge = y_bot - y
                a = min(1.0, max(0.0, edge / 1.3)) * (cp[x, y] / 255)
                r, g, b, _ = sp[x, y]
                inner = (cy + ry * arc) - y
                if 0.4 <= inner <= 4.8:
                    t = 1.0 - abs(inner - 2.4) / 2.4
                    f = 1.0 - 0.66 * max(0.0, t)
                    r, g, b = int(r * f), int(g * (f - 0.07)), int(b * (f - 0.11))
                lp[x, y] = (r, g, b, int(255 * a))
    lid.save(OUT / "bot-lid.webp", "WEBP", quality=92, method=6)

    # 4) 底图第二步：去掉眉毛与嘴（扩散补全肤色）→ bot-base.webp
    inpaint_mouth = emask(MOUTH[0], MOUTH[1], 59, 32, 0)
    inpaint_brows = union(emask(BROWS["l"][0], BROWS["l"][1], 39, 23, 0), emask(BROWS["r"][0], BROWS["r"][1], 39, 23, 0))
    base_clean = inpaint(base, union(inpaint_mouth, inpaint_brows), sigma=4, iters=85)
    base_clean.save(OUT / "bot-base.webp", "WEBP", quality=92, method=6)

    # 5) 眉毛（原图像素 + 羽化肤色边）
    patch_brow = {
        "l": emask(BROWS["l"][0], BROWS["l"][1], 45, 29, 5.0),
        "r": emask(BROWS["r"][0], BROWS["r"][1], 45, 29, 5.0),
    }
    geo = {}
    for k in ("l", "r"):
        layer = up.copy()
        layer.putalpha(patch_brow[k])
        geo[f"brow_{k}"] = save_crop(layer, f"bot-brow-{k}.webp")

    # 6) 嘴：补丁（椭圆 66×39，羽化 5.5）
    patch_mouth = emask(MOUTH[0], MOUTH[1], 66, 39, 5.5)
    smile = up.copy()
    smile.putalpha(patch_mouth)
    geo["mouth_smile"] = save_crop(smile, "bot-mouth-smile.webp")

    def skin_patch_canvas():
        c = base_clean.resize((G * SS, G * SS), Image.LANCZOS)
        c.putalpha(patch_mouth.resize((G * SS, G * SS), Image.LANCZOS))
        return to512(c)

    def finish_mouth(canvas):
        canvas.putalpha(patch_mouth)
        return canvas

    # 6a) 开口笑
    cx, cy = MOUTH
    canvas = skin_patch_canvas()
    ink = Image.new("RGBA", (G, G), (0, 0, 0, 0))
    hw, top_sag, bot_sag, cdy = 42.0, 7.5, 35.0, -6.0

    def ss():
        return Image.new("RGBA", (G * SS, G * SS), (0, 0, 0, 0))

    e = ss()
    draw_lens(e, cx, cy, hw + 2.2, top_sag - 1.2, bot_sag + 2.4, cdy, (88, 46, 30, 255))
    ink.alpha_composite(to512(e.filter(ImageFilter.GaussianBlur(1.6 * SS))))
    e = ss()
    draw_lens(e, cx, cy, hw - 0.6, top_sag + 0.8, bot_sag - 0.8, cdy, (58, 28, 19, 255))
    ink.alpha_composite(to512(e.filter(ImageFilter.GaussianBlur(0.9 * SS))))

    m = ss()
    draw_lens(m, cx, cy, hw - 2.2, top_sag + 1.6, bot_sag - 2.6, cdy, (255, 255, 255, 255))
    interior = to512(m).getchannel("A")
    grad = Image.new("RGBA", (G, G))
    gd = ImageDraw.Draw(grad)
    top_y, bot_y = int(cy + cdy + top_sag - 4), int(cy + cdy + bot_sag + 4)
    for y in range(max(0, top_y), min(G, bot_y + 1)):
        t = (y - top_y) / max(1, bot_y - top_y)
        gd.line([(0, y), (G, y)], fill=(int(64 + 68 * t), int(30 + 34 * t), int(22 + 28 * t), 255))
    grad.putalpha(interior)
    ink.alpha_composite(grad)

    tg = ss()
    td = ImageDraw.Draw(tg)
    tx, ty, trx, try_ = cx + 1, cy + cdy + bot_sag - 5.5, 24.0, 11.5
    td.ellipse([(tx - trx) * SS, (ty - try_) * SS, (tx + trx) * SS, (ty + try_) * SS], fill=(210, 108, 100, 255))
    hl = ss()
    ImageDraw.Draw(hl).ellipse([(tx - trx * 0.6) * SS, (ty - try_ * 0.75) * SS, (tx + trx * 0.5) * SS, (ty + try_ * 0.2) * SS], fill=(236, 146, 134, 230))
    tg.alpha_composite(hl.filter(ImageFilter.GaussianBlur(2.2 * SS)))
    tg = to512(tg.filter(ImageFilter.GaussianBlur(0.8 * SS)))
    ta = np.asarray(tg.getchannel("A")).astype(np.float32) / 255.0
    ia = np.asarray(interior).astype(np.float32) / 255.0
    tg.putalpha(Image.fromarray((ta * ia * 255).astype(np.uint8)))
    ink.alpha_composite(tg)

    dm = ss()
    dd = ImageDraw.Draw(dm)
    for sx in (-1, 1):
        dx, dy = cx + sx * (hw + 2.6), cy + cdy - 0.4
        dd.ellipse([(dx - 2.0) * SS, (dy - 2.0) * SS, (dx + 2.0) * SS, (dy + 2.0) * SS], fill=(112, 62, 40, 210))
    ink.alpha_composite(to512(dm.filter(ImageFilter.GaussianBlur(1.2 * SS))))

    lh = ss()
    _, pts_bot = lens_points(cx * SS, cy * SS, (hw - 4) * SS, top_sag * SS, bot_sag * SS, cdy * SS)
    ImageDraw.Draw(lh).line([(x, y + 3.2 * SS) for x, y in pts_bot][8:-8], fill=(255, 224, 190, 150), width=int(2.4 * SS), joint="curve")
    ink.alpha_composite(to512(lh.filter(ImageFilter.GaussianBlur(1.7 * SS))))

    sh = ss()
    ImageDraw.Draw(sh).ellipse([(cx - 18) * SS, (cy + cdy + bot_sag + 1.0) * SS, (cx + 18) * SS, (cy + cdy + bot_sag + 7.0) * SS], fill=(120, 78, 46, 66))
    ink.alpha_composite(to512(sh.filter(ImageFilter.GaussianBlur(2.4 * SS))))

    canvas.alpha_composite(ink)
    geo["mouth_grin"] = save_crop(finish_mouth(canvas), "bot-mouth-grin.webp")

    # 6b) 惊讶 O
    canvas = skin_patch_canvas()
    ink = Image.new("RGBA", (G, G), (0, 0, 0, 0))
    ox, oy, rx, ry = cx, cy + 9.0, 11.5, 13.5
    e = ss()
    ImageDraw.Draw(e).ellipse([(ox - rx - 2.2) * SS, (oy - ry - 2.2) * SS, (ox + rx + 2.2) * SS, (oy + ry + 2.2) * SS], fill=(84, 44, 28, 255))
    ink.alpha_composite(to512(e.filter(ImageFilter.GaussianBlur(1.4 * SS))))
    om = emask(ox, oy, rx - 0.4, ry - 0.4, 0.5)
    grad = Image.new("RGBA", (G, G))
    gd = ImageDraw.Draw(grad)
    for y in range(max(0, int(oy - ry) - 2), min(G, int(oy + ry) + 3)):
        t = (y - (oy - ry)) / (2 * ry)
        gd.line([(0, y), (G, y)], fill=(int(56 + 66 * t), int(26 + 30 * t), int(19 + 22 * t), 255))
    grad.putalpha(om)
    ink.alpha_composite(grad)
    tg = ss()
    ImageDraw.Draw(tg).ellipse([(ox - 7.5) * SS, (oy + 5) * SS, (ox + 7.5) * SS, (oy + 15) * SS], fill=(198, 102, 94, 220))
    tg = to512(tg.filter(ImageFilter.GaussianBlur(1.4 * SS)))
    ta = np.asarray(tg.getchannel("A")).astype(np.float32) / 255.0
    ma = np.asarray(om).astype(np.float32) / 255.0
    tg.putalpha(Image.fromarray((ta * ma * 0.9).astype(np.uint8)))
    ink.alpha_composite(tg)
    canvas.alpha_composite(ink)
    geo["mouth_o"] = save_crop(finish_mouth(canvas), "bot-mouth-o.webp")

    # 7) 弯月笑眼：先补出眼眶处的干净肤色，再画两道弧
    skin_eyes = inpaint(base_clean, union(emask(189, 344.6, 36, 37.5, 0), emask(319.2, 344.4, 35, 37, 0)), sigma=4, iters=120)
    socket = union(emask(HAPPY_EYES[0][0], HAPPY_EYES[0][1], 31.5, 33.2, 1.6), emask(HAPPY_EYES[1][0], HAPPY_EYES[1][1], 31.4, 32.8, 1.6))
    happy = skin_eyes.copy()
    happy.putalpha(socket)
    ink = ss()
    d = ImageDraw.Draw(ink)
    for ex, ey in HAPPY_EYES:
        for i in range(61):
            t = i / 60
            x = ex - 15.5 + 31.0 * t
            y = ey + 7.0 - 14.0 * math.sin(math.pi * t) ** 0.85
            r = 1.15 + 1.45 * (math.sin(math.pi * t) ** 0.55)
            d.ellipse([(x - r) * SS, (y - r) * SS, (x + r) * SS, (y + r) * SS], fill=(70, 39, 26, 255))
    ink = to512(ink.filter(ImageFilter.GaussianBlur(0.7 * SS)))
    a = np.asarray(ink.getchannel("A")).astype(np.float32) * (np.asarray(socket).astype(np.float32) / 255.0)
    ink.putalpha(Image.fromarray(a.astype(np.uint8)))
    happy.alpha_composite(ink)
    geo["eyes_happy"] = save_crop(happy, "bot-eyes-happy.webp")

    # 报告
    for f in sorted(OUT.glob("bot-*.webp")):
        print(f.name, f.stat().st_size, "bytes")
    print("geometry", json.dumps(geo, ensure_ascii=False))



if __name__ == "__main__":
    main()
