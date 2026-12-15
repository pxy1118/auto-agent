"""Prepare the new dialogue examples with the frozen encoder and real classifier."""
from pathlib import Path
import hashlib
import sys
import os
import torch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
PROJECT = Path(os.getenv('AUTO_AGENT_NATIVE_PROJECT', ROOT.parent / 'auto-live2d')).resolve()
sys.path.insert(0,str(PROJECT/'latent'))
OUT = ROOT/'models/acting-native'

def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def scenes():
    out=[]
    for line in (HERE/'scenes.txt').read_text(encoding='utf8').splitlines():
        if not line.strip() or line.startswith('#'): continue
        name,v,lean,shift,intensity,utterances=line.split(' ',5)
        pairs=utterances.split('|')
        assert len(pairs)==8
        for i,pair in enumerate(pairs):
            context,text=pair.split('/')
            split='train' if i<6 else 'validation' if i==6 else 'test'
            out.append((split,context,text,name,int(v),float(lean),float(shift),float(intensity)))
    assert len({r[2] for r in out})==len(out)
    return out

def fingerprint():
    return [sha(path) for path in (HERE/'scenes.txt',HERE/'features.py',PROJECT/'latent/encoder-source.json',
                                    PROJECT/'latent/emotion-source.json',PROJECT/'contracts/emotion-config.json')]

def prepare():
    from encoder import SemanticEncoder
    from emotion import EmotionClassifier,emotion_spans,emotion_inputs,build_timeline
    from emotion_curve import CurveSimulator
    from emotion_config import THRESHOLDS,LABELS,build_affect_vector
    rows=scenes()
    print('new lines',len(rows))
    enc=SemanticEncoder('cpu')
    sem=[]
    for i,(_,context,text,*_) in enumerate(rows):
        feat,mask,_=enc.encode(text,context,'natural')
        sem.append(feat[~mask].mean(0))
        if i%30==0:print('semantic',i)
    del enc
    classifier=EmotionClassifier(device='cpu')
    affect=[]
    for _,context,text,*_ in rows:
        spans=emotion_spans(text)
        win=emotion_inputs(text,spans,context)
        timeline=build_timeline(text,spans,win,classifier.classify_many(win),THRESHOLDS)
        sim=CurveSimulator(timeline,len(text)*225,THRESHOLDS)
        times=[]
        for ms in [50,180,400]:
            sim.advance_to(ms)
            s=sim.sample()
            times.append(build_affect_vector(dict(zip(LABELS,s['response'])),dict(zip(LABELS,s['mood'])),
                                             s['tension'],s['vad'],s['intensity'],'natural'))
        affect.append(times)
    OUT.mkdir(parents=True,exist_ok=True)
    torch.save({'features':torch.stack(sem),'affect':torch.tensor(affect),'hashes':fingerprint()},OUT/'features.pt')
    print('features ready')

if __name__=='__main__':
    torch.set_num_threads(5)
    prepare()
