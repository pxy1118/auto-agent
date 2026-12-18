# Auto Agent · 大肥鱼

在 Windows 浏览器里用普通话和大肥鱼聊天。她能边说边听，在工作中接收补充、调整方向，也能记住上次聊到哪里。文字和语音共用同一段对话，查资料和执行任务由 DeepSeek Harness 负责。

**[▶ 观看 31 秒有声演示](https://pxy1118.github.io/auto-agent/)**　·　[界面截图](#界面截图)　·　[本地启动](#启动)

[![大肥鱼在桌面主界面挥手，点击观看演示](docs/media/desktop.png)](https://pxy1118.github.io/auto-agent/)

## 同一句话，不同的表情

「不行哦，最后一步可不能省。」左边的大肥鱼在劝你别跳步，右边的她在转述老师的话。留意她什么时候抬手、什么时候收回目光。

[![劝阻与转述的 Live2D 动态对比，点击观看完整视频](docs/media/context.webp)](https://pxy1118.github.io/auto-agent/)

[播放完整视频](https://pxy1118.github.io/auto-agent/) · [下载 MP4（约 10 MB）](https://raw.githubusercontent.com/pxy1118/auto-agent/gh-pages/auto-agent.mp4)

视频含合成配音和中文字幕。前三组展示语境如何影响表情与动作，后两组对比 V8 和 V9 在被调侃、想办法时的表现。

## 界面截图

| 移动端首页 | 文字对话 | 跨会话记忆检索 |
| :---: | :---: | :---: |
| ![移动端的语音入口](docs/media/mobile.png) | ![继续聊在家练习摄影的方法](docs/media/chat.png) | ![搜索上次讨论的配音方案](docs/media/memory.png) |

<details>
<summary>查看桌面端换装对话 · 说「长裙子」，大肥鱼换装并切到全身视角</summary>

![长裙与全身视角，以及右侧换装对话记录](docs/media/wardrobe.png)

</details>

> 大肥鱼 · 原画：神宫凉子。演示配音由 [Breeze TTS 2](https://huggingface.co/BreezeBlue/Breeze-TTS-2/blob/main/LICENSE) 参考尹紫鹭幻想社（Bilibili）的[大肥鱼中文语音数据集](https://modelscope.cn/datasets/YinZilu/da-fei-yu-girl-voice-zh)（[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)）样本 `dwg_0053` 合成新台词。图片与视频仅用于非商业技术展示，代码的 MIT 许可不涵盖角色素材及音色。

## 角色与记忆

主界面默认启用大肥鱼的 [V9 语义编排](docs/语义编排V9-20261213.md)。自动模式播放语音时，DeepSeek 根据上下文和回复标出语气变化，本地模型控制视线、头、肩膀、重心和手势。每轮最多增加两次模型请求。打开「设置 → Live2D 动作预览」可单独试动作。点击角色后移动鼠标或拖动手指，她会用视线和食指跟随。也可以说「先看左上角，再转回来歪头笑」或「给我点点头」。首次部署角色时，在安装依赖后运行 `npm run live2d:assets` 从相邻的 Auto Live2D 导入资源。[角色模块](modules/live2d/README.md)

大肥鱼沿用角色设定和 `da_fei_yu` 音色。[V13 智能记忆](docs/记忆系统V13.md)默认启用，在 [V10–V12 的时间线](docs/记忆系统V10-V12.md)上增加模型判断、语义检索和关联经历。近期经历和长期记忆保存在 `data/da-fei-yu/memory.sqlite`，首次启动自动扩展原有表结构，不读取相邻 Auto Live2D 的档案。点击「记忆」可查看、搜索和忘掉近期话题，或切换到长期记忆管理明确保存和自动提取的条目。首次部署在安装依赖后运行 `npm run character:voice` 和 `npm run memory:model`。[人格与音色模块](modules/character/README.md)

**跨会话续聊**　重新打开后可以直接说“我回来了”“接着说”“我们上次聊天隔了多久”。一般聊天保留一段时间，先丢掉细节，概要随后过期。记忆整理和回想会将本轮内容和候选记忆发给当前模型，产生额外调用。检索向量在本机计算。若本次不想带入或保存大肥鱼的记忆，请在发消息或开麦前到设置打开「临时对话」。它不控制 DSH、模型服务、测试录音及导出文件的留存。

## 开源版说明

本仓库按 [MIT 许可证](LICENSE) 发布源代码。来自 [Auto Live2D](https://github.com/pxy1118/auto-live2d) 的代码与人格卡保留原许可。Live2D Cubism SDK、角色模型与贴图、参考音色、模型权重均需另行获取并遵守各自的授权条款。

- **验证源码**　在 Windows 上安装下文指定的 Node.js 版本，运行 `npm ci` 和 `npm test`。依赖角色资源的部分测试会跳过。
- **使用文字对话**　先登录 DeepSeek Harness 或在本地 `.env` 中配置 `DEEPSEEK_API_KEY`，再按下文准备记忆模型和启动服务。
- **启用语音和角色**　需另外配置 WSL 推理环境、Breeze TTS 2、动作模型和已获授权的素材。导入脚本默认读取相邻的 `../auto-live2d` 目录。请按实际环境覆盖下文的 Python 和模型路径。

请勿提交本地配置、凭据、会话记忆和录音。默认连接远程模型，发送消息前请确认内容适合分享。

## 启动

使用系统 Node.js 24.22.3（同一主版本的更新补丁也可）或 ≥26.13.1。在项目目录打开 PowerShell，首次安装后启动。

~~~powershell
npm ci
npm start
~~~

打开 [本机实时对话](http://127.0.0.1:8788/)。点输入框右下角的「语音」开麦，或直接输入文字。输入时，语音按钮会缩成麦克风图标，旁边显示发送键。Enter 发送，Shift+Enter 换行。点输入框下方的话题只会填入草稿。开麦时也能发消息，关闭麦克风后可在同一段对话中继续打字。

输入框左下角可打开「记忆」或选择回复模式。新对话默认使用 **自动 · 对话与 DSH 任务**，也可以在开始前切换到 **DSH 原生 Agent** 或 **单路 · 对照**。右上角可打开对话记录和设置。

Chrome 或 Edge 在开麦后检查耳机的输入和输出配对。插上可识别的耳麦时自动切换，拔出时回到系统默认设备。仅有输出的耳机沿用系统麦克风。设置里的“延迟与运行状态”显示当前麦克风和音频输出。浏览器需要授予麦克风访问权才能列出完整设备。[Chrome 音频输出 API](https://developer.chrome.com/blog/audiocontext-setsinkid/) · [设备插拔事件](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/devicechange_event)

默认使用当前 Windows 账户已有的 DSH 登录和 `deepseek-flash`。本机已配置的 `DEEPSEEK_API_KEY` 会选用 DSH 的 API Key 提供方。Windows Node.js 运行网页和 CPU 中文识别，WSL 里的独立 Breeze TTS 2 服务负责合成。识别权重和参考音色保存在 `models/`。首次启动会下载并校验 Fun-ASR-Nano INT8 和用于起音、停顿检测的 [FunASR FSMN-VAD](https://www.modelscope.cn/models/iic/speech_fsmn_vad_zh-cn-16k-common-onnx)，总下载量约 843 MB。VAD 在 Node 识别线程通过 ONNX Runtime 本地运行。起音要求 200 ms 内有 150 ms 人声，起音后降低门槛以保留较轻的音节。[DSH 模型服务](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/llm/llm) · [Fun-ASR-Nano ONNX 权重](https://k2-fsa.github.io/sherpa/onnx/funasr-nano/pretrained.html)

启动器默认使用 `Ubuntu-24.04` 和本机已有的 Breeze 推理环境。此机的 `.env` 指向 WSL 内部的 `/home/cola/models/breeze-tts-2`。不需要在 Windows 再保存同一份权重。编译缓存和临时文件放在 WSL 的 `~/.cache/auto-agent/breeze/`。已有符合契约的 `127.0.0.1:7860` 服务会被复用。启动器还会加载本地动作模型 `models/acting-native/event.pt`，复用相邻 Auto Live2D 的编码器和连续姿态模型。可以关闭原版网页和角色插件。

### 启动与显存释放

执行 `npm start` 时，启动器会检查源码、依赖版本、配置和构建产物的 SHA-256。内容相同就跳过编译。可用 `npm run build` 强制重新构建。

本机的识别、DSH 和 Breeze 同时启动。Breeze 完成 CUDA 预热和参考音色合成后，再加载 Live2D 以控制显存峰值。文字对话只需等待 DSH 和角色记忆。麦克风还要等待识别和合成就绪。

关闭最后一个网页**服务进程**后，本机默认保留两个推理服务 300 秒。期间再次运行 `npm start` 可复用模型。仅关闭浏览器标签页不会停止网页服务。

在项目根目录执行 `npm run stop`，会通过按项目路径和端口区分的本机管道请求网页正常退出，再向后台模型发出释放请求。默认端口为 8788，可通过 `AUTO_AGENT_PORT` 指定。还有其他实例使用模型时会保留模型。端口被其他服务占用或旧版缺少退出管道时，脚本会提示并保留进程。旧版可在原终端按 Ctrl+C，再执行 `npm run models:stop`。修改模型路径、推理选项或保留时间后也应先停止后台模型再重启。

查看 [服务状态](http://127.0.0.1:8788/api/health) 中的 `startupMs` 可获取各服务从 Node 进程启动到首次就绪的毫秒数，不含 npm 构建。开启保留时，`output/models.log` 记录本轮后台进程的权重摘要、加载、CUDA 预热及表演服务日志。新建后台进程会覆盖这份日志。首次编译可能比后续启动慢。

同一个 Fun-ASR-Nano 实例负责说话中的临时转写和最终文本。独立解码线程在收音期间滚动识别当前语音段。忙时保留最新录音位置，下次直接识别最新语段。停顿期间补齐末尾音节，话轮确认时复用覆盖完整语段的结果。独立人声可以触发降音和停播，最终转写确认后才允许模型派发动作。[Fun-ASR 临时转写机制](https://github.com/modelscope/FunASR/blob/main/docs/vllm_guide.md#65-partial-preview-mechanism-and-long-sentence-behavior)

可在项目根目录的 `.env` 覆盖本机路径。

| 环境变量 | 默认值或用途 |
|---|---|
| `AUTO_AGENT_PORT` | `8788` |
| `AUTO_AGENT_DSH_MODEL` | `deepseek-flash` |
| `AUTO_AGENT_DSH_PROVIDER` | `deepseek-account` 或 `deepseek-official` |
| `DSH_HOME` | 当前账户的 `.dsh` 目录 |
| `AUTO_AGENT_DSH_WORKSPACE` | 原生 Agent 的工作目录，默认本项目目录 |
| `AUTO_AGENT_DSH_AGENT_HOME` | 原生 `sdk` profile 和会话目录。默认沿用 `DSH_HOME`，回放可独立指定 |
| `AUTO_AGENT_TTS_URL` | 可指定已启动的 Breeze 服务地址。默认 `http://127.0.0.1:7860` |
| `AUTO_AGENT_WSL_DISTRO` | `Ubuntu-24.04` |
| `AUTO_AGENT_BREEZE_DIR` | `/mnt/d/Workplace/breeze-tts` |
| `AUTO_AGENT_BREEZE_PYTHON` | `/home/cola/miniconda3/envs/breeze-tts/bin/python` |
| `AUTO_AGENT_BREEZE_MODEL` | 权重的 WSL 路径。未指定时先查项目内 `models/Breeze-TTS-2`，再查 WSL 的 `~/models/breeze-tts-2` |
| `AUTO_AGENT_BREEZE_SINGLE_CFG` | 本机为 `1`，仅预热项目使用的 `cfg_scale=1`。如需共用其他 CFG 参数的流式接口，改为 `0`，恢复上游完整配置 |
| `AUTO_AGENT_MODEL_KEEPALIVE_SEC` | Windows 后台保留秒数，本机为 `300`。未设置、设为 `0` 或显式指定外部 TTS / 表演 URL 时，沿用随主进程退出的模式 |
| `AUTO_AGENT_LIVE2D_DIR` | 原版 Auto Live2D 本机目录，默认为相邻的 `auto-live2d` |
| `AUTO_AGENT_ACTING_URL` | 可指定已启动的原生动作服务，版本和权重哈希须与本机匹配 |
| `AUTO_AGENT_ACTING_DEVICE` | 表演推理设备，默认 `cpu` |
| `AUTO_AGENT_SEMANTIC_ACTING` | 默认开启。设为 `0` 后重启网页服务，仅用本地自动表演，跳过额外的语义编排请求 |
| `AUTO_AGENT_ACTING_PYTHON` | 表演推理的 WSL Python，默认 `/home/cola/.local/share/auto-live2d/latent-venv/bin/python` |
| `AUTO_AGENT_VOICE_DIR` | 大肥鱼参考 WAV、原文与校验配置目录。默认 `models/voices/da_fei_yu` |
| `AUTO_AGENT_COGNITION` | 默认开启 V13。设为 `0` 后重启，恢复 V12 的本地匹配和原有模型分类流程 |
| `FISH_DATA_DIR` | 独立记忆目录，默认 `data/da-fei-yu`，文件名 `memory.sqlite` |
| `AUTO_AGENT_VAD_MODEL` | FunASR FSMN-VAD 流式 ONNX 文件，默认使用 `models/fsmn-vad/model_quant.onnx`。同目录必须有配套的 `am.mvn`，旧 Silero 权重不兼容 |
| `AUTO_AGENT_NANO_MODEL` | 已下载的 Fun-ASR-Nano INT8 目录。默认在 `models/` |

## Live 对话

识别服务断开时会自动关闭麦克风，同一会话可继续打字并查看后台任务。语音合成或播放失败时，对话记录会标明已播时长并显示未播完的句子。语音恢复后，重新开麦说“再说一遍”可复述刚才未完整播出的内容，不会重新执行任务。长期记忆的写入、更正和删除会在原消息下单独显示结果。

可以先发文字，等表演模型就绪后在同一会话开麦。主回复、本地表演和 V9 编排共用经过筛选的历史。更正或遗忘后，旧版本话轮不再用于后续编排。当前输入若带有已识别的密码或密钥标记，会跳过额外的语义编排。这些规则无法识别所有敏感内容，请勿发送真实凭据。

麦克风保持 16 kHz、每帧 20 ms。回声参考与独立人声时长决定降音、停播和恢复。用户发言时暂缓尚未派发的工具，插话本身不取消任务。

浏览器反馈实际播放的采样数。完整播出的句子、可信的已播前缀和待播内容分开记录。大肥鱼可以查询位置，再决定如何继续、改口或保持安静。没有对齐的片段只记录时长。

自动模式默认开启设置里的 **提前准备回复**。稳定转写和相关上下文可能提前发给当前模型。候选只在最终确认、版本与上下文仍匹配后才能播出或调用工具。续说或修订可能使候选失效并增加请求。可以在设置中关闭。只有主动勾选测试录音才会在浏览器保留双声道录音。

## 自主视觉

在 Windows 的「设置 → 自主视觉」选择一块显示器，再开启「允许查看屏幕」。默认选择主屏，三个开关初始均关闭，只在本次会话生效。**截图会发送到当前 DeepSeek 模型，范围是所选显示器的整个桌面，可能包含通知、账号和私聊。** 请先收起敏感信息。可随时用顶栏的「停止看屏」撤销。

- 只开启查看时，可以说「你看这个配色怎么样」「再看一下，和刚才比有什么变化」「回看第一张，别重新拍」。
- 开启「允许自主观察」后，她可以因对话中的兴趣、稍后想跟进的问题或偶发的好奇心决定是否看。开麦并勾选「允许主动开口」后，她还可以主动出声。你开口会打断她。
- 设置里分别显示受邀和自主用量，包括最近 12 次思考或观察的明细。回看、裁切和对比会重新发送相关图片。
- `npm run sight:verify` 通过合成色块测试真实 DeepSeek 的取图、比较与回忆，会消耗模型额度，测试不会读取桌面。

查看[自主视觉的运行方式、额度和隐私边界](docs/自主视觉.md)。

## DSH 版本维护

当前锁定 DSH 0.3.0-rc.4 和 Cordis 4.2.1。用 `npm run dsh:check` 对照本地 SDK 和 npm 发布标签。升级时逐项核对账户、认证包和 Cordis 的 peerDependencies，统一指定 DSH 精确版本并更新锁文件。认证、模型和搜索插件在 `server/dsh-runtime.ts` 注册，原生会话由 `server/dsh-agent.ts` 管理。

`npm run dsh:verify` 先跑单元测试，再使用当前登录或 API Key 调用真实模型，在隔离目录验证读文件、任务播报和取消，可能消耗额度。

## DSH 原生能力

自动模式下可以直接说「看看这个项目里有什么」「读一下 sample.txt 里的编号」，再说「把刚才的编号单独存成 number.txt，写完核对一下」。大肥鱼会结合近期对话判断要办的事，按需要调用 DSH，不用先交代工具名。问「你能读文件吗」只介绍能力。插件、MCP、桌面操作和特定账号访问取决于当前环境和实际权限。需要审批时仍在界面确认。

### 角色换装与镜头

自动和原生模式都支持文字或语音换装。「可以换身装扮」会先问款式，接着回答「长裙子」即可。也可以直接说「戴上黑框眼镜，镜头拉近到半身」或「换短裙，保留半身镜头」。换裙或切换鞋子时默认展示全身。眼镜、裙长、身体和上身预设、鞋子、尾巴、钢盆均可单独切换，不能指定任意颜色或添加新服饰。

`live2d_appearance` 只更新指定项目，浏览器回传实际外观供本轮确认和后续问答使用。外观随当前页面保留，刷新页面恢复默认。动作和表情由 `live2d_direct` 控制。可在同一轮请求角色操作和工作区任务，例如「戴上眼镜，顺便读一下项目说明」。单路对照不调用这些工具。

### 任务执行与回执

模型依据当前上下文决定说话、倾听、提问、推敲和使用工具。直接键入的 SDK 斜杠命令走原生协议。其他输入没有专用口令。请结合任务卡上的状态和实际工具回执核对执行结果。

同一会话可同时聊天、进行一项只读查询和一项可写工作。第二项可写工作会明确显示未启动，不进入队列。对可写工作，插话后必须由模型明确选择继续、修改、暂停、取消或改变交付方式。无法取得决定时工作暂停。已经发生的操作不会自动回滚。审批仍须通过界面提交，任务卡的取消按钮只作用于对应任务。

任务静默时保留结果，用户可以稍后主动询问。其他后台结果在空闲时交由模型判断是否值得开口。模型可以查看单项任务的进度、证据和已完成的回执。结束会话会请求停止仍在运行的任务。

原生 Agent 使用当前账户登录、同一模型和配置的工作目录。文件、PowerShell、网页读取、技能、工作流、子任务和插件由 DSH 自己执行。MCP 和第三方插件从所选 `DSH_HOME` 的 `sdk` profile 加载。已有的本机 DSH 运行时资源可复用。交互、审批和实际工具名显示在对话记录中，审批遵循 DSH 的 `workspace-write` 策略。语音模式播报结果摘要，完整任务结果可展开查看。[DSH SDK](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/sdk) · [DSH 联网工具](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/web)

## 架构与扩展

~~~mermaid
flowchart LR
    Input[文字和语音] --> Session[Conversation]
    Session --> Agent[大肥鱼]
    Agent --> Player[Breeze 与 Live2D]
    Player -->|实际播放回执| Session
    Agent --> Jobs[TaskSlot]
    Jobs -->|版本与权限| DSH[DSH SDK 与 Cordis]
    DSH -->|工具观察| Session
    Jobs -->|思考和检索结果| Session
    Agent <--> Memory[人格与记忆]
    Session <--> Interaction[有序事件与交付]
~~~

详见 [实时交流架构和复测方法](docs/realtime-harness.md)。

- `ContextProvider.snapshot` 提供人格、近期对话与相关记忆。`confirm` 登记输入，`enrich` 取回相关经历，模型调用记忆工具时校验证据与档案版本。
- `ConversationEventSink.publish(event)` 提供话轮、分句和播放事件。消费者可以使用 `turnId`、`generation`、`sentenceId` 和 `audioMs` 把表情或动作绑定到浏览器的播放时钟。在 `turn.stop` 时释放旧演出。事件类型定义在 [shared/protocol.ts](shared/protocol.ts)。
- `SpeechSegmenter` 的 8 秒识别窗口保留约 1 秒重叠。分段和话轮结束独立。转写异常先重识别，仍无法确认就请求补充。话轮等待、改口余量、插话和点头的初始时间参数见 [dialogue-policy.ts](server/dialogue-policy.ts)。停顿统计只保留本次会话最近十轮。
- 输出端的 [SpeechComposer](server/speech-composer.ts) 让 Breeze 整句读出普通逗号前后的内容。已经到齐的两句短回复（合计不超过 40 字）可以连读。流式回复通常从第一个完整句子开播，简短感叹或应答会和后文合成，过长句子优先在分句处拆开。各模式沿用同一份大肥鱼参考录音、转写和固定种子 41，不按句切换语气指令。
- [SpeechPacing](server/speech-pacing.ts) 按 10 毫秒检测合成音频首尾的静音，保留句中原有停顿。分开合成时，句尾留白不足的部分随 `audio.end.pauseMs` 交给播放器。陈述句、问句或感叹句、分句的目标最短尾部停顿分别为 190、230、90 毫秒。等待下一句合成的时间会自然抵扣留白，留白不计入已播样本或口型进度。
- `ReplyPlanner` 按转写编号、版本、上下文和取消信号管理单个候选。推测生成可提出工具调用，执行权留在确认后的事件循环。
- `speech.duck`、`speech.hold`、`speech.resume` 和 `speech.cancel` 控制同代音频。播放暂停期间保留至多两句，采集持续运行。`playback` 上报 24 kHz 的句内采样位置，`listening.state` 控制低优先级的倾听动作。浏览器和服务端需一同更新。
- 确认的用户输入、完整显示或播出的回复和语音截断标记保存在当前对话内。下一次对话按相关性检索独立本地记忆。DSH 可保留自己的会话存档。

## 重放与测量

保持原型与 Breeze 运行。

~~~powershell
npm test
npm run fixtures
$env:AUTO_AGENT_REPORT_DIR = 'output/verification/replay'
node scripts/compare-asr.mjs --threads 8
npm run verify -- --suite smoke --path clean-replay
npm run verify -- --suite smoke --path echo-replay
npm run verify -- --suite dialogue --path clean-replay
npm run verify -- --suite math --path clean-replay --count 20
node scripts/score-audio.mjs
npm run verify -- --suite soak --path clean-replay --minutes 20 --no-audio
~~~

### Live 回归

[2026 年 12 月 12 日的重构验收报告](output/verification/live-v2-20261212-123824/report.md)包含三轮延迟统计、独立模型探测、长语音、连续通话、浏览器与原生 DSH 验证，另列后续补测的失败和修正。

使用独立的 `FISH_DATA_DIR`、`AUTO_AGENT_DSH_WORKSPACE` 和 `AUTO_AGENT_DSH_AGENT_HOME` 启动测试服务。以下回放会请求模型，按次产生用量。先构建并准备好音频样例。长语音脚本独立启动本机识别器，模型和播放用测试替身。DSH 验证脚本创建临时工作区与 SQLite 档案，实际读取自建的 sample.txt，并模拟播放回执。

~~~powershell
$root = 'output/verification/live-check'
$env:AUTO_AGENT_REPORT_DIR = $root
foreach ($s in 30,60,120) { node scripts/verify-long.mjs $s }
node scripts/verify-live-dsh.mjs
foreach ($r in 1,2,3) {
  $env:AUTO_AGENT_REPORT_DIR = "$root/round$r"
  foreach ($p in 'clean-replay','echo-replay') {
    node scripts/verify.mjs --suite smoke --path $p
  }
}
node scripts/score-live.mjs $root round1 round2 round3
$env:AUTO_AGENT_REPORT_DIR = "$root/soak"
node scripts/verify.mjs --suite soak --minutes 30 --no-audio
~~~

`score.json` 分开记录识别、话轮、语义、播放、时长和延迟。中位数取中间两项均值，P90 取排序后第 ⌈0.9n⌉ 项。停声计到未再恢复的暂停回执或最终停播回执。明确停令另按录音的第一个有效帧统计。语义断言只检查关键词，仍需人工核对完整回答。

`output/fixtures` 有可重复播放的普通话样例和标准答案。回放文件位于 `AUTO_AGENT_REPORT_DIR` 指向的目录。双声道 WAV 的左声道是输入，右声道是实际排入回放客户端的合成语音。`echo-replay` 叠加有延时的播放参考，适合检查回声与抢话逻辑。两种回放条件需要结合现场设备复验。

`--suite dialogue` 在同一通话里连续回放近况、换题、附和与插话。可用 `--path echo-replay` 加入模拟外放回声。

### 角色表演回放

在项目目录用单独的 `FISH_DATA_DIR` 启动测试实例，保持日常记忆独立。

~~~powershell
$env:AUTO_AGENT_PORT = '8789'
$env:FISH_DATA_DIR = Join-Path $PWD 'output/playwright/live2d-acting/profile'
npm start
~~~

等测试网页的「情感与动作」显示 Auto Live2D 后，在另一个 PowerShell 运行。

~~~powershell
npm run fixtures -- --quick
node scripts/replay-acting.mjs
npx --yes --package @playwright/cli playwright-cli -s=acting-check open http://127.0.0.1:8789/ --config output/playwright/live2d-acting/browser.json
npx --yes --package @playwright/cli playwright-cli -s=acting-check run-code --filename output/playwright/live2d-acting/replay.js
node scripts/replay-acting.mjs --check
~~~

脚本在 Chrome 回放输入，保留浏览器实际播放的 PCM 和 Cubism 帧。覆盖日常情感、明确的导演指令、附和、插话及后台核对。录音、帧日志和指标保存在 `output/playwright/live2d-acting/`。[本机回放报告](output/playwright/live2d-acting/report.md)

做耳机和桌面外放测试时，各播一遍 `pause.wav`、`backchannel.wav` 和 `interrupt.wav`，再换自己的自然说法。尤其观察助手发声时的“嗯嗯”和“等等”。开麦前可在 **延迟与运行状态** 勾选保留测试录音，通话结束后下载双声道 WAV 和会话测量。录音留在页面内存中，最长 31 分钟。`playback` 事件使用浏览器输出时钟，现场声卡与声学传播仍需用录音校验。

[Fun-ASR-Nano 全程识别验收](output/verification/funasr/report.md) · [早期混合识别验收](output/verification/nano/report.md)

人格与记忆回放使用单独的测试档案。启动测试实例时设置 `FISH_DATA_DIR`，在写入后重启实例并用同一目录执行回忆样例。[人格、音色与耳机路由验收](output/verification/character/report.md)
