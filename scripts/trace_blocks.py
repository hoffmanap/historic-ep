"""Trace city blocks from the georeferenced Sanborn sheets into data/blocks.geojson.

Run from the repo root: python3 scripts/trace_blocks.py [preview.png]
All sheets are painted onto one Web Mercator grid as "ink or not". Gaps narrower than an
alley are closed, thin things (street names, rail lines) are opened away, and every shape
left that holds address points becomes a block. The 1948 sheets win where they overlap.
"""
import json, math, sys
import numpy as np, cv2

R = 6378137.0
merc = lambda lat, lon: (math.radians(lon) * R, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * R)
unmerc = lambda x, y: (math.degrees(x / R), math.degrees(2 * math.atan(math.exp(y / R)) - math.pi / 2))
K = math.cos(math.radians(31.765))           # ground metres per Mercator metre
STEP = 0.6 / K                               # grid cell: 0.6 m on the ground
SIMPLIFY = 2.0                               # metres
disk = lambda m: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * round(m / 1.2) + 1,) * 2)

manifest = json.load(open('data/manifest.json'))
features = json.load(open('data/addresses.geojson'))['features']
npts = len(features)                         # address points first, then the census locations
census = [a for y in (1900, 1910, 1920, 1930, 1940) for a in json.load(open('data/census_%d.json' % y))['addresses']]
pts = np.array([merc(f['geometry']['coordinates'][1], f['geometry']['coordinates'][0]) for f in features]
               + [merc(a[1], a[2]) for a in {(a[1], a[2]): a for a in census}.values()])

sheets = []
for s in manifest:
    tl, tr, bl = (np.array(merc(*s[k])) for k in ('topleft', 'topright', 'bottomleft'))
    corners = np.array([tl, tr, bl, tr + bl - tl])
    lo, hi = corners.min(0), corners.max(0)
    if ((pts >= lo) & (pts <= hi)).all(1).any():
        sheets.append((s, tl, tr, bl, lo, hi))
x0 = min(s[4][0] for s in sheets) - 20
y1 = max(s[5][1] for s in sheets) + 20
W = int((max(s[5][0] for s in sheets) + 20 - x0) / STEP) + 1
H = int((y1 - (min(s[4][1] for s in sheets) - 20)) / STEP) + 1
blocks = np.zeros((H, W), np.uint8)
traced = json.load(open('scripts/hand_blocks.json'))   # sheet -> block outlines in sheet image pixels
covered = np.zeros((H, W), np.uint8)
px = lambda p: ((p[..., 0] - x0) / STEP, (y1 - p[..., 1]) / STEP)
PAD = 40

