#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把真实界面截图合成为一张竖版图文教程（新手：注册 → 提取）。"""
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import os

HERE = os.path.dirname(os.path.abspath(__file__))
SHOT = os.path.join(HERE, "tutorial_shots")
OUT = os.path.join(HERE, "素材库新手教程.png")

# ---- 主题 ----
CANVAS_W = 900
BG = (244, 247, 251)
WHITE = (255, 255, 255)
PURPLE = (99, 102, 241)
SKY = (56, 189, 248)
DARK = (30, 41, 59)
GRAY = (100, 116, 139)
LIGHT = (226, 232, 240)
CARD_BORDER = (234, 238, 245)
SHOT_W = 600

FB = "C:/Windows/Fonts/msyhbd.ttc"
FR = "C:/Windows/Fonts/msyh.ttc"
def font(p, s): return ImageFont.truetype(p, s)
FT_TITLE = font(FB, 58)
FT_SUB = font(FR, 26)
FT_URL = font(FR, 22)
FT_STEP = font(FB, 36)
FT_DESC = font(FR, 24)
FT_NUM = font(FB, 34)
FT_TIPTITLE = font(FB, 30)
FT_TIP = font(FR, 23)
FT_BADGE = font(FB, 20)

STEPS = [
    ("01_login.png", "打开网址，进入登录页",
     "用手机浏览器打开素材库网址，会看到登录界面。已有账号直接登录，新用户点右上角「注册」。"),
    ("02_register.png", "注册账号",
     "切到「注册」标签，填写邮箱和密码（至少 6 位）提交。注意：注册后需管理员审核通过才能进入素材库。"),
    ("03_home.png", "进入素材库，点「＋ 添加素材」",
     "审核通过并登录后进入首页。点右上角的蓝色按钮「＋ 添加素材」，打开添加表单。"),
    ("04_add_form.png", "粘贴链接，点「自动提取」",
     "把抖音 / 小红书 / 视频号的分享链接粘进「链接」框，然后点旁边的「自动提取」按钮。支持整段分享文字。"),
    ("05_extracted.png", "封面和数据自动填好",
     "系统会自动识别平台，并填好标题、封面、点赞 / 收藏 / 评论 / 分享。确认无误后点「保存」即可。"),
]

URL = "https://ft138.github.io/gysck/"

def wrap(text, fnt, maxw):
    lines, cur = [], ""
    for ch in text:
        t = cur + ch
        if fnt.getlength(t) <= maxw:
            cur = t
        else:
            lines.append(cur)
            cur = ch
    if cur:
        lines.append(cur)
    return lines

