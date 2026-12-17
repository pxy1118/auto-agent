# 大肥鱼的实时交流架构

默认入口仍为 `npm start`。沿用当前角色、声音、页面、DSH 登录和记忆目录。运行中的任务、版本和交付状态只属于本次会话，无需迁移用户数据。旧版仅作为实验样本，运行时没有旧路由兜底。

## 一次纠正如何影响下一步

1. `server/conversation.ts` 接收文字与语音。独立人声触发让话，并暂缓任务派发。ASR 候选可以撤销。仅仅暂停声音不会取消工作。
2. `server/interaction.ts` 记录有序事件，保留最近 32 条，取最近 10 条配合对话历史、任务状态、记忆和播放账本组装上下文。帧、局部识别与播放进度不逐条请求模型。
3. `server/dsh.ts` 使用 DeepSeek 原生工具调用。模型可以直接接话、倾听、撤回待播内容、提问、启动思考、查资料、委托原生工作或修改任务。工具参数按当前可用列表和 JSON Schema 校验。实际工具观察进入后续生成，外部原文的汇报请求仅开放倾听与表达。命令、审批和页面按钮仍遵守显式协议。
4. `server/tasks.ts` 允许一项可写工作和一项独立只读工作并行，交流仍可继续。第二项写请求返回未启动，不自动排队。插话后，暂缓的可写任务需要模型明确处理。仅说话、查看状态均不能放行。无法得到有效决定时暂停，保留可恢复状态。静默交付是每个任务自己的属性，结果仍可在记录中查看。
5. `server/bridge.ts` 和 `server/worker-control.mjs` 通过带一次性凭据的本机管道同步任务与版本。SDK patch 加载 Cordis 插件。改向经 `agent.steer()` 送达，在 `agent/pre-step` 确认消费。工具守卫和执行前的派发许可共同检查权限与版本，`tools/result` 回传实际观察。只读、禁网范围不能通过任务修订扩大。已经派发的操作无法保证撤销，用户插话保护的是后续派发。
6. `server/playback-ledger.ts` 和浏览器按实际播放回执区分已播与待播。被打断时只确认有依据的前缀。角色表达和记忆操作由模型选择，档案、临时会话、敏感信息和证据校验仍由代码负责。思考只向上下文提供阶段性信息，私有推理不参与口播或记忆。

## 2026-12-17 本机结果

旧版固定在 `0c94e4a`。测量分为三个层次，不能相加作为独立的端到端成功次数。

### 反馈决策

真实模型在相同的模拟读取边界收到第二条消息。按实际任务状态、版本、目标与额外工具尝试计分。保持原状也能得分，旧版不支持的操作计失败。开发期间用主集修过问题，保留集单独记录。

| 指标 | 旧版 | 新版 |
| --- | ---: | ---: |
| 主集正确 | 24/64 | 64/64 |
| 同义两种表达均正确 | 12/32 | 32/32 |
| 同一句在运行或暂停状态下正确 | 4/8 | 8/8 |
| 目标版本和新文件名正确 | 0/12 | 12/12 |
| 单独保留的写任务表达 | 4/12 | 12/12 |
| 主集请求数 | 124 | 109 |
| 主集输入 / 输出 token | 41,288 / 1,376 | 61,902 / 5,086 |
| 反馈轮结束中位数 / P90 | 505 / 968 ms | 889 / 1,716 ms |

新版 40 次需要改变状态的反馈，从提交到首个控制回执中位数 546.5 ms，P90 为 721 ms。模型用量按流中返回的 usage 汇总，未含原生工作进程、语音服务和实际计费。模拟读取不产生真实文件开销。

### 真实 DSH

修复仅查看进度可能妨碍改向的问题后，在隔离工作区连续 4 次都从版本 1 的首个读取转到版本 2 的下次读取，最终文件均为 `C-13`。这是同一场景的重复，尚不能推断任意任务的成功率。

