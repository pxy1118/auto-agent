# Auto Live2D 模块

网页使用“大肥鱼”的 Cubism 模型。原画为神宫凉子。原项目的渲染器、原生动作目录、表情控制、眨眼和物理微动来自 Auto Live2D 提交 `26b8f9fba3fc8514edc8a103866c3edfea112210`，本项目在 `upstream/` 内扩展了渲染器、动作调度和表演逻辑，保留 MIT 许可。[Auto Live2D](https://github.com/pxy1118/auto-live2d)

`worker.ts` 加载本地训练的原生动作模型。合成开始时并行预计算台词的情感与语义。实际播出后，`performance.ts` 使用情感向量、当前姿态、手势进度、动作历史和 Breeze 实际 PCM 特征请求下一段表演。

`browser.ts` 按话轮代次和分句把表演绑定到 Web Audio 输出时钟。口型、情感曲线、动作和视线都跟随实际播放进度。缓冲时收口并冻结演出，插话截停时释放导演指令和动作，原版控制器负责平滑退场。呼吸、眨眼和物理回落由原渲染器控制。

## 体验动作

- 在「设置 → Live2D 动作预览」里选择动作和 A、B、C 版本，点击播放。无需开麦或发消息。包含自由编排示例和 25 组动作。
- 闲置时把鼠标移到角色上，她会先看过来，头和肩膀稍后跟随。点击角色后，在头像内移动鼠标或拖动手指，能让她短时间内用食指追随目标。停下后她会继续画圈。手指可触及的区域主要在画面右侧的肩膀上方，超出范围仍会用眼睛和头跟随。
- 自动模式和原生 DSH 模式可以说「挥挥手」「捂嘴偷笑」「用手指在空中画一颗爱心」或「先看左上角，再慢慢转回来歪头笑」。DSH 使用 `live2d_direct`。有音频时随播放时钟执行，纯文字会话收到指令就执行。单路对照模式保留原来的无工具路径。

## 动作如何生成

运行 `npm start` 后，[主界面](http://127.0.0.1:8788/) 默认启用 [V9 语义编排](../../docs/语义编排V9-20261213.md)。自动模式的口播会并行请求 DeepSeek 标出一到四个表达阶段。本地将台词里的原词位置映射到语音进度，结合 V7 的动作建议和 [V8 连续身体联动](../../docs/连续身体联动V8-20261213.md) 调节表情、眼神、姿态和手势。编排超时或不合规时继续本地表演。环境变量 `AUTO_AGENT_SEMANTIC_ACTING=0` 可以关闭额外 API 请求。

V7 用 `performance.plan.v5` 直接选择 24 种动作或保持平静，同时预测版本、力度、保持时长、语音落点、前后倾和横向重心。浏览器保留原生动作的手型、接触和切换轨迹，叠加连续头身与语音重音。刚做过的动作会影响相邻回复，重开会话时清空。指尖跟随需要屏幕目标，继续由触摸或导演控制。自动表演需要语音播放进度，纯文本和设置面板可以用导演与手动预览。

训练脚本依赖相邻 Auto Live2D 的 `latent` 环境、`datasets/acting-feedback-r3f`、`experiments/vtuber-v6-acting-feedback-r3-final` 和本机编码器。在项目根目录用该环境依次运行 `modules/live2d/native/features.py`、`modules/live2d/native/train.py`，会更新 `models/acting-native` 下的特征、权重和评估。已有权重可以直接试用。详见[研究记录、验证与复现命令](../../docs/原生动作模型研究与试用-20261213.md)。

`free-motion.ts` 接收 1 到 5 段相对姿态。每段 240 到 2400 毫秒，总计至多 8 秒。各轴取值在 -1 到 1 之间，省略时延续上一段，0 表示回到基础姿态。视线、头、肩、躯干按不同延迟过渡，最后平滑释放。可以搭配表情或手势。口型、衣装和图层开关不开放给自由编排。

~~~json
{"motion":[{"ms":520,"look_x":-0.8,"look_y":0.6},{"ms":600,"turn":-0.5,"pitch":0.45},{"ms":820,"look_x":0,"look_y":0,"turn":0,"pitch":0,"tilt":0.7,"smile":0.9}]}
~~~

`co-speech.ts` 从实际音频重音生成眉、肩、重心和手腕的连续响应。仅在 v6 的旧协议下，浏览器依据情绪和余下语音时长细化兼容动作，反馈历史时使用相应的原动作 ID。两版都优先执行明确的导演指令。

`palm-rig.ts` 用本地绘制的掌心替换挥手时的手背。17 × 17 顶点网格跟随手腕与掌指关节，保留原袖口遮挡。思考时让指尖显示在侧发前面。`follow-hand.ts` 根据实际食指网格位置修正肩肘与手腕。上述网格绑定针对当前素材哈希，导入不同拓扑时需要重新标定，未匹配时挥手退回倾身招呼。原始 moc3、PSD 和贴图不变。

## 安装

安装依赖后，从本机 Auto Live2D 导入 SDK 和角色资源，再启动项目。

~~~powershell
npm ci
npm run live2d:assets
npm start
~~~

默认从相邻的 `auto-live2d` 目录导入，也可以向 `npm run live2d:assets --` 传入自己的 Auto Live2D 路径。角色渲染所需文件保存在 `models/live2d/`。Cubism SDK 本地副本保存在 `upstream/vendor/cubism/`，保留上游许可。这两处目录用于本机运行。角色需要支持 8192 像素纹理的 WebGL，资源或 WebGL 不可用时，网页显示语音波形。 [Cubism Core 许可](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html) · [Cubism Framework 许可](https://www.live2d.com/eula/live2d-open-software-license-agreement_en.html)

启动器默认在 `127.0.0.1:8773` 复用或启动 WSL 原生动作服务，使用 CPU 推理并校验 `models/acting-native/event.pt` 的哈希。已有原版网页可以保持关闭。表演服务就绪状态见网页的「延迟与运行状态」。
