"""Offline v6 event-head diagnostics. Uses frozen, hash-checked local features on CPU.
No writes to the model, data, checkpoint pointer or training split. No test tuning.
Run with the Auto Live2D latent environment and pass its project root as argv[1].
"""
import hashlib
import json
from pathlib import Path
import sys

import torch

project = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(project / 'latent'))
from emotion_event import load_event
from emotion_config import STYLES

torch.set_num_threads(3)
folder = project / 'experiments/vtuber-v6-acting-feedback-r3-final'
dataset = project / 'datasets/acting-feedback-r3f'
run = json.loads((folder / 'run.json').read_text(encoding='utf8'))
spec = run['models']['event']
for path, sha in [(folder/'event.pt', spec['sha256']),
                  (dataset/'features.pt', run['features_sha256']),
                  (dataset/'records.jsonl', run['dataset']['artifacts']['records.jsonl'])]:
    if hashlib.sha256(path.read_bytes()).hexdigest() != sha:
        raise ValueError(f'Unexpected data or weights: {path}')
rows = [json.loads(s) for s in (dataset/'records.jsonl').read_text(encoding='utf-8-sig').splitlines()]
data = torch.load(dataset/'features.pt', map_location='cpu', weights_only=True)
model, _ = load_event(folder/'event.pt', 'cpu')
labels = spec['action_ids']
threshold = spec['threshold']

def subset(split):
    idx = [i for i, row in enumerate(rows) if row['split'] == split]
    return {key: x[idx] for key, x in data.items() if isinstance(x, torch.Tensor)}

def mean(x):
    return round(x.float().mean().item(), 6) if x.numel() else None

def metrics(pred, y):
    cm = torch.bincount(len(labels)*y+pred, minlength=len(labels)**2).view(len(labels),len(labels))
    scores = 2*cm.diag()/(cm.sum(0)+cm.sum(1)).clamp_min(1)
    return dict(macro_f1=mean(scores), false_positives=int((pred[y==0]!=0).sum()),
                null_targets=int((y==0).sum()), false_rate=mean(pred[y==0]!=0),
                active=int((pred!=0).sum()), correct_actions=int(((pred==y)&(y>0)).sum()),
                missed=int((pred[y>0]==0).sum()))

@torch.inference_mode()
def score(m, batch, style=None, cutoff=threshold):
    y = batch['actions']
    affect = batch['affect'].clone()
    if style is not None:
        affect[:, -3:] = 0
        affect[:, -3+STYLES.index(style)] = 1
    raw = m(batch['semantic'], affect, batch['history'])
    prob, pred = raw['action'].softmax(-1).max(-1)
    pred[prob<cutoff] = 0
    anchor = .95*raw['values'][:, 2]
    variant = raw['variant'].argmax(-1)
    correct = (pred==y)&(y!=0)
    out = metrics(pred,y)
    out.update(anchor_mae=mean((anchor-.95*batch['values'][:,2]).abs()[y>0]),
               variant_acc_if_correct=mean(variant[correct]==batch['variants'][correct]))
    for source, mask in [('feedback',batch['feedback']),('legacy',~batch['feedback'])]:
        positive = mask & (y!=0)
        out[source] = dict(accuracy=mean(pred[mask]==y[mask]),
                           target_anchor=mean(.95*batch['values'][positive,2]),
                           predicted_anchor=mean(anchor[positive]))
    return out, (pred,anchor,variant)

def contrast(m, batch):
    out = {}
    results = {}
    for style in (None, *STYLES):
        out[style or 'as_stored'], results[style]=score(m,batch,style)
    a, b = results['natural'], results['lively']
    both = (a[0]!=0)&(a[0]==b[0])
    out['paired'] = dict(samples=len(both), changed=int((a[0]!=b[0]).sum()),
                         same_active=int(both.sum()), variant_changes=int(((a[2]!=b[2])&both).sum()),
                         mean_anchor_shift=mean((b[1]-a[1])[both]),
                         absolute_anchor_gap=mean((b[1]-a[1]).abs()[both]))
    return out

train, val = subset('train'), subset('validation')
stats={}
for batch_name, batch in [('train',train),('validation',val)]:
    for name, mask in [('feedback',batch['feedback']),('legacy',~batch['feedback'])]:
        stats[batch_name+'_'+name]=dict(zip(STYLES,batch['affect'][mask,-3:].sum(0).int().tolist()))
results = {'checkpoint':spec['sha256'], 'styles':stats, 'baseline':contrast(model,val),
           'thresholds':{str(t):score(model,val,cutoff=t)[0] for t in (.5,.4,.3,0.)},
           'natural_thresholds':{str(t):score(model,val,'natural',t)[0] for t in (.5,.4,.3,0.)}}
if abs(results['baseline']['as_stored']['macro_f1'] - run['validation']['metrics']['macro_f1'])>1e-5:
    raise ValueError('Validation scores do not match the pinned run')

