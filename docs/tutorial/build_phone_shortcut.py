#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成「安卓 / 苹果手机添加到桌面」图片教程。"""
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import os

HERE = os.path.dirname(os.path.abspath(__file__))
SHOT_DIR = os.path.join(HERE, "tutorial_shots")
ICON_PATH = os.path.join(HERE, "pwa_assets", "icon-192.png")
OUT = os.path.join(HERE, "手机快捷方式教程.png")

W = 900
BG = (244, 247, 251)
WHITE = (255, 255, 255)
PURPLE = (99, 102, 241)
SKY = (56, 189, 248)
DARK = (30, 41, 59)
GRAY = (100, 116, 139)
LIGHT = (226, 232, 240)
BORDER = (234, 238, 245)

FB = "C:/Windows/Fonts/msyhbd.ttc"
FR = "C:/Windows/Fonts/msyh.ttc"
def F(p, s): return ImageFont.truetype(p, s)

FT_TITLE = F(FB, 54)
FT_SUB = F(FR, 25)
FT_URL = F(FR, 22)
FT_BADGE = F(FB, 20)
FT_SECTION = F(FB, 27)
FT_PILL = F(FB, 18)
FT_STEP = F(FB, 18)
FT_DESC = F(FR, 15)
FT_NUM = F(FB, 15)
FT_TIP_TITLE = F(FB, 28)
FT_TIP = F(FR, 22)
FT_PHONE_SM = F(FR, 12)
FT_PHONE_MID = F(FB, 13)
FT_PHONE_BOLD = F(FB, 14)
FT_STATUS = F(FB, 9)

URL = "https://ft138.github.io/gysck/"

SHOT = Image.open(os.path.join(SHOT_DIR, "03_home.png")).convert("RGB")
APP_ICON = Image.open(ICON_PATH).convert("RGBA").resize((56, 56), Image.LANCZOS)

def rounded(im, r):
    im = im.convert("RGBA")
    mask = Image.new("L", im.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, im.width - 1, im.height - 1), radius=r, fill=255)
    out = Image.new("RGBA", im.size, (0, 0, 0, 0))
    out.paste(im, (0, 0), mask)
    return out

def wrap(text, font, maxw):
    lines, cur = [], ""
    for ch in text:
        if font.getlength(cur + ch) <= maxw:
            cur += ch
        else:
            if cur:
                lines.append(cur)
            cur = ch
    if cur:
        lines.append(cur)
    return lines

def gradient(w, h, c1, c2):
    im = Image.new("RGB", (w, h), c1)
    d = ImageDraw.Draw(im)
    for y in range(h):
        t = y / max(h - 1, 1)
        d.line([(0, y), (w, y)], fill=tuple(int(c1[i] + (c2[i] - c1[i]) * t) for i in range(3)))
    return im

def paste_screen(base, sx, sy, sw, sh, crop_top=0):
    """把素材库首页截图铺进屏幕内容区。"""
    sh_img = SHOT.resize((sw, int(SHOT.height * sw / SHOT.width)), Image.LANCZOS)
    if sh_img.height > sh:
        sh_img = sh_img.crop((0, crop_top, sw, crop_top + sh))
    else:
        pad = Image.new("RGB", (sw, sh), (241, 245, 249))
        pad.paste(sh_img, (0, 0))
        sh_img = pad
    base.paste(sh_img, (sx, sy))

def draw_status(d, x, y, w):
    d.text((x + 10, y + 3), "9:41", font=FT_STATUS, fill=DARK)
    # 信号 / Wi-Fi / 电池（简笔）
    for i, hh in enumerate((4, 6, 8)):
        d.rounded_rectangle((x + w - 52 + i * 5, y + 12 - hh, x + w - 49 + i * 5, y + 12), radius=1, fill=DARK)
    d.arc((x + w - 34, y + 5, x + w - 22, y + 17), 200, 340, fill=DARK, width=2)
    d.arc((x + w - 30, y + 9, x + w - 26, y + 13), 200, 340, fill=DARK, width=2)
    d.rounded_rectangle((x + w - 18, y + 5, x + w - 6, y + 14), radius=2, outline=DARK, width=1)
    d.rectangle((x + w - 16, y + 7, x + w - 10, y + 12), fill=DARK)