def rounded(img, radius):
    img = img.convert("RGBA")
    mask = Image.new("L", img.size, 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle((0, 0, img.width - 1, img.height - 1), radius=radius, fill=255)
    out = Image.new("RGBA", img.size, (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)
    return out

# ---- 预加载并缩放截图 ----
# 前两张是桌面视口截图（卡片居中、四周大片留白），先裁剪到卡片区域再缩放，更聚焦
CROP_CARDS = {"01_login.png", "02_register.png"}
loaded = []
for fn, title, desc in STEPS:
    im = Image.open(os.path.join(SHOT, fn)).convert("RGB")
    if fn in CROP_CARDS:
        # 裁掉周围灰色留白，仅保留白色卡片 + 少量衬底
        im = im.crop((200, 150, 725, 760))
    w = SHOT_W
    h = int(im.height * w / im.width)
    im = im.resize((w, h), Image.LANCZOS)
    loaded.append((im, title, desc))

HEADER_H = 300
FOOTER_H = 360
CARD_PAD = 30
STEP_GAP = 26
TITLE_H = 46
DESC_GAP = 6
IMG_GAP = 18
LINE_H = 34

# ---- 计算每个步骤块高度 ----
block_heights = []
for im, title, desc in loaded:
    dl = wrap(desc, FT_DESC, CANVAS_W - 2 * CARD_PAD - 200)
    bh = CARD_PAD + TITLE_H + DESC_GAP + len(dl) * LINE_H + IMG_GAP + im.height + CARD_PAD
    block_heights.append(bh)

TOTAL_H = HEADER_H + sum(block_heights) + STEP_GAP * len(loaded) + FOOTER_H

canvas = Image.new("RGB", (CANVAS_W, TOTAL_H), BG)
d = ImageDraw.Draw(canvas)

# ---- 顶部渐变 ----
hdr = Image.new("RGB", (CANVAS_W, HEADER_H), PURPLE)
hd = ImageDraw.Draw(hdr)
for y in range(HEADER_H):
    t = y / HEADER_H
    c = tuple(int(PURPLE[i] + (SKY[i] - PURPLE[i]) * t) for i in range(3))
    hd.line([(0, y), (CANVAS_W, y)], fill=c)
canvas.paste(hdr, (0, 0))
d = ImageDraw.Draw(canvas)
# 顶部小标签
d.rounded_rectangle((40, 34, 178, 72), radius=19, fill=(255, 255, 255))
d.text((62, 42), "新手指南", font=FT_BADGE, fill=PURPLE)
d.text((40, 96), "素材库 · 使用教程", font=FT_TITLE, fill=WHITE)
d.text((42, 176), "从注册到提取，3 分钟上手", font=FT_SUB, fill=(235, 242, 255))
d.rounded_rectangle((40, 222, 690, 268), radius=20, fill=(255, 255, 255))
d.text((58, 231), "网址：" + URL, font=FT_URL, fill=PURPLE)

# ---- 步骤卡片 ----
y = HEADER_H + STEP_GAP
for idx, (im, title, desc) in enumerate(loaded, start=1):
    bh = block_heights[idx - 1]
    # 阴影
    shadow = Image.new("RGBA", (CANVAS_W, bh), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle((34, 38, CANVAS_W - 26, bh + 4), radius=24, fill=(23, 38, 80, 22))
    shadow = shadow.filter(ImageFilter.GaussianBlur(10))
    canvas.paste(shadow, (0, y - 6), shadow)
    # 卡片
    d = ImageDraw.Draw(canvas)
    d.rounded_rectangle((30, y, CANVAS_W - 30, y + bh), radius=22, fill=WHITE, outline=CARD_BORDER, width=2)
    # 编号圆
    cx, cy, r = 30 + CARD_PAD + 30, y + CARD_PAD + 26, 30
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=PURPLE)
    num = str(idx)
    nb = d.textbbox((0, 0), num, font=FT_NUM)
    d.text((cx - (nb[2] - nb[0]) / 2, cy - (nb[3] - nb[1]) / 2 - 4), num, font=FT_NUM, fill=WHITE)
    # 标题
    tx = cx + r + 22
    d.text((tx, y + CARD_PAD + 4), title, font=FT_STEP, fill=DARK)
    # 说明（多行）
    dl = wrap(desc, FT_DESC, CANVAS_W - 2 * CARD_PAD - 200)
    ty = y + CARD_PAD + TITLE_H + DESC_GAP
    for line in dl:
        d.text((tx, ty), line, font=FT_DESC, fill=GRAY)
        ty += LINE_H
    # 截图
    sx = (CANVAS_W - SHOT_W) // 2
    sy = y + CARD_PAD + TITLE_H + DESC_GAP + len(dl) * LINE_H + IMG_GAP
    rim = rounded(im, 14)
    canvas.paste(rim, (sx, sy), rim)
    d = ImageDraw.Draw(canvas)
    d.rounded_rectangle((sx, sy, sx + SHOT_W - 1, sy + im.height - 1), radius=14, outline=LIGHT, width=2)
    y += bh + STEP_GAP

# ---- 底部提示 ----
fy = y + 10
d.rounded_rectangle((30, fy, CANVAS_W - 30, fy + FOOTER_H - 30), radius=22, fill=(239, 246, 255), outline=(207, 224, 255), width=2)
d.ellipse((56, fy + 30, 96, fy + 70), fill=PURPLE)
d.text((66, fy + 34), "!", font=FT_BADGE, fill=WHITE)
d.text((110, fy + 28), "补充提示", font=FT_TIPTITLE, fill=PURPLE)
tips = [
    "支持抖音、小红书、视频号：粘贴分享链接即可自动提取封面和互动数据。",
    "注册后需管理员审核通过，才能进入素材库添加内容。",
    "播放量各平台均不公开，暂时无法提取；其余四项数据正常。",
    "手机上可用浏览器菜单「添加到主屏幕」，当 App 一样打开。",
]
ty = fy + 92
for t in tips:
    d.ellipse((62, ty + 10, 74, ty + 22), fill=SKY)
    for j, line in enumerate(wrap(t, FT_TIP, CANVAS_W - 180)):
        d.text((88, ty + j * LINE_H), line, font=FT_TIP, fill=DARK)
    ty += max(len(wrap(t, FT_TIP, CANVAS_W - 180)), 1) * LINE_H + 6

canvas.save(OUT, "PNG", optimize=True)
print("saved:", OUT)
print("size:", canvas.size)
