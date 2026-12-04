"""Opt-in concurrent compilation measurement; never run by unit-test discovery.

Run on an otherwise idle worker as root to read RAPL counters. Firmware retains
all thermal control. Records sensor proxies, not acoustic measurements.
"""
import os,time,json,glob,subprocess,concurrent.futures,tempfile
from pathlib import Path

def snapshot():
 s=list(map(int,Path('/proc/stat').read_text().splitlines()[0].split()[1:])); sensors={}
 for p in glob.glob('/sys/class/hwmon/hwmon*/*_input'):
  if any(x in Path(p).name for x in ['temp','fan','power']):
   try:sensors[p]=int(Path(p).read_text())
   except:pass
 energy={}
 for p in glob.glob('/sys/class/powercap/*/energy_uj'):
  try:energy[p]=int(Path(p).read_text())
  except:pass
 return dict(t=time.monotonic(),cpu=s,sensors=sensors,energy=energy)

def phase(name,seconds,work=False):
 a=snapshot(); samples=[]; jobs=0
 with tempfile.TemporaryDirectory(prefix='quiet-bench-') as d:
  src=Path(d)/'unit.c'; src.write_text('\n'.join(f'unsigned long f{i}(unsigned long x){{for(int j=0;j<64;j++) x=(x*1664525+1013904223)^(x>>13);return x;}}' for i in range(350)))
  def compile_one(i):
   subprocess.run(['cc','-O2','-c',str(src),'-o',f'{d}/{i}.o'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  end=time.monotonic()+seconds
  if work:
   with concurrent.futures.ThreadPoolExecutor(max_workers=min(os.cpu_count(),16)) as pool:
    pending={pool.submit(compile_one,i):i for i in range(min(os.cpu_count(),16))}
    while pending:
     done,_=concurrent.futures.wait(pending,timeout=1,return_when=concurrent.futures.FIRST_COMPLETED)
     samples.append(snapshot())
     for f in done:
      i=pending.pop(f);f.result();jobs+=1
      if time.monotonic()<end:pending[pool.submit(compile_one,i)]=i
  else:
   while time.monotonic()<end:time.sleep(1);samples.append(snapshot())
 b=snapshot();delta=[y-x for x,y in zip(a['cpu'],b['cpu'])];dt=b['t']-a['t']
 print(json.dumps(dict(phase=name,seconds=dt,cpu_busy_pct=100*(1-(delta[3]+delta[4])/sum(delta[:8])),compile_units=jobs,units_per_second=jobs/dt,first=a,last=b,sensor_max={p:max(s['sensors'].get(p,0) for s in samples) for p in a['sensors']},sensor_mean={p:sum(s['sensors'].get(p,0) for s in samples)/len(samples) for p in a['sensors']},watts={p:(b['energy'][p]-v)/dt/1e6 for p,v in a['energy'].items() if p in b['energy'] and b['energy'][p]>=v})),flush=True)
phase('idle',20);phase('compile',40,True);phase('recovery',30)
