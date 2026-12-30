# 自定义转录服务,并移除 Whisper 转录

日期:2026-12-25。状态:已批准(2026-12-25)。fork 自有功能,不涉及上游。

## 为什么做

转录服务现在由部署时的环境变量决定,换一次就要重新部署。用户会用两种方式跑模型:**自己部署开源模型**
(在另一个独立项目里做)和**调用公开 API**。本项目只负责调用一个可配置的地址,不关心模型跑在哪里。

使用者是用户自己和团队,不公开发布、不商用。

## 目标

1. 管理员在设置页填地址、模型、API Key,保存后新的转录立即生效,不用重新部署。
2. 自建服务和兼容的公开 API 走同一套代码。Voice Gateway 的接口不同,单独加一个适配(见第九节)。
3. 字幕、点击跳转、按文字剪辑、说话人这些现有功能,在服务能提供数据时照常工作。
4. 移除本项目里的 Whisper 转录;那个容器只保留抽关键帧和渲染材料页。

## 不做

- **实时字幕**(Amazon Transcribe Streaming)和**桌面端会议片段**不变,仍走现有服务。
- 桌面编辑器的本地字幕模型、开发者 API 的转录不变。
- 不部署任何模型,不提供 GPU 资源。
- 除 Voice Gateway 外,不做专用适配(包括阿里云百炼)。其他不兼容 OpenAI 接口的厂商以后单独加。
- 不自动重转旧视频。
- 品牌改造是另一件事,不在这里做。

## 不能发生

- 自定义服务失败时**悄悄改用** Amazon Transcribe,把录音发到用户没选的地方。
- API Key 出现在前端响应、日志或错误信息里。
- 切换服务后,重试却读到旧服务留下的结果。

## 现状

- `apps/web/workflows/transcribe.ts` 的 `selectTranscriptionBackend()` 只看环境变量,依次选
  Amazon Transcribe、Whisper、AssemblyAI。线上是 `TRANSCRIPTION_BACKEND=transcribe`。
- 该 workflow 有两个入口:`transcribeVideoWorkflow`(字幕 + 剪辑用词表)和
  `backfillEditTranscriptWorkflow`(只补剪辑用词表)。两者都要支持自定义服务。
- 三种服务的结果都转成同一个逐词结构(`WhisperResult`),后面的纠错、错词修正、VTT、剪辑词表共用。
- 送去转录的临时音频**格式不固定**:常规路径是 128 kbps MP3;边录边传的快速路径
  (`extractAudioFromSegmentsImpl`)存的是分片 MP4,却同样叫 `audio-temp.mp3`。Amazon Transcribe 能认,
  外部服务不一定。
- Whisper 不会自动回退:Transcribe 失败时,视频直接标记为 `ERROR`。README 的说法有误。

## 方案选择

| 方案 | 取舍 | 结论 |
|---|---|---|
| **A. 统一用 OpenAI 兼容接口** | 一套代码覆盖自建服务和兼容 API;不兼容的厂商接不了 | **用户选定**;后来用户提出还要用 Voice Gateway,为它加一个适配 |
| B. 每家厂商单独适配 | 能用各家独有功能;每加一家都要改代码并部署 | 不选,代码里留出位置 |
| C. 只对接用户自己的网关 | 这边最简单;用公开 API 也得先部署网关 | 不选 |

## 一、接口约定

自建服务按这一节实现即可接入。

### 请求

`POST {baseUrl}/audio/transcriptions`,`multipart/form-data`。`baseUrl` 包含版本前缀,例如
`https://api.groq.com/openai/v1`。

| 字段 | 值 |
|---|---|
| `file` | 16 kHz 单声道 64 kbps MP3,带 `.mp3` 文件名 |
| `model` | 设置里的模型名 |
| `response_format` | `verbose_json` |
| `timestamp_granularities[]` | `word` 和 `segment` 各一个 |
| `language` | ISO 639-1 代码;组织设为自动识别时不发送 |
| `prompt` | 组织词汇表里的词;见"词汇表" |

设置了 Key 时带 `Authorization: Bearer <key>`;没设置则不带这个请求头。