def draw_phone(canvas, x, y, platform, step, label, desc):
    """platform: android / ios ; step: 0..4"""
    pw, ph = 156, 330
    # 阴影 + 机身
    shadow = Image.new("RGBA", (pw + 20, ph + 20), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle((12, 16, pw + 8, ph + 12), radius=22, fill=(20, 35, 70, 35))
    shadow = shadow.filter(ImageFilter.GaussianBlur(8))
    canvas.paste(shadow, (x - 10, y - 8), shadow)

    d = ImageDraw.Draw(canvas)
    d.rounded_rectangle((x, y, x + pw, y + ph), radius=20, fill=(32, 42, 60), outline=(15, 23, 42), width=2)
    sx, sy, sw, sh = x + 6, y + 6, pw - 12, ph - 12
    d.rounded_rectangle((sx, sy, sx + sw, sy + sh), radius=15, fill=WHITE)
    # 刘海（iOS）
    if platform == "ios":
        d.rounded_rectangle((sx + sw // 2 - 24, sy, sx + sw // 2 + 24, sy + 9), radius=5, fill=(32, 42, 60))

    draw_status(d, sx, sy, sw)
    bar_y = sy + 17
    bar_h = 28
    d.rectangle((sx, bar_y, sx + sw, bar_y + bar_h), fill=(248, 250, 252))
    d.rounded_rectangle((sx + 7, bar_y + 5, sx + sw - 34, bar_y + 23), radius=7, fill=WHITE, outline=LIGHT, width=1)
    d.text((sx + 12, bar_y + 8), "🔒 ft138.github.io/gysck", font=FT_PHONE_SM, fill=GRAY)
    dots_x = sx + sw - 22
    for i in range(3):
        d.ellipse((dots_x - 6 + i * 5, bar_y + 12, dots_x - 3 + i * 5, bar_y + 15), fill=DARK)

    bottom_h = 30 if platform == "ios" else 0
    content_y = bar_y + bar_h
    content_h = sy + sh - content_y - bottom_h
    paste_screen(canvas, sx, content_y, sw, content_h, crop_top=120)

    d = ImageDraw.Draw(canvas)

    if platform == "ios":
        # 底部工具栏
        by = sy + sh - bottom_h
        d.rectangle((sx, by, sx + sw, sy + sh), fill=(248, 250, 252))
        d.line((sx, by, sx + sw, by), fill=LIGHT, width=1)
        for i, sym in enumerate(("◀", "▶", " share ")):
            bx = sx + 24 + i * 42
            if sym == " share ":
                bx = sx + sw - 30
                d.line((bx - 6, by + 9, bx, by + 17), fill=DARK, width=2)
                d.line((bx + 6, by + 9, bx, by + 17), fill=DARK, width=2)
                d.rectangle((bx - 8, by + 16, bx + 8, by + 25), outline=DARK, width=2)
                d.line((bx, by + 12, bx, by + 20), fill=DARK, width=2)
            elif sym == "◀":
                d.polygon([(bx + 4, by + 12), (bx - 4, by + 18), (bx + 4, by + 24)], fill=DARK)
            else:
                d.polygon([(bx - 4, by + 12), (bx + 4, by + 18), (bx - 4, by + 24)], fill=DARK)

    # 高亮提示
    if platform == "android" and step == 1:
        d.ellipse((dots_x - 13, bar_y - 1, dots_x + 11, bar_y + 23), outline=PURPLE, width=2)
        d.rounded_rectangle((sx + sw - 74, bar_y + 30, sx + sw - 6, bar_y + 53), radius=8, fill=PURPLE)
        d.text((sx + sw - 68, bar_y + 34), "点这里", font=FT_PHONE_SM, fill=WHITE)
    if platform == "ios" and step == 1:
        bx, by = sx + sw - 30, sy + sh - bottom_h + 16
        d.ellipse((bx - 16, by - 8, bx + 16, by + 20), outline=PURPLE, width=2)
        d.rounded_rectangle((sx + sw - 78, by - 40, sx + sw - 10, by - 18), radius=8, fill=PURPLE)
        d.text((sx + sw - 72, by - 37), "点这里", font=FT_PHONE_SM, fill=WHITE)

    # 菜单 / 分享面板 / 对话框 / 桌面
    if platform == "android" and step == 2:
        mx, my, mw, mh = sx + sw - 112, bar_y + bar_h + 2, 106, 148
        d.rounded_rectangle((mx, my, mx + mw, my + mh), radius=8, fill=WHITE, outline=LIGHT, width=1)
        items = ["新建标签页", "分享", "桌面模式", "添加到主屏幕", "设置"]
        for i, it in enumerate(items):
            iy = my + 6 + i * 28
            if i == 3:
                d.rounded_rectangle((mx + 3, iy - 3, mx + mw - 3, iy + 23), radius=6, fill=(238, 240, 255))
            d.text((mx + 12, iy), it, font=FT_PHONE_SM, fill=PURPLE if i == 3 else DARK)
    if platform == "android" and step == 3:
        d.rectangle((sx, sy, sx + sw, sy + sh), fill=(15, 23, 42, 95))
        dx, dy, dw, dh = sx + 12, sy + 110, sw - 24, 96
        d.rounded_rectangle((dx, dy, dx + dw, dy + dh), radius=10, fill=WHITE)
        d.text((dx + 12, dy + 14), "添加到主屏幕？", font=FT_PHONE_MID, fill=DARK)
        d.rounded_rectangle((dx + 12, dy + 40, dx + dw - 12, dy + 62), radius=5, outline=LIGHT, width=1)
        d.text((dx + 18, dy + 45), "名称：素材库", font=FT_PHONE_SM, fill=GRAY)
        d.rounded_rectangle((dx + dw - 62, dy + 70, dx + dw - 12, dy + 88), radius=6, fill=PURPLE)
        d.text((dx + dw - 52, dy + 73), "添加", font=FT_PHONE_SM, fill=WHITE)
        d.text((dx + 16, dy + 73), "取消", font=FT_PHONE_SM, fill=GRAY)

    if platform == "ios" and step == 2:
        sy2 = sy + sh - 30 - 158
        d.rounded_rectangle((sx + 4, sy2, sx + sw - 4, sy + sh - 32), radius=12, fill=WHITE)
        d.text((sx + 16, sy2 + 12), "分享", font=FT_PHONE_MID, fill=DARK)
        rows = [("添加到主屏幕", PURPLE), ("添加到收藏夹", DARK), ("复制链接", DARK)]
        for i, (txt, col) in enumerate(rows):
            iy = sy2 + 44 + i * 32
            if i == 0:
                d.rounded_rectangle((sx + 10, iy - 4, sx + sw - 10, iy + 24), radius=6, fill=(238, 240, 255))
            d.rounded_rectangle((sx + 18, iy + 2, sx + 32, iy + 16), radius=4, fill=col)
            d.text((sx + 40, iy), txt, font=FT_PHONE_SM, fill=col)
    if platform == "ios" and step == 3:
        d.rectangle((sx, sy, sx + sw, sy + sh), fill=(15, 23, 42, 95))
        dx, dy, dw, dh = sx + 10, sy + 92, sw - 20, 122
        d.rounded_rectangle((dx, dy, dx + dw, dy + dh), radius=12, fill=WHITE)
        d.text((dx + 12, dy + 10), "添加到主屏幕", font=FT_PHONE_MID, fill=DARK)
        canvas.paste(rounded(APP_ICON, 10), (dx + 12, dy + 38), rounded(APP_ICON, 10))
        d = ImageDraw.Draw(canvas)
        d.text((dx + 76, dy + 46), "素材库", font=FT_PHONE_SM, fill=DARK)
        d.text((dx + 76, dy + 64), "ft138.github.io", font=FT_PHONE_SM, fill=GRAY)
        d.rounded_rectangle((dx + dw - 58, dy + 94, dx + dw - 12, dy + 112), radius=6, fill=PURPLE)
        d.text((dx + dw - 48, dy + 97), "添加", font=FT_PHONE_SM, fill=WHITE)
        d.text((dx + 14, dy + 97), "取消", font=FT_PHONE_SM, fill=GRAY)

    if step == 4:
        # 桌面：渐变壁纸 + 素材库图标
        wall = gradient(sw, sh, (174, 205, 255), (226, 232, 254))
        mask = Image.new("L", (sw, sh), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, sw - 1, sh - 1), radius=15, fill=255)
        canvas.paste(wall, (sx, sy), mask)
        d = ImageDraw.Draw(canvas)
        d.ellipse((sx + 14, sy + 22, sx + 78, sy + 86), fill=(255, 255, 255, 70))
        ic = rounded(APP_ICON, 12)
        canvas.paste(ic, (sx + sw // 2 - 28, sy + 118), ic)
        d = ImageDraw.Draw(canvas)
        bbox = d.textbbox((0, 0), "素材库", font=FT_PHONE_MID)
        d.text((sx + (sw - (bbox[2] - bbox[0])) / 2, sy + 184), "素材库", font=FT_PHONE_MID, fill=WHITE, stroke_width=1, stroke_fill=(40, 60, 110))
        # 底部 Dock
        d.rounded_rectangle((sx + 10, sy + sh - 60, sx + sw - 10, sy + sh - 12), radius=14, fill=(255, 255, 255, 80))
        for i, col in enumerate(((255, 190, 90), (110, 220, 180), (130, 170, 255))):
            d.rounded_rectangle((sx + 26 + i * 40, sy + sh - 48, sx + 56 + i * 40, sy + sh - 22), radius=8, fill=col)

    # 步骤说明
    cy = y + ph + 10
    d.ellipse((x + 2, cy + 2, x + 24, cy + 24), fill=PURPLE)
    bbox = d.textbbox((0, 0), str(step + 1), font=FT_NUM)
    d.text((x + 13 - (bbox[2] - bbox[0]) / 2, cy + 6), str(step + 1), font=FT_NUM, fill=WHITE)
    d.text((x + 32, cy + 1), label, font=FT_STEP, fill=DARK)
    lines = wrap(desc, FT_DESC, pw - 8)
    for j, ln in enumerate(lines[:3]):
        d.text((x + 2, cy + 27 + j * 19), ln, font=FT_DESC, fill=GRAY)

# ---------------- 画布 ----------------
HEADER_H = 270
SEC_H = 56 + 18 + 330 + 96 + 12
GAP = 34
FOOTER_H = 320
TOTAL_H = HEADER_H + GAP + SEC_H + GAP + SEC_H + GAP + FOOTER_H

canvas = Image.new("RGB", (W, TOTAL_H), BG)
canvas.paste(gradient(W, HEADER_H, PURPLE, SKY), (0, 0))
d = ImageDraw.Draw(canvas)
d.rounded_rectangle((40, 34, 176, 72), radius=19, fill=WHITE)
d.text((60, 42), "手机使用", font=FT_BADGE, fill=PURPLE)
d.text((40, 96), "添加到桌面 · 快捷方式", font=FT_TITLE, fill=WHITE)
d.text((42, 178), "安卓 Chrome / 苹果 Safari，像 App 一样打开素材库", font=FT_SUB, fill=(235, 242, 255))
d.rounded_rectangle((40, 218, 730, 258), radius=18, fill=WHITE)
d.text((58, 228), "网址：" + URL, font=FT_URL, fill=PURPLE)

ANDROID_STEPS = [
    ("打开网址", "用 Chrome 打开素材库网址，登录后可看到首页。"),
    ("点右上角 ⋮", "点浏览器右上角三个点，打开菜单。"),
    ("选「添加到主屏幕」", "菜单里找到「添加到主屏幕」或「安装应用」。"),
    ("确认「添加」", "弹出的确认框里点「添加」。"),
    ("桌面出现图标", "回到桌面，点「素材库」图标即可打开。"),
]
IOS_STEPS = [
    ("Safari 打开网址", "iPhone 请用 Safari 打开素材库网址。"),
    ("点底部分享按钮", "点屏幕底部中间的「分享」图标。"),
    ("选「添加到主屏幕」", "在分享菜单里下滑，找到这一项。"),
    ("点右上角「添加」", "确认名称和图标，点「添加」。"),
    ("桌面出现图标", "回到主屏幕，点「素材库」图标即可。"),
]

def draw_section(y, title, note, color, platform, steps):
    d = ImageDraw.Draw(canvas)
    d.rounded_rectangle((30, y, W - 30, y + 56), radius=16, fill=color)
    d.text((52, y + 12), title, font=FT_SECTION, fill=WHITE)
    d.rounded_rectangle((W - 190, y + 13, W - 48, y + 43), radius=15, fill=(255, 255, 255))
    d.text((W - 178, y + 18), note, font=FT_PILL, fill=color)
    py = y + 56 + 18
    pw, gap = 156, 14
    total = 5 * pw + 4 * gap
    start = (W - total) // 2
    for i, (lab, desc) in enumerate(steps):
        px = start + i * (pw + gap)
        draw_phone(canvas, px, py, platform, i, lab, desc)
        if i < 4:
            ax = px + pw + 1
            ay = py + 150
            d.line((ax, ay, ax + gap - 2, ay), fill=(180, 195, 220), width=3)
            d.polygon([(ax + gap - 5, ay - 5), (ax + gap + 2, ay), (ax + gap - 5, ay + 5)], fill=(180, 195, 220))

y = HEADER_H + GAP
draw_section(y, "安卓手机 · Chrome 浏览器", "5 步完成", (16, 165, 129), "android", ANDROID_STEPS)
y += SEC_H + GAP
draw_section(y, "苹果 iPhone · Safari 浏览器", "5 步完成", (14, 165, 233), "ios", IOS_STEPS)

fy = y + SEC_H + GAP
d = ImageDraw.Draw(canvas)
d.rounded_rectangle((30, fy, W - 30, fy + FOOTER_H - 24), radius=22, fill=(239, 246, 255), outline=(207, 224, 255), width=2)
d.ellipse((56, fy + 28, 96, fy + 68), fill=PURPLE)
d.text((66, fy + 32), "!", font=FT_BADGE, fill=WHITE)
d.text((110, fy + 26), "常见问题", font=FT_TIP_TITLE, fill=PURPLE)
tips = [
    "在微信里打开的，先点右上角「…」→「在浏览器打开」，iPhone 请选 Safari。",
    "安卓自带浏览器、夸克、QQ 浏览器也有类似选项，菜单位置可能略有不同。",
    "添加后从桌面图标打开，全屏显示，不用每次输入网址。",
    "如果找不到「添加到主屏幕」，可升级浏览器版本后再试。",
]
ty = fy + 92
for t in tips:
    lines = wrap(t, FT_TIP, W - 180)
    d.ellipse((62, ty + 10, 74, ty + 22), fill=SKY)
    for j, ln in enumerate(lines):
        d.text((88, ty + j * 32), ln, font=FT_TIP, fill=DARK)
    ty += len(lines) * 32 + 8

canvas.save(OUT, "PNG", optimize=True)
print("saved:", OUT)
print("size:", canvas.size)