output = Path(__file__).resolve().parents[1]/'output/acting-study'
if '--compare-native' in sys.argv:
    # Compare the same 17 labels with the same fixed inputs, including a
    # second pass where the style is set to the one used in browser.ts.
    sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'modules/live2d/native'))
    from train import examples, scores, continuity
    from native_event import OUT, restore, sha
    native,cutoff=restore('cpu')
    batch=examples('test')
    report={'baseline':spec['sha256'],'native':sha(OUT/'event.pt'),'threshold':cutoff,
            'baselineTest':contrast(model,subset('test'))}
    for key in ['as_stored','natural']:
        if key=='natural':
            batch['affect'][:,-3:]=0
            batch['affect'][:,-3+STYLES.index('natural')]=1
        report[key]=scores(native,batch,cutoff)
    assert report['as_stored']==report['natural']
    report['history']=continuity(native,batch,cutoff)
    output.mkdir(exist_ok=True,parents=True)
    (output/'comparison.json').write_text(json.dumps(report,indent=2)+'\n',encoding='utf8')
    print(json.dumps(report))
    sys.exit(0)
if '--lines' in sys.argv:
    from encoder import SemanticEncoder
    from motion_history import state_vector
    from catalog_contract import ACTION_BY_ID
    from emotion_event import decode
    probe=json.loads((output/'probe-natural.json').read_text(encoding='utf8'))
    if probe['event']!=spec['sha256']:
        raise ValueError('Probe was recorded with different weights')
    lines=probe['rows']
    enc=SemanticEncoder('cpu')
    pooled=[]
    for line in lines:
        features, pad, _=enc.encode(line['text'],line['context'],'natural')
        pooled.append(features[~pad].mean(0))
    del enc
    args=(torch.stack(pooled),torch.tensor([line['firstSample']['affect'] for line in lines]),
          torch.tensor([state_vector(line['firstSample']['planner']) for line in lines]))
    @torch.inference_mode()
    def predict_lines(m):
        logits=m(*args)
        return [decode({k:t[i] for k,t in logits.items()},labels,ACTION_BY_ID,threshold)
                for i in range(len(lines))]
    results['cpu_lines']=predict_lines(model)

# Matched short continuation for a diagnostic only. Both arms see the same
# minibatches and dropout masks. Only the style assignment changes.
def pilot(seed, randomize, steps=400):
    import copy
    import torch.nn.functional as F
    torch.manual_seed(seed)
    gen = torch.Generator().manual_seed(seed+1000)
    m = copy.deepcopy(model).train()
    optim = torch.optim.AdamW(m.parameters(),lr=2.5e-4,weight_decay=.025)
    counts=torch.bincount(train['actions'],minlength=len(labels)).clamp_min(1).float()
    weights=(len(train['actions'])/counts).pow(.55)
    weights=weights/weights.mean()
    for _ in range(steps):
        ix=torch.randint(len(train['actions']),(192,))
        x=train['affect'][ix]
        if randomize:
            x[:, -3:]=F.one_hot(torch.randint(3,(len(ix),),generator=gen),3).float()
        raw=m(train['semantic'][ix], x, train['history'][ix])
        y=train['actions'][ix]
        w=train['weights'][ix]
        loss=(F.cross_entropy(raw['action'],y,weight=weights,reduction='none',label_smoothing=.02)*w).sum()/w.sum()
        pos=y!=0
        if pos.any():
            vw=train['variant_weights'][ix][pos]*w[pos]
            loss+=.5*(F.cross_entropy(raw['variant'][pos],train['variants'][ix][pos],reduction='none')*vw).sum()/vw.sum()
            err=F.smooth_l1_loss(raw['values'][pos],train['values'][ix][pos],reduction='none')
            loss+=(err*w[pos,None]).sum()/w[pos].sum()
        optim.zero_grad()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(m.parameters(),2)
        optim.step()
    scores=contrast(m.eval(),val)
    if '--lines' in sys.argv:
        scores['cpu_lines']=predict_lines(m)
    return scores

if '--pilot' in sys.argv:
    results['pilot'] = []
    for seed in [7137,42,24041]:
        for randomize in (False,True):
            scores=pilot(seed,randomize)
            results['pilot'].append(dict(seed=seed, randomized_style=randomize,steps=400,results=scores))
            print(seed, randomize, scores['natural'], scores['paired'],flush=True)

output.mkdir(exist_ok=True,parents=True)
dest = 'pilot.json' if '--pilot' in sys.argv else 'validation.json'
(output/dest).write_text(json.dumps(results,ensure_ascii=False,indent=2)+'\n', encoding='utf8')
print(json.dumps(stats))
for name, table in results.items():
    if name not in ('baseline','thresholds','natural_thresholds'): continue
    print(name)
    for k, x in table.items():
        print(k, {key:value for key,value in x.items() if not isinstance(value,dict)})
