"""Summarize 1930 census addresses that fall on the 1950-volume sheets.

Usage: python scripts/build_1930.py <ElPasoTX_1930.csv> <repo folder>
Writes data/census1930.geojson (1930 addresses on the 1950-volume sheets) and
data/census1930_points.json (counts for the hand-placed address points, matched
on house number, street and direction, so census coordinates are not used).
Both hold address, household count and person count only.
The person-level input file must not be committed. Needs pandas, numpy, Pillow.
Run again after adding sheets.
"""
import json, math, re, sys
import numpy as np, pandas as pd
from PIL import Image

src, repo = sys.argv[1], sys.argv[2]
d = pd.read_csv(src, usecols=['full_add', 'lat', 'long', 'B_hh', 'histid'], low_memory=False)
d = d.dropna(subset=['full_add'])
a = d.groupby('full_add').agg(lat=('lat', 'median'), lon=('long', 'median'),
                              households=('B_hh', 'nunique'), people=('histid', 'size')).dropna().reset_index()

def merc(lat, lon):
    return np.array([np.radians(lon) * 6378137, np.log(np.tan(np.pi / 4 + np.radians(lat) / 2)) * 6378137])

world = merc(a.lat.values, a.lon.values)
on_sheet = np.zeros(len(a), bool)
for s in json.load(open(repo + '/data/manifest.json')):
    if not s['sheet'].startswith('1950-'):
        continue
    alpha = np.array(Image.open(repo + '/' + s['file']).convert('RGBA'))[..., 3]
    h, w = alpha.shape
    o, b, c = (merc(*s[k]) for k in ('topleft', 'topright', 'bottomleft'))
    u, v = np.linalg.inv(np.array([b - o, c - o]).T) @ (world - o[:, None])
    inside = (u >= 0) & (u < 1) & (v >= 0) & (v < 1)
    inside[inside] = alpha[(v[inside] * h).astype(int), (u[inside] * w).astype(int)] > 0
    on_sheet |= inside

features = [{'type': 'Feature',
             'geometry': {'type': 'Point', 'coordinates': [round(r.lon, 6), round(r.lat, 6)]},
             'properties': {'address': r.full_add.replace(' El Paso, TX', ''),
                            'households': int(r.households), 'people': int(r.people)}}
            for r in a[on_sheet].itertuples()]
json.dump({'type': 'FeatureCollection', 'features': features},
          open(repo + '/data/census1930.geojson', 'w'), separators=(',', ':'))
print(len(features), 'addresses,', sum(f['properties']['households'] for f in features), 'households,',
      sum(f['properties']['people'] for f in features), 'people')

# Hand-placed points: join on the address text.
TYPES = {'st', 'street', 'ave', 'av', 'avenue', 'blvd', 'rd', 'road', 'dr', 'drive', 'pl', 'place', 'way', 'ct', 'court'}
DIRS = {'n': 'n', 's': 's', 'e': 'e', 'w': 'w', 'north': 'n', 'south': 's', 'east': 'e', 'west': 'w'}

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

census = {}
for full, households, people in d.groupby('full_add').agg(h=('B_hh', 'nunique'), n=('histid', 'size')).itertuples():
    k = key(full)
    if k:
        census.setdefault(k[:2], []).append((k[2], int(households), int(people)))

matched = {}
points = [f['properties']['address'] for f in json.load(open(repo + '/data/addresses.geojson'))['features']]
sides = {}
for address in points:
    k = key(address)
    if k:
        sides.setdefault(k[:2], set()).add(k[2])
for address in points:
    k = key(address)
    if not k:
        continue
    found = census.get(k[:2], [])
    same = [c for c in found if c[0] == k[2]]
    loose = [c for c in found if not c[0] or not k[2]]
    # Without a direction, a number used on both sides of town could go to either: skip it.
    pick = same or (loose if len(sides[k[:2]]) == 1 else [])
    if len(pick) == 1:
        # third value: 1 if the census entry and the point agree on N/S/E/W
        matched[address] = [pick[0][1], pick[0][2], 1 if same else 0]
json.dump(matched, open(repo + '/data/census1930_points.json', 'w'), separators=(',', ':'))
print(len(matched), 'hand-placed addresses matched,', sum(1 for v in matched.values() if not v[2]), 'without a direction on one side')
