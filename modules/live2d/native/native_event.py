"""Native event policy. Keeps semantic, affect and continuous networks frozen."""
import json
import torch
from torch import nn
from features import HERE, OUT, PROJECT, sha
from emotion_event import EventExpert, decode
from catalog_contract import MODEL_ACTION_IDS
from motion_history import state_vector, STATE_DIM

CATALOG_PATH=HERE.parent/'upstream/contracts/action-catalog.json'
CATALOG={a['id']:a for a in json.loads(CATALOG_PATH.read_text())['actions']}
# Pointer following needs a physical target, so it stays in the interaction layer.
EXTRA=['giggle','listen','ponder','idea','wag','shy','startle','scan']
ACTIONS=list(MODEL_ACTION_IDS)+EXTRA
BASE=PROJECT/'experiments/vtuber-v6-acting-feedback-r3-final'
VERSION='native-v7-candidate'
SCHEMA='performance.plan.v5'

def history(state):
    old=state_vector(state)
    return old+[float((state or {}).get('last_action')==s) for s in EXTRA]

class NativeEvent(EventExpert):
    def __init__(self):
        super().__init__(len(ACTIONS),history_dim=STATE_DIM+len(EXTRA))
        self.values=nn.Linear(self.width,5)

    def forward(self,semantic,affect,previous):
        # Style controls execution, never the meaning or anchor of the utterance.
        x=affect.clone()
        x[:,-3:]=1/3
        return super().forward(semantic,x,previous)

    def warm_start(self):
        base=torch.load(BASE/'event.pt',map_location='cpu',weights_only=True)
        params=self.state_dict()
        for k,v in base['state_dict'].items():
            target=params[k]
            if k in ('values.weight','values.bias','history.weight'):
                target.zero_()
            target[tuple(slice(0,n) for n in v.shape)]=v
        self.load_state_dict(params)

def plan_for(logits,clause,threshold):
    result=decode(logits,ACTIONS,CATALOG,threshold)
    lean,shift=(2*logits['values'][3:]-1).detach().cpu().tolist()
    active=result['action']['id']!='none'
    result['action']['posture']={'lean':round(lean,4) if active else 0.,'shift':round(shift,4) if active else 0.}
    return {'schema':SCHEMA,'clause':clause,**result}

def restore(device):
    saved=torch.load(OUT/'event.pt',map_location='cpu',weights_only=True)
    if (saved['version']!=VERSION or saved['actions']!=ACTIONS or saved['catalog']!=sha(CATALOG_PATH)
        or saved['baseline']!=sha(BASE/'run.json')):
        raise ValueError('动作模型和当前素材目录或基线不匹配')
    model=NativeEvent()
    model.load_state_dict(saved['state_dict'])
    return model.eval().to(device),saved['threshold']