### 响应

```json
{
  "language": "chinese",
  "duration": 12.4,
  "text": "今天先定发布时间。好的。",
  "segments": [{ "start": 0.0, "end": 3.1, "text": "今天先定发布时间。" }],
  "words": [{ "word": "今天", "start": 0.0, "end": 0.4, "speaker": "A" }]
}
```

- 时间单位是秒,从本次上传的音频开头算起。
- `words[].speaker` 是本项目的**扩展字段**,可选。标准 OpenAI 逐词结果没有它。标签在一次请求内一致
  即可,叫什么都行。
- `language` 可能是 `zh`,也可能是 `chinese`,两种都要认。无法识别的值按未知处理。
- 忽略不认识的字段。

### 归一化

结果统一转成现有的逐词结构:

1. **有 `words`**:直接用。标准 Whisper 的逐词结果常不带标点,而 `segments[].text` 里有。带 `segments`
   时按文字顺序对齐,把标点补回前一个词;对不上的分句保持原词,不丢词、不改时间。
2. **只有 `segments`**:在句内估算。中文、日文按字,其他语言按空格分词,按字符数分配这一句的时长。
3. **两者都没有**:报错"服务没有返回时间戳",不保存结果。
4. 时间不合法(非数字、结束早于开始)的词丢弃;`words` 非空却全部不合法时按错误处理。
5. `words` 和 `segments` 都存在但为空,且 `text` 为空,表示没有人声,走现有的 `NO_AUDIO` 状态。

**繁简**:Whisper 类模型常输出繁体。现有的 `apps/whisper-server/src/simplified.py` 会随 Whisper 转录一起
删除,所以在 web 端归一化时做同样的转换:语言为中文时只转字形(`t2s`),不替换地区用词。如果组织的
语言设置将来区分繁体,再加开关。

### 词汇表

- 组织词汇表的词拼进 `prompt`,最多约 200 token(Groq 上限为 224),按原顺序放,超出的不发。
- 设置里有开关"发送词汇表",默认打开,因为部分模型不接受 `prompt`。
- 纠错规则和错词修正在转录之后执行,对任何服务都照常生效。

## 二、音频准备与长录音

发送前先把临时音频下载到本地,统一转成 16 kHz 单声道 64 kbps MP3。这样两条路径的格式一致,快速路径
也能照常使用,而且同样的文件上限能装下约两倍时长(25 MB 约 52 分钟)。只有自定义服务这样做,不改
Amazon Transcribe 的输入。

设置里有两个上限:**单次最大文件**(默认 25 MB)和**单次最长分钟数**(默认不限)。录音未超过时整段
发送;超过时用现有的 `planTranscribeChunks` 切段,相邻两段重叠 60 秒,最多 3 段并行。

- 文件上限按实际字节数和时长换算成秒,留 5% 余量。
- 时长以转码后的本地文件为准,不依赖视频记录。`probeMediaDurationSeconds` 是按远程地址写的,容器里的静态
  FFmpeg 打不开 S3 的 HTTPS 地址,所以要在本地文件上探测。
- 拼接时在重叠区中点交接。重叠区内两段都有说话人时,沿用 `matchSpeakers` 的办法对应标签。
- 重叠区里没开口的人,在下一段可能变成新说话人。这一版接受这个限制;自建服务可调大上限,整段处理。
- 切段计划允许的最短段为 3 分钟,上限设得更小时在保存设置时拒绝。

`aws-transcribe-sync.ts` 的合并函数接收的是 AWS 类型。实现时抽出与厂商无关的部分共用,Amazon Transcribe
的行为和现有测试不能变。

## 三、超时、重试和结果复用

- 单次请求超时 = `max(10 分钟, 2 × 该段时长)`,上限 4 小时。Node 自带 `fetch` 等响应头默认 5 分钟就会
  断开,必须显式调大。
- `408`、`429`、`5xx` 和网络错误:可重试,交给 workflow step 现有的重试。`429` 带 `Retry-After` 时抛
  `RetryableError` 并设置 `retryAfter`(仓库里已有先例),不在 step 里干等;重试时重新读取 Key。