最后一次在反馈后 2,249 ms 接受修订，3,459 ms 派发下一次读取，全程 13,467 ms。实际工具依次为 v1 读、v2 读、v2 写、v2 读。见 `output/conversation-Tt9nDy/metrics.json`、同目录的 `events.json` 和 `work/result.txt`。另有插件派发测试、真实检索与原生读取和取消测试。

### 语音与盲听

16 条固定音频各回放两轮，两个版本共 64 次。真实 ASR、模型和 Breeze 合成，回放客户端模拟消费时钟。按双方均完成的 26 对比较从用户语音结束到首音的时间。整轮时长使用各自完成的样本，分母不同。

| 指标 | 旧版 | 新版 |
| --- | ---: | ---: |
| 完成 | 28/32 | 30/32 |
| 配对首音中位数 | 2,900 ms | 2,480.5 ms |
| 配对首音 P90 | 4,212 ms | 3,065 ms |
| 完成轮总时长中位数 | 8,768.5 ms | 13,695.5 ms |
| 完成轮总时长 P90 | 13,190 ms | 23,918 ms |

本轮首音满足中位数增幅不超过 200 ms、P90 增幅不超过 400 ms 的目标。语音采样不含写任务，采样后还收紧了工具与写任务控制。另用 Chrome 的音频输入样本与真实页面回执复核，第二次检测到人声后 66 ms 暂停，保留前缀“主人，绿茶”。见 `output/playwright/harness-final.json`。未覆盖真实房间的扬声器回声和实体麦克风。

**仍有明显问题。** 新版整轮更长。换茶样本两次均在长停顿后提前中断。有一次折扣题把整单减免当成逐件减免，回答 132，正确值为 162。还出现了把点头说出口和听错后要求澄清的情况。完成播放不能证明答案正确或交流自然。

仅取首音差不超过 400 ms 的 8 组，按组随机排列 A/B，录音左声道为输入，右声道为回答。打开 `output/harness-report/blind/index.html` 即可听取并导出评分，分组密钥位于上级目录。首个有效信息以录音开头为零点。尚无真人评分，无法判定自然度、多余提问、空泛开场和错误打断频率。未完成的样本需另看事件日志，不能从盲听集中估算总失败率。

## 复测

先安装依赖并按 README 配好 DSH、声音和样例。真实验证会使用当前登录的模型额度，原生写入测试在 `output` 下创建独立工作区。

~~~powershell
npm test
node --env-file-if-exists=.env scripts/verify-worker.mjs
node --env-file-if-exists=.env scripts/verify-conversation.mjs
node --env-file-if-exists=.env scripts/verify-live-dsh.mjs
~~~

反馈对比需要保留旧版已编译的 `output/harness-baseline/dist/server`。两版服务分别启动，等待合成预热完成后，在另一终端对相应端口运行本版回放脚本。设置 `AUTO_AGENT_PORT` 指向被测服务。旧版使用 `output/harness-baseline`，新版使用 `output/harness-final`。重测请使用新目录，`--merge` 会复用已有成功样本。

~~~powershell
$env:AUTO_AGENT_REPORT_DIR = 'output/harness-final'
node --env-file-if-exists=.env scripts/verify.mjs --suite harness --merge
Remove-Item Env:AUTO_AGENT_REPORT_DIR
node --env-file-if-exists=.env scripts/verify-feedback.mjs
node --env-file-if-exists=.env scripts/verify-feedback.mjs --holdout
node scripts/score-harness.mjs
~~~

汇总见 `output/harness-report/summary.json` 和 `output/harness-feedback-heldout/report.json`。将盲听导出的文件作为第五个及后续参数传入，按原分组密钥计算 `listening.json`。只统计已选择偏好的配对，留空时不计分。同一次盲听请保留原始输出目录与密钥。

~~~powershell
node scripts/score-harness.mjs output/harness-baseline output/harness-final output/harness-feedback-final output/harness-report ratings.json
~~~
