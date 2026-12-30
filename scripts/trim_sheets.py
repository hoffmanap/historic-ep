#!/usr/bin/env python3
"""Cut overlapping sheets so each spot on the ground is drawn by one sheet only.

Run from the repo root after adding or moving sheets:  python3 scripts/trim_sheets.py .
Sources in sheets/ are never changed. Trimmed copies go to views/ and are named in
the manifest as "view", which the map draws instead of "file".

Ground goes to the sheet whose buildings are nearest, so a blank margin never
covers another sheet's block and no building is cut in two.

A sheet's footprint is where it has linework or colour (blank paper, margins,
compasses and page numbers drop out). Where footprints overlap: volume 1 sheets
win (already cut to their blocks), then 50 ft sheets over 100 ft sheets, then the
sheet in whose footprint the spot lies deepest.
"""
import json, math, os, sys
import numpy as np, cv2

RES = 0.7  # grid cell, web-mercator metres
repo = sys.argv[1]
M = json.load(open(repo + '/data/manifest.json'))


def merc(p):
    return np.array([math.radians(p[1]) * 6378137, math.log(math.tan(math.pi / 4 + math.radians(p[0]) / 2)) * 6378137])


def disk(metres):
    n = max(1, int(round(metres / RES)))
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * n + 1, 2 * n + 1))


geo = []
for s in M:
    a, b, c = (merc(s[k]) for k in ('topleft', 'topright', 'bottomleft'))
    geo.append((a, b, c, np.array([a, b, c, b + c - a])))
