"""Train only the small native event head. Never replace the v6 run or pointer."""
import json
import copy
import torch
import torch.nn.functional as F
from features import OUT, PROJECT, fingerprint, scenes, sha
from native_event import ACTIONS, BASE, CATALOG, CATALOG_PATH, EXTRA, VERSION, NativeEvent, history

DATA=PROJECT/'datasets/acting-feedback-r3f'
N_OLD=len(ACTIONS)-len(EXTRA)
torch.set_num_threads(4)
old_run=json.loads((BASE/'run.json').read_text())
assert sha(DATA/'features.pt')==old_run['features_sha256']
assert sha(DATA/'records.jsonl')==old_run['dataset']['artifacts']['records.jsonl']
assert sha(BASE/'event.pt')==old_run['models']['event']['sha256']
old=torch.load(DATA/'features.pt',map_location='cpu',weights_only=True)
rows=[json.loads(s) for s in (DATA/'records.jsonl').read_text(encoding='utf-8-sig').splitlines()]
features=torch.load(OUT/'features.pt',map_location='cpu',weights_only=True)
assert features['hashes']==fingerprint()
new=scenes()
assert not {r['text'] for r in rows}.intersection(r[2] for r in new)

def examples(split):
    ix=[i for i,r in enumerate(rows) if r['split']==split]
    batch={k:old[k][ix] for k in ('semantic','affect','history','actions','variants','values','weights','variant_weights')}
    batch['history']=F.pad(batch['history'],(0,len(EXTRA)))
    # Prior examples have no annotated secondary posture. Use a weak centred prior.
    batch['values']=F.pad(batch['values'],(0,2),value=.5)
    batch['new']=torch.zeros(len(ix),dtype=torch.bool)
    batch['weights']=batch['weights'].float()
    added={k:[] for k in batch}
    for i,(group,_,text,name,v,lean,shift,strength) in enumerate(new):
        if group!=split:continue
        # Pair active and settled histories for both the same action and a
        # different one. Otherwise any new ID becomes a shortcut for silence.
        other=[s for s in EXTRA if s!=name]
        prior=other[(i*3+v)%len(other)]
        past=name if name!='none' else EXTRA[i%len(EXTRA)]
        histories=[{},dict(last_action='nod',last_variant=1,age_ms=7500),
                   dict(last_action='explain',last_variant=0,age_ms=10500),
                   dict(last_action=past,last_variant=v,age_ms=1600,phase='hold'),
                   dict(last_action=past,last_variant=v,age_ms=12500),
                   dict(last_action=prior,last_variant=i%3,age_ms=900,phase='enter'),
                   dict(last_action=prior,last_variant=i%3,age_ms=5100)]
        for k,prev in enumerate(histories if split=='train' else histories[:1]):
            active=name!='none' and 'phase' not in prev
            # These are broad phrase-level timing annotations, not measured word times.
            fraction=.18 if name=='startle' else .46 if name in ('shy','scan') else .55
            val=[strength,(CATALOG[name]['default_hold_ms']-400)/3600,fraction/.95,(1+lean)/2,(1+shift)/2]
            added['semantic'].append(features['features'][i])
            added['affect'].append(features['affect'][i,k%3])
            for key,value in dict(history=history(prev),actions=ACTIONS.index(name) if active else 0,
                                  variants=v if active else 0,values=val if active else [0,0,0,.5,.5],
                                  weights=1.62 if active else 1.05,variant_weights=.65,new=True).items():
                added[key].append(torch.as_tensor(value))
    return {k:torch.cat((v,torch.stack(added[k]).to(v))) for k,v in batch.items()}

@torch.inference_mode()
def continuity(m,b,cutoff):
    ix=b['new'] & (b['actions']>0)
    y=b['actions'][ix]
    report={'count':len(y)}
    for key,age,phase in [('busy',1400,'hold'),('changed',5500,'idle'),('settled',12000,'idle')]:
        states=[]
        for j,idx in enumerate(y.tolist()):
            name=ACTIONS[idx]
            if key=='changed':
                others=[s for s in EXTRA if s!=name]
                name=others[j%len(others)]
            states.append(history(dict(last_action=name,last_variant=j%3,age_ms=age,phase=phase)))
        z=m(b['semantic'][ix],b['affect'][ix],torch.tensor(states))['action']
        prob,pred=z.softmax(-1).max(-1)
        pred[prob<cutoff]=0
        report[key]=int((pred==(0 if key=='busy' else y)).sum())
    return report