- 其他 `4xx`:配置或请求有问题,用 `FatalError` 立即失败。
- 不跟随重定向,避免把 Key 和录音带到别的地址。
- **失败后不改用其他服务。** 视频标记为 `ERROR`,用户在 Transcript 标签页用现有的重试按钮重试。

每段成功的结果和最终合并结果都存到 S3,step 重试时跳过已完成的段,不重复付费。对象名包含
**配置指纹**:服务类型、`baseUrl`、模型、语言、切段上限、词汇表开关和格式版本的哈希,不含 Key。换了服务或模型,旧结果
自然不会被复用。各段的临时音频和分段结果在成功后删除。

workflow 开始时读取一次配置(不含 Key),整个 workflow 都用这一份。Key 只在
step 内部读取和解密,**不能作为 step 的参数或返回值**,否则会写进 workflow 的持久化记录。
读取 Key 时如果发现地址已不是开始时的那个,或自定义服务已停用,就以 `FatalError` 结束,不把新 Key 发给旧
地址;用户重试即按新配置执行。

## 四、配置存储

新表 `organization_transcription_services`,每个组织每种服务类型一行,两种配置可以同时保存:

| 列 | 说明 |
|---|---|
| `organizationId`、`kind` | 联合主键;`kind` 为 `openai` 或 `voice-gateway` |
| `active` | 是否启用,同一组织最多一行为真,切换在一个事务里完成;都关掉即回到部署默认服务,配置保留 |
| `baseUrl`、`model` | 明文;Voice Gateway 的 `model` 存识别方式 `lambda` 或 `gpu` |
| `encryptedApiKey` | 可空,用现有的 `encrypt()`(`DATABASE_ENCRYPTION_KEY`) |
| `maxUploadMb`、`maxChunkMinutes` | 后者可空 |
| `sendVocabulary` | 布尔 |
| `lastTest` | JSON:时间、是否通过、检测到的能力、被测配置的指纹 |
| `updatedByUserId`、`createdAt`、`updatedAt` | |

不放进 `organizations.settings`,因为那个 JSON 会随组织信息发给前端。表结构改完跑 `bun run db:generate`,
提交生成的迁移。

选择顺序:视频所属组织(`videos.orgId`)启用了自定义服务就用它,否则沿用部署默认的 Amazon Transcribe
或 AssemblyAI。

`isTranscriptionConfigured()` 仍只看环境变量。线上始终为真,所以不影响本部署。一个完全没配默认服务的
实例,只靠自定义服务无法启动转录;这一版不支持,写进部署文档。

## 五、设置页

放在现有的 Settings → Organization → Transcription 页面顶部,英文文案,与周围一致。

```text
Transcription service
  (•) Amazon Transcribe            deployment default
  ( ) Custom service               OpenAI-compatible
  ( ) Voice Gateway

  Base URL        [ https://asr.example.com/v1            ]
  Model           [ large-v3                              ]
  API key         [ Saved · ends in 3f9a       ] [Replace] [Remove]
  Max upload      [ 25 ] MB     Max length  [    ] minutes
  [x] Send vocabulary as a prompt

  [ Test ]   Word times ✓   Speakers ✗   Punctuation ✓   4.2 s
             "今天先定发布时间。好的。"
                                                         [ Save ]
```

- 所有成员可看服务类型、地址和模型;只有 owner 和 admin 能改、能测试,沿用词汇表接口的权限检查。
- 接口只返回"已设置"和 Key 的末四位;Key 不足 12 位时不返回末四位。
- **改了 `baseUrl` 的主机就必须重新输入 Key。** 否则有人能把地址指向自己的服务器,套出已保存的 Key。
  保存和测试接口都在**服务端**强制检查,协议或端口变了也算,界面提示只是辅助。
- **启用自定义服务前必须测试通过**,且通过的配置与要保存的一致。
- 词汇表区块现在只在部署默认是 Amazon Transcribe 时显示,这个条件不变。启用自定义服务后加一句说明:
  词汇会作为提示发送,"Active" 状态只针对 Amazon Transcribe。

### 测试

