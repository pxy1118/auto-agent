"""Loopback worker for auto-agent. Retains the installed, frozen v6 encoders and background."""
import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from native_event import ACTIONS, BASE, OUT, VERSION, SCHEMA, history, plan_for, restore, sha
from emotion_catalog import EmotionCatalogPolicy
from emotion_config import validate_affect_vector
from encoder import SemanticEncoder

class NativePolicy(EmotionCatalogPolicy):
    def __init__(self, device):
        super().__init__(SemanticEncoder(device), str(BASE))
        self.native, self.cutoff = restore(device)
        self.checksum = sha(OUT/'event.pt')

    @torch.inference_mode()
    def plan(self,data):
        before = time.perf_counter()
        saved = self.feature(data)
        affect = validate_affect_vector(data.get('affect'))
        prior = history(data.get('planner_state'))
        raw = self.native(saved['pooled'][None],torch.tensor([affect],device=self.device,dtype=torch.float32),
                          torch.tensor([prior],device=self.device,dtype=torch.float32))
        plan = plan_for({k:v[0] for k,v in raw.items()},data['clause'],self.cutoff)
        self.plan_calls += 1
        return {'plan':plan, 'timing':{'total_compute_ms':(time.perf_counter()-before)*1000}}

    def info(self):
        state=super().info()
        if not state['ready']:return state
        state.update(runtime_version=VERSION,promoted=False,experimental=True,
                     action_catalog={'actions':ACTIONS,'history_dim':len(history(None))})
        state['run']={'schema':SCHEMA,'models':{'event':{'sha256':self.checksum,'threshold':self.cutoff},
                      'continuous':state['run']['models']['continuous']}}
        return state

class Handler(BaseHTTPRequestHandler):
    def reply(self,status,body):
        content=json.dumps(body,ensure_ascii=False,allow_nan=False).encode()
        self.send_response(status)
        self.send_header('Content-Type','application/json; charset=utf-8')
        self.send_header('Content-Length',str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self):
        if self.path not in ('/health','/stream/status'):return self.reply(404,{})
        self.reply(200,policy.info())

    def do_POST(self):
        method=routes.get(self.path)
        if not method:return self.reply(404,{})
        if not lock.acquire(False):return self.reply(429,{'error':'busy'})
        try:
            size=int(self.headers.get('Content-Length',0))
            if not 0<size<128000:raise ValueError('invalid size')
            result=method(json.loads(self.rfile.read(size)))
        except Exception as e:
            return self.reply(400,{'error':str(e)})
        finally:
            lock.release()
        self.reply(200,result)

    def log_message(self,*args):pass

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--port',type=int,default=8773)
    parser.add_argument('--device',choices=['cuda','cpu'],default='cpu')
    args=parser.parse_args()
    torch.set_num_threads(5)
    policy=NativePolicy(args.device)
    policy.prefill({'text':'晚上好呀。','context':'见面问候。'})
    lock=threading.Lock()
    routes={'/stream/prefill':policy.prefill,'/stream/plan':policy.plan,'/stream/predict':policy.predict}
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    print(VERSION,policy.checksum,flush=True)
    server.serve_forever()