def raw(m,b,ix):
    return m(b['semantic'][ix],b['affect'][ix],b['history'][ix])

@torch.inference_mode()
def scores(m,b,cutoff):
    out=raw(m,b,slice(None))
    prob,pred=out['action'].softmax(-1).max(-1)
    pred[prob<cutoff]=0
    y=b['actions']
    def rate(x):return round(x.float().mean().item(),5)
    old_mask=~b['new']
    def f1(k):
        tp=((pred==k)&(y==k)&old_mask).sum()
        count=(((pred==k)&old_mask).sum()+((y==k)&old_mask).sum()).clamp_min(1)
        return 2*tp/count
    pos=y>0
    nm=b['new']&pos
    return dict(old_f1=rate(torch.stack([f1(i) for i in range(N_OLD)])),
                old_false_rate=rate(pred[old_mask & ~pos]!=0),new_hits=int((pred[nm]==y[nm]).sum()),
                new_positive=int(nm.sum()),new_false=int((pred[b['new']&~pos]!=0).sum()),
                new_negative=int((b['new']&~pos).sum()),
                intrusion=rate(pred[old_mask]>=N_OLD),
                anchor_error=rate(.95*(out['values'][old_mask&pos,2]-b['values'][old_mask&pos,2]).abs()),
                new_predictions=[ACTIONS[i] for i in pred[b['new']].tolist()])

def fit(seed,train,val):
    torch.manual_seed(seed)
    m=NativeEvent()
    m.warm_start()
    optim=torch.optim.AdamW(m.parameters(),lr=.00025,weight_decay=.025)
    counts=torch.bincount(train['actions'],minlength=len(ACTIONS)).clamp_min(1).float()
    weight=(len(train['actions'])/counts)**.55
    weight/=weight.mean()
    best=(-float('inf'),None,None)
    for step in range(1,1001):
        m.train()
        ix=torch.randint(len(train['actions']),(192,))
        out=raw(m,train,ix)
        y=train['actions'][ix]
        active=y>0
        w=train['weights'][ix]
        loss=(F.cross_entropy(out['action'],y,weight=weight,reduction='none',label_smoothing=.02)*w).sum()/w.sum()
        vw=w[active]*train['variant_weights'][ix][active]
        loss+=.45*(F.cross_entropy(out['variant'][active],train['variants'][ix][active],reduction='none')*vw).sum()/vw.sum()
        diff=F.smooth_l1_loss(out['values'][active],train['values'][ix][active],reduction='none')
        loss+=(diff[:,:3]*w[active,None]).sum()/w[active].sum()
        pw=w[active]*torch.where(train['new'][ix][active],1.,.12)
        loss+=1.5*(diff[:,3:]*pw[:,None]).sum()/pw.sum()
        optim.zero_grad()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(m.parameters(),2)
        optim.step()
        if step%200:continue
        m.eval()
        for threshold in (.45,.5,.55,.6,.65,.7):
            a=scores(m,val,threshold)
            h=continuity(m,val,threshold)
            a['history']=h
            grade=a['old_f1']+.25*a['new_hits']/a['new_positive']-.5*a['old_false_rate']-.1*a['anchor_error']-.024*a['new_false']-a['intrusion']
            grade+=.05*(h['busy']+h['changed']+h['settled'])/h['count']
            # Prefer checkpoints below 3% false activations on neutral validation lines.
            grade-=max(0.,a['old_false_rate']-.03)*8
            if grade>best[0]:
                best=(grade,copy.deepcopy(m.state_dict()),dict(seed=seed,step=step,threshold=threshold,validation=a))
    print('validation',best[2])
    return best

if __name__=='__main__':
    train,val=examples('train'),examples('validation')
    _,params,report=max((fit(seed,train,val) for seed in (7137,42,24041)),key=lambda item:item[0])
    m=NativeEvent()
    m.load_state_dict(params)
    test=examples('test')
    report['test']=scores(m.eval(),test,report['threshold'])
    report['test']['history']=continuity(m,test,report['threshold'])
    report.update(version=VERSION,baseline=sha(BASE/'run.json'),catalog=sha(CATALOG_PATH),actions=ACTIONS,
                  sources=fingerprint(),parameters=sum(p.numel() for p in m.parameters()))
    torch.save({**report,'state_dict':params},OUT/'event.tmp')
    (OUT/'event.tmp').replace(OUT/'event.pt')
    (OUT/'evaluation.json').write_text(json.dumps(report,indent=2)+'\n')
    print('complete',report['test'])
