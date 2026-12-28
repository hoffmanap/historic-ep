"""Place 1930 census addresses on the atlas.

Usage: python scripts/build_1930.py <ElPasoTX_1930.csv> <repo folder>
Writes address, household count and person count only:
  data/census1930_points.json  counts for the hand-placed points, matched on address text
  data/census1930.geojson      the other census addresses, placed in this order:
      1. between two hand-placed points on the same street side and hundred block,
         spaced by house number ("between": true);
      2. otherwise at the census file's own coordinates, on the 1950-volume sheets and sheets marked "census" in the manifest.
The person-level input file must not be committed. Needs pandas, numpy, Pillow.
Run again after adding sheets or points.
"""
import json, math, re, sys
import numpy as np, pandas as pd
from PIL import Image

TYPES = {'st', 'street', 'ave', 'av', 'avenue', 'blvd', 'rd', 'road', 'dr', 'drive', 'pl', 'place', 'way', 'ct', 'court'}
DIRS = {'n': 'n', 's': 's', 'e': 'e', 'w': 'w', 'north': 'n', 'south': 's', 'east': 'e', 'west': 'w'}
MAX_GAP = 250  # metres between the two anchors used to space addresses


def key(text):
    """(house number, street, direction); None if there is no house number."""
    t = re.sub(r' El Paso, TX$', '', str(text).strip())
    m = re.match(r'(\d+)(\s+1/2)?\s+(.*)', t)
    if not m:
        return None
    words = re.sub(r'[^a-z0-9 ]', ' ', m[3].lower()).split()
    direction = ''
    if len(words) > 1 and words[0] in DIRS:
        direction, words = DIRS[words[0]], words[1:]
    if len(words) > 1 and words[-1] in TYPES:
        words = words[:-1]
    # A "1/2" address is its own unit and only matches another "1/2" address.
    return m[1] + ('h' if m[2] else ''), ''.join(words), direction


def merc(lat, lon):
    return np.array([np.radians(lon) * 6378137, np.log(np.tan(np.pi / 4 + np.radians(lat) / 2)) * 6378137])


def metres(a, b):
    return math.hypot((a[0] - b[0]) * 110900, (a[1] - b[1]) * 94600)


def interpolator(anchors):
    """anchors: [(address, lat, lon)]. Returns f(address) -> (lat, lon) or None."""
    groups, sides = {}, {}
    for address, lat, lon in anchors:
        k = key(address)
        if not k:
            continue
        n = int(k[0].rstrip('h'))
        groups.setdefault((k[1], n % 2, n // 100), []).append((n, k[2], lat, lon))
        sides.setdefault(k[1], set()).add(k[2])

    def place(address):
        k = key(address)
        if not k:
            return None
        n = int(k[0].rstrip('h'))
        found = groups.get((k[1], n % 2, n // 100), [])
        same = [g for g in found if g[1] == k[2]]
        if not same and len(sides.get(k[1], ())) == 1:
            same = [g for g in found if not g[1] or not k[2]]
        below = [g for g in same if g[0] <= n]
        above = [g for g in same if g[0] >= n]
        if not below or not above:
            return None  # never extrapolate past the last anchor
        lo, hi = max(below)[0], min(above)[0]
        p = np.mean([g[2:] for g in same if g[0] == lo], axis=0)
        q = np.mean([g[2:] for g in same if g[0] == hi], axis=0)
        if metres(p, q) > MAX_GAP:
            return None
        f = 0 if hi == lo else (n - lo) / (hi - lo)
        return tuple(p + (q - p) * f)

    return place


def main(src, repo):
    d = pd.read_csv(src, usecols=['full_add', 'lat', 'long', 'B_hh', 'histid'], low_memory=False)
    d = d.dropna(subset=['full_add'])
    a = d.groupby('full_add').agg(lat=('lat', 'median'), lon=('long', 'median'),
                                  households=('B_hh', 'nunique'), people=('histid', 'size')).reset_index()
    hand = json.load(open(repo + '/data/addresses.geojson'))['features']
    hand = [(f['properties']['address'], f['geometry']['coordinates'][1], f['geometry']['coordinates'][0]) for f in hand]

    # 1. Counts for the hand-placed points.
    census, sides = {}, {}
    for r in a.itertuples():
        k = key(r.full_add)
        if k:
            census.setdefault(k[:2], []).append((k[2], int(r.households), int(r.people), r.full_add))
    for address, _, _ in hand:
        k = key(address)
        if k:
            sides.setdefault(k[:2], set()).add(k[2])
    matched, used = {}, set()
    for address, _, _ in hand:
        k = key(address)
        if not k:
            continue
        found = census.get(k[:2], [])
        same = [c for c in found if c[0] == k[2]]
        loose = [c for c in found if not c[0] or not k[2]]
        # Without a direction, a number used on both sides of town could go to either: skip it.
        pick = same or (loose if len(sides[k[:2]]) == 1 else [])
        if len(pick) == 1:
            matched[address] = [pick[0][1], pick[0][2], 1 if same else 0]
            used.add(pick[0][3])
    json.dump(matched, open(repo + '/data/census1930_points.json', 'w'), separators=(',', ':'))

    # 2. Everything else.
    a = a[~a.full_add.isin(used)].reset_index(drop=True)
    place = interpolator(hand)
    spots = [place(x) for x in a.full_add]
    between = np.array([s is not None for s in spots])
    for i in np.flatnonzero(between):
        a.loc[i, ['lat', 'lon']] = spots[i]

    world = merc(a.lat.values, a.lon.values)
    on_sheet = np.zeros(len(a), bool)
    for s in json.load(open(repo + '/data/manifest.json')):
        if not (s['sheet'].startswith('1950-') or s.get('census')):
            continue
        alpha = np.array(Image.open(repo + '/' + s['file']).convert('RGBA'))[..., 3]
        h, w = alpha.shape
        o, b, c = (merc(*s[k]) for k in ('topleft', 'topright', 'bottomleft'))
        u, v = np.linalg.inv(np.array([b - o, c - o]).T) @ (world - o[:, None])
        inside = (u >= 0) & (u < 1) & (v >= 0) & (v < 1)
        inside[inside] = alpha[(v[inside] * h).astype(int), (u[inside] * w).astype(int)] > 0
        on_sheet |= inside

    features = []
    for r, b, keep in zip(a.itertuples(), between, on_sheet | between):
        if not keep:
            continue
        p = {'address': r.full_add.replace(' El Paso, TX', ''), 'households': int(r.households), 'people': int(r.people)}
        if b:
            p['between'] = True
        features.append({'type': 'Feature', 'properties': p,
                         'geometry': {'type': 'Point', 'coordinates': [round(r.lon, 6), round(r.lat, 6)]}})
    json.dump({'type': 'FeatureCollection', 'features': features},
              open(repo + '/data/census1930.geojson', 'w'), separators=(',', ':'))
    print(len(matched), 'hand points matched;', len(features), 'other addresses,', int(between.sum()), 'spaced between points')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
