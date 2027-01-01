"""Give every spot on the map to one sheet, so overlapping pages never draw over each other.

Run from the repo root: python3 scripts/clip_sheets.py
Writes a "clip" outline (percent of the sheet image) into data/manifest.json; the images are not changed.
Where pages overlap, the spot goes to the page whose drawing reaches furthest past it; blank margins lose
to drawing. Rerun after adding or georeferencing sheets.
"""
import json, math
import numpy as np, cv2

R = 6378137.0
merc = lambda lat, lon: np.array((math.radians(lon) * R, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * R))
STEP = 1.5
disk = lambda m: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * round(m / 1.3) + 1,) * 2)

S = json.load(open('data/manifest.json'))
geo = []
for s in S:
    tl, tr, bl = (merc(*s[k]) for k in ('topleft', 'topright', 'bottomleft'))
    geo.append((tl, tr, bl, tr + bl - tl))
allc = np.array([c for g in geo for c in g])
x0, y1 = allc[:, 0].min() - 10, allc[:, 1].max() + 10
W = int((allc[:, 0].max() + 10 - x0) / STEP) + 1
H = int((y1 - allc[:, 1].min() + 10) / STEP) + 1
best = np.zeros((H, W), np.float32)
owner = np.full((H, W), -1, np.int16)
info = []
for i, (s, g) in enumerate(zip(S, geo)):
    im = cv2.imread(s['file'], cv2.IMREAD_UNCHANGED)
    if im.shape[2] < 4:
        im = cv2.cvtColor(im, cv2.COLOR_BGR2BGRA)
    h, w = im.shape[:2]
    low, high, alpha = im[..., :3].min(2), im[..., :3].max(2), im[..., 3]
    paper = np.percentile(low[alpha > 0], 90)
    ink = (((low < paper - 55) | (high.astype(int) - low > 45)) & (alpha > 200)).astype(np.float32)
    pts = np.float32([[(c[0] - x0) / STEP, (y1 - c[1]) / STEP] for c in g])
    bx, by = np.maximum(pts.min(0).astype(int) - 2, 0)
    ex, ey = np.minimum(pts.max(0).astype(int) + 3, (W, H))
    win = (int(ex - bx), int(ey - by))
    A = cv2.getAffineTransform(np.float32([[0, 0], [w, 0], [0, h]]), np.float32(pts[:3] - (bx, by)))
    k = min(1.0, math.hypot(*A[:, 0]) * 2)            # shrink first so thin lines survive
    size = (round(w * k), round(h * k))
    A2 = cv2.getAffineTransform(np.float32([[0, 0], [size[0], 0], [0, size[1]]]), np.float32(pts[:3] - (bx, by)))
    foot = cv2.warpAffine(cv2.resize(alpha, size, interpolation=cv2.INTER_NEAREST), A2, win, flags=cv2.INTER_NEAREST) > 128
    mark = (cv2.warpAffine(cv2.resize(ink, size, interpolation=cv2.INTER_AREA), A2, win) > .08).astype(np.uint8)
    pad = 40
    mark = cv2.copyMakeBorder(mark, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)
    mark = cv2.morphologyEx(mark, cv2.MORPH_CLOSE, disk(36))       # bridge streets and empty lots
    mark = cv2.morphologyEx(mark, cv2.MORPH_OPEN, disk(15))        # drop margin text and neat lines
    solid = np.zeros_like(mark)
    cv2.drawContours(solid, cv2.findContours(mark, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0], -1, 1, -1)
    solid = solid[pad:-pad, pad:-pad]
    solid[~foot] = 0
    depth = lambda m: cv2.distanceTransform(cv2.copyMakeBorder(m.astype(np.uint8), 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=0), cv2.DIST_L2, 5)[1:-1, 1:-1] * STEP
    bonus = 0 if s['sheet'].startswith('19') else 12            # the 1948 pages win near-ties
    score = np.where(solid > 0, 10000 + depth(solid) + bonus, np.where(foot, 1 + depth(foot), 0)).astype(np.float32)
    view = best[by:ey, bx:ex]
    win_here = score > view
    view[win_here] = score[win_here]
    owner[by:ey, bx:ex][win_here] = i
    info.append((w, h, bx, by, ex, ey, pts, foot))

clipped = 0
for i, (s, (w, h, bx, by, ex, ey, pts, foot)) in enumerate(zip(S, info)):
    s.pop('clip', None)
    mine = (owner[by:ey, bx:ex] == i).astype(np.uint8)
    if (foot & (mine == 0)).sum() < 30:
        continue
    mine = cv2.dilate(mine, np.ones((3, 3), np.uint8))             # a sliver of overlap hides hairline seams
    mine = cv2.copyMakeBorder(mine, 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=0)
    big = cv2.resize(mine * 255, None, fx=4, fy=4, interpolation=cv2.INTER_LINEAR)
    contours = cv2.findContours((big > 127).astype(np.uint8), cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[0]
    inv = cv2.invertAffineTransform(cv2.getAffineTransform(np.float32(pts[:3]), np.float32([[0, 0], [100, 0], [0, 100]])))
    inv = cv2.invertAffineTransform(inv)
    rings = []
    for c in contours:
        if cv2.contourArea(c) < 16 * 20:
            continue
        p = cv2.approxPolyDP(c, 4, True)[:, 0].astype(np.float32)
        p = (p + .5) / 4 - .5 - 1 + (bx, by)
        q = cv2.transform(np.float32([p]), inv)[0]
        rings.append([[round(float(a), 2), round(float(b), 2)] for a, b in q])
    s['clip'] = rings
    clipped += 1
json.dump(S, open('data/manifest.json', 'w'), separators=(', ', ': '))
print(len(S), 'sheets,', clipped, 'clipped,', sum(len(r) for s in S for r in s.get('clip', [])), 'points')
