"""WSL entry point. The working directory is the selected Breeze checkout."""
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import threading
import time


def watch_parent():
    while os.read(0, 4096):
        pass
    os.kill(os.getpid(), signal.SIGTERM)


def single_cfg_profile(profile):
    # Auto Agent's streaming and fixture requests both use cfg_scale=1.
    if 1 not in profile["service"]["cfg_scales"]:
        raise ValueError("Breeze profile does not support cfg_scale=1")
    profile["service"]["cfg_scales"] = [1.0]
    for stage in ("text_encoder", "backbone_prefill", "backbone_decode", "depth_decoder"):
        graphs = profile["stages"][stage]["graphs"]
        key = "branch_batch_size" if stage.startswith("backbone") else "batch_size"
        graphs[:] = [graph for graph in graphs if graph[key] == 1]
    return profile


def timed(label, function):
    def measure(*args, **kwargs):
        start = time.perf_counter()
        result = function(*args, **kwargs)
        print(f"[Breeze] {label}: {time.perf_counter() - start:.3f}s", flush=True)
        return result
    return measure


def main():
    threading.Thread(target=watch_parent, daemon=True).start()
    model = Path(sys.argv[1]).expanduser()
    if not any((model / name).is_file() for name in ("model.safetensors.index.json", "model.safetensors")):
        raise FileNotFoundError(f"Check AUTO_AGENT_BREEZE_MODEL: {model}")
    sys.argv[1] = str(model)
    cache = Path.home() / ".cache" / "auto-agent" / "breeze"
    for key, folder in (("TMPDIR", "tmp"), ("CUDA_CACHE_PATH", "cuda"),
                        ("TORCHINDUCTOR_CACHE_DIR", "inductor"), ("TORCH_HOME", "torch"),
                        ("XDG_CACHE_HOME", "xdg")):
        path = cache / folder
        path.mkdir(parents=True, exist_ok=True)
        os.environ[key] = str(path)

    sys.path.insert(0, os.getcwd())
    start = time.perf_counter()
    from breeze_infer import api
    print(f"[Breeze] import: {time.perf_counter() - start:.3f}s", flush=True)
    api.compute_model_digest = timed("checkpoint digest", api.compute_model_digest)
    api.load_runtime = timed("load runtime", api.load_runtime)
    if os.environ.get("AUTO_AGENT_BREEZE_SINGLE_CFG") != "1":
        return api.main()

    # Leave the shared upstream checkout and its default profile untouched.
    profile = single_cfg_profile(json.loads(api.FAST_CONFIG.read_text(encoding="utf-8")))
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as config:
        json.dump(profile, config)
        config.flush()
        api.FAST_CONFIG = Path(config.name)
        api.main()


if __name__ == "__main__":
    main()