用仓库自带的一段约 15 秒、两人对话、中英混合的音频走同一段客户端代码,超时 50 秒(本项目前面的 CloudFront 60 秒就会断开)。显示:

- 识别出的文字和耗时
- 是否有逐词时间;只有分句时间时提示"词的位置为估算"
- 是否返回说话人;没有时提示"字幕不会显示谁在说话"
- 失败时给出 HTTP 状态和服务返回内容的前 300 字,先去掉可能出现的 Key

完全没有时间戳算不通过。没有说话人只提示,不阻止启用。音频必须是自己生成或许可明确的素材。

### 地址限制

- 公网地址必须是 `https`。
- 允许内网地址(RFC 1918 和解析到内网的域名)使用 `http`,因为自建服务可能在同一 VPC 或对等网络里。
- 始终拒绝本机地址、链路本地地址(包括 `169.254.169.254` 和 `169.254.170.2`)及对应的 IPv6 地址(包括落在
  内网段里的 EC2 元数据地址 `fd00:ec2::/32`)。
  保存和每次请求时都检查解析后的 IP,并连接到检查过的那个 IP。
- 现有的 `public-media-fetch.ts` 会拒绝所有内网地址,不能直接用,可复用它的解析和连接办法。

网络打通由部署项目负责。`cap-web` 在私有子网,经 NAT 访问公网。自建服务不要做成无认证的公网接口。

## 六、移除 Whisper 转录

自定义服务上线并验证之后,作为**单独一个改动**做。

**删除**

- `transcribe.ts` 里的 Whisper 分支,`TRANSCRIPTION_BACKEND` 的 `whisper` 选项。
- `apps/whisper-server` 的 `transcribe.py`、`diarize.py`、`simplified.py` 及其测试。
- 镜像里的 `medium` 模型、说话人识别模型,以及 `faster-whisper`、`sherpa-onnx`、`opencc` 依赖。

用户的部署项目可以先把这三个 Python 文件拿去用:它们已经能输出逐词时间和说话人。删除后也能从 git
历史里取。

**保留并改名**

- 目录 `apps/whisper-server` → `apps/media-tasks`;`TASK_MODE` 必填,只接受 `keyframes` 和
  `render-pages`。
- `startWhisperTask` → `startMediaTask`,`isWhisperConfigured` → `isMediaTaskConfigured`,环境变量
  `WHISPER_*` → `MEDIA_TASK_*`,`deploy.sh --with-whisper` → `--with-media-tasks`。
- 共用的逐词类型 `WhisperWord` / `WhisperResult` 改名为 `TranscriptWord` / `TranscriptResult`,移出
  `whisper.ts`。
- **不改** CDK 逻辑 ID 和 ECR 仓库,避免重建资源。容器名 `whisper` 也不改,因为它和
  `containerOverrides` 必须同时变,改名没有实际收益。

任务定义用 `latest` 镜像,而新旧 web 会短暂并存。新镜像对抽帧和渲染的参数保持不变,所以先推镜像、
再更新 web 是安全的。`isTranscriptionConfigured()` 不再把这个容器算作转录服务。

更正 README、`DEPLOY.md` 和 runbook 里关于 Whisper 回退的描述,以及 `cap-stack` 相关测试。

## 七、公开 API 的情况(2026-12-25 查官方文档)

| 服务 | 能否接入 | 说明 |
|---|---|---|
| Groq `whisper-large-v3`、`-turbo` | 能 | 支持 `verbose_json`,`word` 和 `segment` 可同时要;文件上传 25 MB;文档未提说话人 |
| OpenAI `whisper-1` | 暂时能 | 官方文档称将于 **2027-02-26 停用** |
| OpenAI `gpt-4o-transcribe-diarize` | 不能 | 用 `diarized_json` 格式;同一天停用 |
| OpenAI `gpt-transcribe`(官方推荐的替代) | 看来不能 | 文档写明逐词时间戳只支持 `whisper-1` |

自建 Qwen3-ASR 就绪之前,可以**先用 Groq 验证整条链路**。要说话人,目前得靠自建服务。接入前仍以测试按钮的结果为准。

## 八、首选模型:自建 Qwen3-ASR

