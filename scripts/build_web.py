"""Run from the Sanborn folder:  python build_web.py <output repo folder>
Makes web copies of every sheet that has a .pgwx world file (EPSG:3857) and
exports the address point shapefile to GeoJSON."""
import glob,os,sys,json,math,struct,time
from PIL import Image
Image.MAX_IMAGE_PIXELS=None
out=sys.argv[1]
def ll(x,y): return [round(math.degrees(2*math.atan(math.exp(y/6378137))-math.pi/2),7), round(math.degrees(x/6378137),7)]

B='GIS Address Point File/Sanborn Address Point File'
d=open(B+'.dbf','rb').read(); s=open(B+'.shp','rb').read()
n,hl,rl=struct.unpack('<IHH',d[4:12]); F=[];i=32
while d[i]!=13:
    F.append((d[i:i+11].split(b'\0')[0].decode(),d[i+16]));i+=32
feats=[];off=100;k=0
while off<len(s):
    L=struct.unpack('>i',s[off+4:off+8])[0]*2; c=s[off+8:off+8+L]; off+=8+L
    r=d[hl+k*rl:hl+(k+1)*rl]; k+=1; p=1; row={}
    for nm,l in F: row[nm]=r[p:p+l].decode('utf8','replace').strip(); p+=l
    if r[:1]==b'*' or struct.unpack('<i',c[:4])[0]!=1: continue
    lat,lon=ll(*struct.unpack('<2d',c[4:20]))
    feats.append({'type':'Feature','geometry':{'type':'Point','coordinates':[lon,lat]},'properties':{'address':row['Address'],'use':row['Descrip']}})
# Keep points made with the anchor tool: they are not in the shapefile.
gj=out+'/data/addresses.geojson'
if os.path.exists(gj):
    prev=json.load(open(gj))['features']
    # Edits made in the tool (moved, renamed, new use) win over the shapefile.
    edited={f['properties'].get('was',f['properties']['address']).lower():f for f in prev
            if not f['properties'].get('added') and (f['properties'].get('edited') or f['properties'].get('moved'))}
    feats=[edited.get(f['properties']['address'].lower(),f) for f in feats]
    have={f['properties']['address'].lower() for f in feats}
    feats+=[f for f in json.load(open(gj))['features'] if f['properties'].get('added') and f['properties']['address'].lower() not in have]
json.dump({'type':'FeatureCollection','features':feats},open(gj,'w'))

for d_ in ('sheets','thumbs','data'): os.makedirs(f'{out}/{d_}',exist_ok=True)
mf=out+'/data/manifest.json'
old={e['sheet']:e for e in json.load(open(mf))} if os.path.exists(mf) else {}
t0=time.time(); skipped=[]; left=0
for f in sorted(glob.glob('1948 Fixed Images/*.png')):
    name=os.path.basename(f)[:-4]; wf=f[:-3]+'pgwx'
    if not os.path.exists(wf): skipped.append(name); continue
    full,th=f'sheets/{name}.webp',f'thumbs/{name}.webp'
    need=not (os.path.exists(f'{out}/{full}') and os.path.exists(f'{out}/{th}'))
    if need and time.time()-t0>130: left+=1; continue
    A,D,B_,E,C,Fy=map(float,open(wf).read().split())
    im=Image.open(f); w,h=im.size
    pt=lambda col,row: ll(A*col+B_*row+C, D*col+E*row+Fy)
    if need:
        im=im.convert('RGBA'); im.thumbnail((1800,1800),Image.LANCZOS); im.save(f'{out}/{full}',quality=75)
        im.thumbnail((360,360),Image.LANCZOS); im.save(f'{out}/{th}',quality=70)
    old[name]={'sheet':name,'file':full,'thumb':th,'topleft':pt(-.5,-.5),'topright':pt(w-.5,-.5),'bottomleft':pt(-.5,h-.5)}
key=lambda e:(int(''.join(c for c in e['sheet'] if c.isdigit()) or 0),e['sheet'])
json.dump(sorted(old.values(),key=key),open(mf,'w'))
print('points',len(feats),'sheets',len(old),'left (run again)',left,'no world file',skipped)
