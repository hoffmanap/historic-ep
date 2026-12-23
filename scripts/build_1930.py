"""Summarize 1930 census addresses that fall on the 1950-volume sheets.

Usage: python scripts/build_1930.py <ElPasoTX_1930.csv> <repo folder>
Writes data/census1930.geojson: address, household count and person count only.
The person-level input file must not be committed. Needs pandas, numpy, Pillow.
Run again after adding sheets.
"""
import json, math, sys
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