# Each sheet is traced on its own, so a smudge on one cannot weld blocks on another.
# Sheets with lot shading first, then the hand-marked ones; within each, 1948 before later volumes.
for s, tl, tr, bl, lo, hi in sorted(sheets, key=lambda s: (s[0]['sheet'] in traced, s[0]['sheet'].startswith('19'))):
    im = cv2.imread(s['file'], cv2.IMREAD_UNCHANGED)
    if im.ndim < 3 or im.shape[2] < 4:
        im = cv2.cvtColor(im, cv2.COLOR_BGR2BGRA)
    h, w = im.shape[:2]
    bgr, alpha = im[..., :3], im[..., 3]
    low, high = bgr.min(2), bgr.max(2)
    paper = np.percentile(low[alpha > 0], 97)
    colour = high.astype(int) - low > 40
    shaded = (((low < paper - 35) | colour) & (alpha > 0)).sum() > 0.7 * (alpha > 0).sum()
    hand = traced.get(s['sheet'])
    # Shaded sheets: only the solid lot grey counts, not speckle left in the streets. Line drawings: any ink.
    mark = (((low < paper - (60 if shaded else 45)) | colour) & (alpha > 200)).astype(np.uint8) * 255
    if paper < 215:                          # no white left on the sheet: streets are cut out, what remains is block
        shaded, mark = True, (alpha > 200).astype(np.uint8) * 255

    bx, by = (int(min(px(c)[i] for c in (tl, tr, bl, tr + bl - tl))) - PAD for i in (0, 1))
    ex, ey = (int(max(px(c)[i] for c in (tl, tr, bl, tr + bl - tl))) + PAD for i in (0, 1))
    bx, by, ex, ey = max(bx, 0), max(by, 0), min(ex, W), min(ey, H)
    dst = np.float32([[px(c)[0] - bx, px(c)[1] - by] for c in (tl, tr, bl)])
    A = cv2.getAffineTransform(np.float32([[0, 0], [w, 0], [0, h]]), dst)
    scale = math.hypot(*A[:, 0])             # grid cells per source pixel
    seen = alpha
    if scale < 1:                            # average before shrinking so thin lines survive
        size = (max(1, round(w * scale)), max(1, round(h * scale)))
        mark = cv2.resize(mark, size, interpolation=cv2.INTER_AREA)
        seen = cv2.resize(alpha, size, interpolation=cv2.INTER_NEAREST)
        A = cv2.getAffineTransform(np.float32([[0, 0], [size[0], 0], [0, size[1]]]), dst)
    win = (ex - bx, ey - by)
    ink = (cv2.warpAffine(mark, A, win, flags=cv2.INTER_LINEAR) > (110 if shaded else 30)).astype(np.uint8) * 255
    there = cv2.warpAffine(seen, A, win, flags=cv2.INTER_NEAREST) > 0

    if hand or not shaded:                   # line drawings have no lot shading: outlines marked by eye
        ink = np.zeros_like(ink)
        full = cv2.getAffineTransform(np.float32([[0, 0], [w, 0], [0, h]]), dst)
        for ring in hand or []:
            cv2.fillPoly(ink, [np.int32(cv2.transform(np.float32([ring]), full)[0])], 255)
    else:
        ink = cv2.morphologyEx(ink, cv2.MORPH_OPEN, disk(3.0))
        ink = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, disk(7.2))       # alleys
        contours, tree = cv2.findContours(ink, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
        for i, c in enumerate(contours):                               # fill small holes, never a whole street
            if tree[0][i][3] >= 0 and cv2.contourArea(c) * 0.36 < 2500:
                cv2.drawContours(ink, [c], -1, 255, -1)
        ink = cv2.morphologyEx(ink, cv2.MORPH_OPEN, disk(12.0))        # cut thin bridges
    if not shaded and not hand:              # a line drawing nobody has marked claims no ground
        continue
    view = blocks[by:ey, bx:ex]
    free = covered[by:ey, bx:ex] == 0
    if s['sheet'].startswith('1954-') and hand:   # outlines marked by eye: a neighbour's blank margin must not erase them
        free = free | (view == 0)
    view[(ink > 0) & free] = 255
    # A sheet owns its streets too (they are often transparent), or a neighbour's offset blocks spill into them.
    own = cv2.morphologyEx(there.astype(np.uint8) * 255, cv2.MORPH_CLOSE, disk(36.0))
    covered[by:ey, bx:ex][own > 0] = 255

filled = cv2.morphologyEx(blocks, cv2.MORPH_OPEN, disk(9.0))
contours, _ = cv2.findContours(filled, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

grid = np.stack(px(pts), 1)
out = []
for c in contours:
    area = cv2.contourArea(c) * 0.36         # square metres
    if area < 600:
        continue
    x, y, w, h = cv2.boundingRect(c)
    near = grid[(grid[:, 0] >= x - 10) & (grid[:, 0] <= x + w + 10) & (grid[:, 1] >= y - 10) & (grid[:, 1] <= y + h + 10)]
    n = sum(cv2.pointPolygonTest(c, (float(a), float(b)), True) > -8 for a, b in near)
    if n < 2:
        continue
    one = np.zeros((h + 60, w + 60), np.uint8)       # close narrow notches, one block at a time so none merge
    cv2.drawContours(one, [c - (x - 30, y - 30)], -1, 255, -1)
    one = cv2.morphologyEx(one, cv2.MORPH_CLOSE, disk(14.0))
    c = max(cv2.findContours(one, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0], key=cv2.contourArea) + (x - 30, y - 30)
    ring = cv2.approxPolyDP(c, SIMPLIFY / 0.6, True)[:, 0]
    if len(ring) < 3:
        continue
    ll = [[round(v, 6) for v in unmerc(x0 + a * STEP, y1 - b * STEP)] for a, b in ring]
    out.append({'type': 'Feature', 'properties': {'area': round(area), 'points': int(n)},
                'geometry': {'type': 'Polygon', 'coordinates': [ll + ll[:1]]}})
# Blocks marked by eye where tracing came out distorted (lon/lat rings). They replace any traced shape on the same ground.
to_grid = lambda ring: np.int32(np.stack(px(np.array([merc(b, a) for a, b in ring])), 1))
drawn = json.load(open('scripts/drawn_blocks.json'))
drawn = [r if r[0] == r[-1] else r + r[:1] for r in drawn]   # the page and the area both expect closed rings
mine = np.zeros((H, W), np.uint8)
for ring in drawn:
    cv2.fillPoly(mine, [to_grid(ring)], 255)
def replaced(f):
    m = np.zeros((H, W), np.uint8)
    cv2.fillPoly(m, [to_grid(f['geometry']['coordinates'][0])], 1)
    return mine[m > 0].mean() > 255 * 0.2
out = [f for f in out if not replaced(f)]
for ring in drawn:
    c = to_grid(ring[:-1])
    n = int(sum(cv2.pointPolygonTest(c, (float(a), float(b)), True) > -8 for a, b in grid))
    if n:
        out.append({'type': 'Feature', 'properties': {'area': round(cv2.contourArea(c) * 0.36), 'points': n},
                    'geometry': {'type': 'Polygon', 'coordinates': [ring]}})
json.dump({'type': 'FeatureCollection', 'features': out}, open('data/blocks.geojson', 'w'), separators=(',', ':'))

inside = np.zeros(len(pts), bool)
for f in out:
    ring = np.float32([[*px(np.array(merc(b, a)))] for a, b in f['geometry']['coordinates'][0]])
    for i in np.flatnonzero(~inside):
        if cv2.pointPolygonTest(ring, (float(grid[i, 0]), float(grid[i, 1])), True) > -8:
            inside[i] = True
areas = sorted(f['properties']['area'] for f in out)
print(len(out), 'blocks;', inside[:npts].sum(), 'of', npts, 'address points and', inside[npts:].sum(), 'of', len(pts) - npts, 'census locations in a block; area median', areas[len(areas) // 2], 'largest', areas[-6:])
if len(sys.argv) > 1:
    pre = cv2.cvtColor(255 - blocks // 5, cv2.COLOR_GRAY2BGR)
    for f in out:
        ring = np.int32([[*px(np.array(merc(b, a)))] for a, b in f['geometry']['coordinates'][0]])
        cv2.polylines(pre, [ring], True, (200, 60, 0), 3)
    for i, (a, b) in enumerate(grid):
        cv2.circle(pre, (int(a), int(b)), 2, (0, 150, 0) if inside[i] else (0, 0, 255), -1)
    cv2.imwrite(sys.argv[1], pre)
    print('grid', W, H)