用户选定 Qwen3-ASR,在本项目之外自己部署。本项目不需要为它加代码,部署出来的服务满足第一节的约定即可。

**直接运行 `vllm serve Qwen/Qwen3-ASR-1.7B` 不满足约定**:按 2026-12-25 的 vLLM 主分支源码,它对这个模型
会拒绝 `verbose_json`。模型本身只出文字,所以外面要包一层服务:

```text
音频 → 切段(≤5 分钟) → Qwen3-ASR 出文字 → Qwen3-ForcedAligner-0.6B 出逐词时间
     → 说话人识别 → 合并成第一节的 JSON
```

部署项目需要做到:

- 切段对调用方不可见:返回的时间从整个文件开头算起。切点尽量选在停顿处。
- `segments[].text` 保留带标点的原文。对齐模型给的是字或词的时间,标点由本项目按 `segments` 补回。
- 对齐模型支持中、英、粤、日、韩、法、德、意、葡、俄、西 11 种语言。其他语言只返回 `segments`,这边会
  按句估算。
- 说话人识别对**整个文件**做一次,再按时间把标签写到 `words[].speaker`,这样长录音的标签前后一致。可以
  从本项目的 `diarize.py` 开始。没有这一步也能接入,只是不显示说话人。
- `prompt` 作为模型的上下文传入,词汇表就能起作用。
- 单次上传上限尽量放大(例如 500 MB),设置页的"单次最大文件"同步调大,避免这边再切段。
- 处理长录音时连接会长时间没有数据,负载均衡和反向代理的空闲超时要大于最长处理时间。
- 服务要有认证,不要开放成无认证的公网接口。

**阿里云百炼托管版这一版不接。** `qwen3-asr-flash-filetrans` 是提交任务再轮询的专用接口,不是 OpenAI 格式;
有 OpenAI 兼容模式的 `qwen3-asr-flash` 不返回时间戳。以后要用,再单独加适配,并先确认录音可以发到阿里云。

## 九、Voice Gateway 适配

Voice Gateway 不提供 OpenAI 格式的接口,所以单独加一个客户端(`apps/web/lib/transcription/voice-gateway.ts`):上传录音、
提交任务、轮询、取结果。

- 拿到任务 ID 后立即保存。step 重试时先查状态,不重复上传。
- 用 workflow 的 `sleep` 等待,不占着一个 step,最多等 4 小时。
- 不切段,识别方式只给 `lambda`(默认)和 `gpu`。
- 预签名上传地址只允许 `https`,请求不带 API Key。
- 没有逐词时间,按第一节"只有 `segments`"估算,段内每个词的位置可能偏。
- 录音会在它那边另存一份,本项目删视频时删不掉那一份。

## 十、验证

- 快速路径的分片 MP4 和常规 MP3 都能转码并成功发送。
- 单元测试:响应归一化(逐词、仅分句、无时间戳、无人声、标点补回、繁转简、语言名)、切段与拼接、
  指纹、地址限制、Key 不外泄。
- 用真实的本地 HTTP 服务测客户端:超时、`429`、`4xx`、重定向、分段后中途失败再续。
- 接口测试:非管理员不能改;换主机必须重输 Key;未测试不能启用。
- 现有 Amazon Transcribe 测试全部照常通过。
- 上线后实测:一段短中文、一段 30 分钟以上的录音、一段无人声的录音,分别检查字幕、跳转、剪辑和 AI
  总结;关掉自定义服务后确认回到 Amazon Transcribe。
- Whisper 移除后:新视频能生成画面时间线,PPT 材料能渲染,生成文件有预览。

## 十一、顺序

1. 逐词结构与合并函数抽出共用,行为不变。
2. 客户端、归一化、切段。
3. 数据表、接口、设置页、测试按钮。
4. 接入两个 workflow 入口,部署并实测。
5. Voice Gateway 适配,部署并实测。
6. 移除 Whisper 转录并改名,单独部署。

## 留给实现者

模块划分、哈希算法、标点对齐的具体算法、繁简转换库、测试音频内容、界面细节。前提是不违反上面的约定。