pts = np.vstack([g[3] for g in geo])
x0, y1 = pts[:, 0].min() - 50, pts[:, 1].max() + 50
W = int((pts[:, 0].max() + 50 - x0) / RES)
H = int((y1 - (pts[:, 1].min() - 50)) / RES)
best = np.zeros((H, W), np.float32)
owner = np.full((H, W), -1, np.int16)
sheets = []
buildings = []
for i, s in enumerate(M):
    im = cv2.imread(f"{repo}/{s['file']}", cv2.IMREAD_UNCHANGED)
    if im.shape[2] == 3:
        im = cv2.cvtColor(im, cv2.COLOR_BGR2BGRA)
    h, w = im.shape[:2]
    a, b, c, box = geo[i]
    X0 = max(int((box[:, 0].min() - x0) / RES) - 2, 0)
    Y0 = max(int((y1 - box[:, 1].max()) / RES) - 2, 0)
    X1 = min(int((box[:, 0].max() - x0) / RES) + 3, W)
    Y1 = min(int((y1 - box[:, 1].min()) / RES) + 3, H)
    to_grid = lambda p: ((p[0] - x0) / RES - X0, (y1 - p[1]) / RES - Y0)
    T = cv2.getAffineTransform(np.float32([[0, 0], [w, 0], [0, h]]), np.float32([to_grid(a), to_grid(b), to_grid(c)]))
    size = (X1 - X0, Y1 - Y0)
    alpha = cv2.warpAffine(im[..., 3], T, size, flags=cv2.INTER_LINEAR) > 127
    vol1 = not s['sheet'].startswith(('1950-', '1954-'))
    if vol1:
        foot = alpha
    else:
        hsv = cv2.cvtColor(im[..., :3], cv2.COLOR_BGR2HSV)
        sat, val = hsv[..., 1].astype(int), hsv[..., 2]
        paper = np.median(sat[(im[..., 3] > 0) & (sat < 80)])
        ink = (((val < 170) | (sat > paper + 35)) & (im[..., 3] > 0)).astype(np.uint8) * 255
        ink = (cv2.warpAffine(ink, T, size, flags=cv2.INTER_AREA) > 25).astype(np.uint8)
        pad = int(40 / RES)
        k = np.pad(ink, pad)
        k = cv2.morphologyEx(k, cv2.MORPH_CLOSE, disk(22))  # join blocks across streets
        k = cv2.morphologyEx(k, cv2.MORPH_OPEN, disk(7))    # drop lone lines
        n, lab, stat, _ = cv2.connectedComponentsWithStats(k)
        if n > 1:
            big = stat[1:, cv2.CC_STAT_AREA].max()
            keep = [j for j in range(1, n) if stat[j, cv2.CC_STAT_AREA] >= min(big, 5000 / RES ** 2)]
            k = np.isin(lab, keep).astype(np.uint8)
        k = cv2.dilate(k, disk(6))
        cnts, _ = cv2.findContours(k, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        cv2.drawContours(k, cnts, -1, 1, -1)
        foot = k[pad:-pad, pad:-pad].astype(bool) & alpha
    depth = cv2.distanceTransform(np.pad(foot.astype(np.uint8), 1), cv2.DIST_L2, 3)[1:-1, 1:-1] * RES
    coarse = np.hypot(*((b - a) / w)) > 0.3
    tier = 3 if vol1 else 1 if coarse else 2
    # Coloured buildings on this sheet. Ground near one beats another sheet's blank margin.
    hsv = cv2.cvtColor(im[..., :3], cv2.COLOR_BGR2HSV)
    sat = hsv[..., 1].astype(int)
    paper = np.median(sat[(im[..., 3] > 0) & (sat < 80)])
    colour = (((sat > paper + 35) | ((hsv[..., 0] > 85) & (hsv[..., 0] < 125) & (sat > 40))) &
              (hsv[..., 2] > 80) & (im[..., 3] > 0)).astype(np.uint8) * 255
    colour = (cv2.warpAffine(colour, T, size, flags=cv2.INTER_AREA) > 100).astype(np.uint8)
    colour = cv2.morphologyEx(colour, cv2.MORPH_OPEN, disk(1.4))
    solid = cv2.morphologyEx(np.pad(colour, 40), cv2.MORPH_CLOSE, disk(18))[40:-40, 40:-40]  # fill empty lots in a row
    # How close each spot is to this sheet's buildings (0-60 m), so seams fall halfway between two sheets' blocks.
    away = cv2.distanceTransform(1 - solid, cv2.DIST_L2, 5) * RES if solid.any() else np.full(solid.shape, 60.0)
    close = np.round(np.clip(60 - away, 0, 60))
    buildings.append(np.packbits(cv2.dilate(colour, disk(1.4)).astype(bool) & alpha))
    score = np.where(foot, (100 if vol1 else 0) * 100000 + close * 1000 + tier * 100 + depth / 10, 0).astype(np.float32)
    win = score > best[Y0:Y1, X0:X1]
    best[Y0:Y1, X0:X1][win] = score[win]
    owner[Y0:Y1, X0:X1][win] = i
    sheets.append((T, (X0, Y0, X1, Y1), w, h, np.packbits(alpha), alpha.shape, depth.max()))

# Empty lots and yards inside the mapped area are not margins: give them back.
union = np.pad((owner >= 0).astype(np.uint8), 100)
union = cv2.morphologyEx(union, cv2.MORPH_CLOSE, disk(45))
cnts, _ = cv2.findContours(union, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
cv2.drawContours(union, cnts, -1, 1, -1)
union = union[100:-100, 100:-100].astype(bool)
for i, (T, (X0, Y0, X1, Y1), w, h, bits, shape, _) in enumerate(sheets):
    alpha = np.unpackbits(bits, count=shape[0] * shape[1]).reshape(shape).astype(bool)
    own = owner[Y0:Y1, X0:X1]
    own[alpha & (own < 0) & union[Y0:Y1, X0:X1]] = i

# Never cut through a building: whoever holds most of it gets all of it.
taken = np.zeros((H, W), bool)
for i, (T, (X0, Y0, X1, Y1), w, h, bits, shape, _) in enumerate(sheets):
    b = np.unpackbits(buildings[i], count=shape[0] * shape[1]).reshape(shape).astype(np.uint8)
    n, lab, stat, _ = cv2.connectedComponentsWithStats(b)
    own = owner[Y0:Y1, X0:X1]
    held = np.bincount(lab[own == i], minlength=n)
    keep = (held > 0.5 * stat[:, cv2.CC_STAT_AREA]) & (stat[:, cv2.CC_STAT_AREA] * RES ** 2 < 4000)
    keep[0] = False
    give = keep[lab] & ~taken[Y0:Y1, X0:X1]
    own[give] = i
    taken[Y0:Y1, X0:X1] |= give

os.makedirs(repo + '/views', exist_ok=True)
for i, s in enumerate(M):
    T, (X0, Y0, X1, Y1), w, h = sheets[i][:4]
    im = cv2.imread(f"{repo}/{s['file']}", cv2.IMREAD_UNCHANGED)
    if im.shape[2] == 3:
        im = cv2.cvtColor(im, cv2.COLOR_BGR2BGRA)
    mine = (owner[Y0:Y1, X0:X1] == i).astype(np.uint8) * 255
    mine = cv2.dilate(mine, np.ones((3, 3), np.uint8))  # no hairline gaps at seams
    mask = cv2.warpAffine(mine, T, (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
    im[..., 3] = np.minimum(im[..., 3], np.where(mask > 127, 255, 0).astype(np.uint8))
    s['view'] = f"views/{s['sheet']}.webp"
    cv2.imwrite(f"{repo}/{s['view']}", im, [cv2.IMWRITE_WEBP_QUALITY, 72])
    small = cv2.resize(im, None, fx=360 / max(w, h), fy=360 / max(w, h), interpolation=cv2.INTER_AREA)
    cv2.imwrite(f"{repo}/{s['thumb']}", small, [cv2.IMWRITE_WEBP_QUALITY, 70])
    print(s['sheet'], round(100 * float((im[..., 3] > 0).mean())), end='; ')
json.dump(M, open(repo + '/data/manifest.json', 'w'))
