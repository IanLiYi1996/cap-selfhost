# AWS 自建部署运维手册

> 部署到**新账号**请看 [`infra-aws/DEPLOY.md`](../../infra-aws/DEPLOY.md)(脚本 `infra-aws/scripts/deploy.sh`)。
> 本手册里尖括号内的值(安全组、用户池等)换成你自己实例的;日常更新也可以直接重跑那个脚本。

面向已经部署好的实例。设计文档在 `design/superpowers/specs/2026-08-17-cap-aws-selfhost-design.md`，
实施计划在 `design/superpowers/plans/2026-08-17-cap-aws-selfhost.md`。

## 部署命令

**两个 context 参数都是必需的。** 漏掉 `cfVpcOriginSgId` 会让 ALB 的入站规则消失，
CloudFront 随即对所有请求返回 504——而且 `cdk deploy` 会成功，不会报错。

```bash
cd infra-aws
export CAP_CLOUDFRONT_PUBLIC_KEY="$(cat ~/.cap-cf-keys/public_key.pem)"
CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text) bunx cdk deploy \
  --output cdk.out.deploy \
  -c cfVpcOriginSgId=<cloudfront-vpc-origin-sg-id> \
  --require-approval never --outputs-file outputs.json
```

`--output cdk.out.deploy` 不是可选的洁癖：如果别的进程同时在读默认的 `cdk.out`
（例如有人在跑 `bunx vitest run`，每个 CDK 测试都会 synth 一次栈），deploy 会以
"Other CLIs are currently reading from cdk.out" 中止，**并且返回退出码 0**。

`cfVpcOriginSgId` 的值可以这样查（它是 AWS 在首次创建 VPC origin 时自动建的托管安全组）：

```bash
aws ec2 describe-security-groups \
  --filters Name=group-name,Values=CloudFront-VPCOrigins-Service-SG \
  --query 'SecurityGroups[0].GroupId' --output text --region us-east-1
```

### 首次部署到空账号时

服务需要镜像才能健康，镜像又需要 App CloudFront 的域名（`NEXT_PUBLIC_WEB_URL`
是构建期烧进产物的）。用 `-c skipTasks=true` 打破这个循环：

1. `cdk deploy -c skipTasks=true -c cfVpcOriginSgId=...` — 两个服务以 0 任务建成，栈快速完成
2. 从 `outputs.json` 取 `AppUrl`，构建并推送镜像（见下）
3. 不带 `skipTasks` 再部署一次 — 任务扩到 1 并拉取镜像

镜像已存在时不需要 `skipTasks`。

## 构建镜像

```bash
./infra-aws/scripts/build-images.sh <account> <web-repo> <media-repo> <web-url> [media-tasks-repo]
```

**不要用管道接 `tail`**。脚本内部有 `set -euo pipefail`，但外层管道会吞掉它的
退出码，失败的构建会显示成 exit 0。重定向到文件再看：

```bash
./infra-aws/scripts/build-images.sh ... > /tmp/build.log 2>&1; echo "EXIT: $?"
```

cap-web 必须带真实的 `NEXT_PUBLIC_WEB_URL` 构建。用上游发布的 ghcr 镜像会把
`localhost:3000` 内联进所有分享链接和嵌入代码——`apps/web/Dockerfile` 原本把它写死成
ENV，我们改成了 ARG。

第五个参数（媒体任务仓库）是可选的；省略时跳过这个镜像。镜像约 1.4 GB（主要是 LibreOffice 和字体），
只有改了 `apps/media-tasks/` 才需要重建。

**媒体任务在 AWS 里仍然叫 Whisper。** 2026-12 移除了 Whisper 转写，`apps/whisper-server` 改名为
`apps/media-tasks`，只剩抽关键帧和渲染页面。但 CDK 构造 ID、ECR 仓库、栈输出 `WhisperRepositoryUri`、
容器名和日志组**故意没改**：改了会重建资源，或让部署过程中启动的任务找不到容器。安全组的描述也不能改，
改了同样会重建。

部署后怎么验:传一段带画面变化的视频,媒体任务日志应有 `wrote N frames`;给它传一份 PPT 材料,应有
`rendered N of M pages`;在 Ask 里让它生成 PPT,应再出现一条 `rendered`,回答下面能预览。2026-12-28 部署后四项
(含 Amazon Transcribe 转写)都验过。**回滚到旧的 cap-web 时要连同任务定义一起回滚**:旧代码只认 `WHISPER_*`,
新代码只认 `MEDIA_TASK_*`,不匹配时不报错,只是没有画面时间线和材料页图。

**web 镜像构建突然失败、报 postcss / `__turbopack_context__.a is not a function`,先清 build cache。**
`apps/web/Dockerfile` 挂了一个持久的 Bun 安装缓存
(`--mount=type=cache,id=bun-1.4.4,...`)。那个缓存里一旦有包损坏,`bun install --frozen-lockfile`
会装出一棵坏的 node_modules,构建就**稳定复现**地失败,而且报错指向 postcss / source map,
和你改的代码毫无关系(症状里还会出现 `failed to read input source map`)。

```bash
docker builder prune -af   # 会清掉 cache mount
```

判断依据:错误位置和你的改动无关,且**上一次构建成功、期间没有改过 `bun.lock`**。
实际踩过一次:改的是三个 `.ts` 文件,报错却在 `postcss.config.js`。

**以下是 2026 年自建 Whisper 时期的说话人分离实测,代码已移除。** 结论对选转写服务仍有用:单个远场
麦克风录多人时,说话人标签普遍不可靠。

**固定阈值聚类在长录制上不可用。** 固定阈值聚类的失效方式不是"报错",
而是**凭空造说话人**,而且越长越糟。拿真实素材实测(真值 4 人):

| 录制时长 | 自动检测出的说话人数 |
|---|---|
| 57 秒参考音频 | 4(正确) |
| 31 分钟 | 24 |
| 50 分钟 | 62(阈值 0.75)/ **80**(阈值 0.65) |

**四种修补都试过、都不行,不要再试:**

- 提高阈值:0.75/0.80 在 31 分钟上仍是 23–24 类,而 0.80 会把 4 人参考音频压成 3
- 提高 `min_duration_on`:24 → 14 类,但**丢掉 16% 的真实语音**,前几名占比毫无变化
- 指定真实人数(`num_clusters=4`):出 4 个标签,但占比塌成 88/5/4/2,把其他人吸进主簇
- **换聚类算法**:自己用 `SpeakerEmbeddingExtractor` 提嵌入(不需要 torch),换成
  scikit-learn 的层次聚类(cosine + average linkage),n=4 得到 **91/5/4/0**,自动模式
  th=0.7 得到 13 类 —— **比原来更差**

### 根因:单个远场麦克风下,嵌入是按"离麦克风多远"聚的,不是按人

两种完全不同的聚类算法(贪心、层次)在同一批嵌入上都收敛到"一簇占九成",所以问题**不在
聚类算法,在嵌入本身**。在那段 50 分钟、同一房间 4 人的录制上直接量:

```
366 段可嵌入语音,平均 7.6 秒(长度足够),语音覆盖 46.4/50.3 分钟 = 92%

两两余弦距离:  p5 0.204   中位数 0.692   p95 0.936
silhouette (n=2..5):  +0.26 / +0.22 / +0.27 / +0.25

按 n=4 聚类后,每簇的平均电平:
  cluster 0: 287 段, 42.4 分钟, -31.4 dBFS   ← 91% 的语音
  cluster 1:  53 段,  1.9 分钟, -24.7 dBFS   ← 比它响 7 dB
  cluster 3:  25 段,  2.2 分钟, -30.3 dBFS
```

分得开的音频,距离分布应该是双峰的(同人 0.1–0.3、不同人 0.6+);这里中位数 0.692、
只有 5% 的配对接近,silhouette 也只有 0.2 出头 —— 嵌入是散开的噪声,不是四个紧密的团。

**决定性的一条:唯一被干净分出来的簇是最响的那簇(离麦克风最近的人),只占 1.9 分钟,
其余三人全挤进同一簇。** 同房间同麦克风,较远的几个人共享完全相同的房间混响和信道特征,
而 CAM++ 是在近场语音上训练的,嵌入被信道特征主导、压过嗓音差异。这就是语音领域的
single distant microphone 问题。

**换 pyannote.audio 会好一些但不解决问题。** 它的嵌入模型(WeSpeaker ResNet34)训练时加了
混响增强,对远场更鲁棒;但公开的 AMI 单远场麦克风基准上,即使最好的系统 DER 也在 25–30%,
即约四分之一的时间标错人。代价是镜像 2.71 → 约 5 GB、diarization 从 0.09× 掉到 1–3× 实时
(50 分钟录制从 6 分钟变成 50–150 分钟)。**投这个代价前先想清楚"四分之一标错"能不能用。**

真正有杠杆的是采集方式:让每个人从自己的设备接入通话,各自经过独立通道,信道差异反而帮忙。
桌面阵列麦克风会改善一些,但仍是单一混合轨。

**注:左右声道相关系数 1.0000 只说明是单声道源,不能推出"其他人没被录到"。**
一个房间里一支麦克风录 4 个人,本来就是 1.0000,而 4 个人的声音都在文件里。判断
System Audio 有没有开可以用它,但不要据此判断说话人是否被采集到:

```bash
ffmpeg -v error -i <audio> -t 300 -ac 2 -ar 16000 -f s16le /tmp/st.raw -y
# 相关系数 1.0000 → 单声道源(可能是"只有麦克风",也可能是"同房间一支麦克风")
```

说话人是通过 **VTT 里的 `Speaker A:` 前缀**传下去的 —— 这是唯一的通道,因为字幕面板和
AI 摘要都读 `transcription.vtt`。不用 WebVTT 的 `<v A>` 语音跨度,因为 `parseVTT` 是手写的、
不处理标签,会把 `<v A>` 原样显示出来。

**自定义转录服务的中文会被转成简体**(`lib/transcription/normalize.ts`),只换字形、不替换地区词汇,
非中文不转。

## 用户管理

自助注册已关闭（`AllowAdminCreateUserOnly: true`），只能管理员创建：

```bash
POOL=<user-pool-id>   # stack 输出 CognitoIssuer 的最后一段
aws cognito-idp admin-create-user --user-pool-id $POOL \
  --username <邮箱> \
  --user-attributes Name=email,Value=<邮箱> Name=email_verified,Value=true \
  --message-action SUPPRESS --region us-east-1
aws cognito-idp admin-set-user-password --user-pool-id $POOL \
  --username <邮箱> --password '<密码>' --permanent --region us-east-1
```

`--message-action SUPPRESS` 是因为没有配置邮件发送，欢迎邮件发不出去。

**`email_verified=true` 不能省。** 登录走的是上游的通用 OIDC provider(`OIDC_ISSUER` 指向这个
用户池),它要求 ID token 里 `email_verified` 严格等于 `true`,否则拒绝登录并跳到
`/login?error=OidcEmailUnverified`。漏了的用户补上:

```bash
aws cognito-idp admin-update-user-attributes --user-pool-id $POOL --username <邮箱> \
  --user-attributes Name=email_verified,Value=true --region us-east-1
```

2026-11 之前用的是 fork 自己加的 `CognitoProvider`(provider id `cognito`)。切换后老用户第一次
登录时会按已验证邮箱自动关联到原来的 user,`accounts` 表里留一条 `cognito` 的旧记录,无害。

## 部署后需要手工填的两个 secret

CDK 建的是空壳，值必须手工写入。原因分别是：CloudFront 私钥必须与 CDK 里的公钥配对，
而 `DATABASE_URL` 若在 CDK 里拼装会把明文密码落进 ECS task definition。

`DATABASE_URL` 的形式（注意 `ssl=Amazon%20RDS`，见下节）：

```
mysql://capadmin:<urlencoded-password>@<aurora-endpoint>:3306/cap?ssl=Amazon%20RDS
```

## 转写后端:Amazon Transcribe

2026-11 起批处理转写走 **Amazon Transcribe**(`TRANSCRIPTION_BACKEND=transcribe`,CDK 里给 cap-web 设的)。
拿两场真实中文会议(64 / 80 分钟)和 Whisper medium 对比过:

| | Whisper medium(CPU) | Amazon Transcribe |
|---|---|---|
| 耗时 | 约 1 小时 / 1 小时 45 分 | **6 / 7 分钟** |
| 说话人 | 48 / 91 人(只能丢弃) | **4 / 7 人**,占比合理 |
| 标点 | 64 分钟那段一个都没有 | 完整 |
| 中文术语 | "工单"写成"公单""功单" | 正确 |
| 中英混说 | **好**(Agent、GraphRAG、schema) | 弱:写成 gent / MOC,甚至漏掉 |
| LLM 盲评(24 个时间窗) | 10 | 14 |

成本约 $1.44 / 小时音频。代码在 `apps/web/lib/aws-transcribe.ts`,结果映射成
`TranscriptResult` 形状,下游字幕 / 总结 / 问答不变。

- **任务名**按视频和用途固定:`cap-<videoId>-transcript-v1` / `cap-<videoId>-edit-transcript-v1`;输出写到
  `<userId>/<videoId>/transcribe.<purpose>.v1.json`,存在就直接复用(重试、两条转写路径都收敛到同一个任务)。
  失败的或输出被删掉的任务会被删除后重开。**要强制重转**:删掉这个输出文件,再在分享页点 Retry。
- **语言**:始终自动识别,候选 `TRANSCRIBE_LANGUAGE_OPTIONS`(默认 `zh-CN,en-US`)。视频的"AI 语言"设置是
  总结用的语言、不一定是说话的语言,所以只加入候选、不强制。
- **IAM 的坑:`StartTranscriptionJob` 没有资源级权限**(服务授权参考里资源类型为空),按任务 ARN 收窄会直接
  AccessDenied。现在是 `Resource: *` + 条件 `transcribe:OutputBucketName = 录像桶`;Get / Delete 收窄到 `cap-*`。
- 用户自配 S3 桶的视频不支持(输入输出都按本桶读写)。
- **默认走同步 API `TranscribeAudio`**(`lib/aws-transcribe-sync.ts`),失败或语言不支持时回落到上面的批处理任务。
  实测 30 分钟中文会议:同步 25 s / 批处理 187 s;15 个 2 分钟窗盲评同步赢 10、批处理赢 4,主要赢在中英混说
  (mockup、finalized、Kevin)和业务词(预诊断、服务商);64 分钟会议同步 43 s。
  - 单次最多 1 小时:超过的录音在 web 容器里用 ffmpeg 无损切成 ≤59 分钟、互相重叠 60 s 的块(临时文件
    `transcribe-chunk-<purpose>-<n>.mp3`,转完删除),并发 3 个请求。拼接时在重叠段中点交接;说话人标签每块
    独立,先按重叠段里"同时说话时间最长"配对;重叠段里没开口的人这样配不上(90 分钟会议实测 4 人被拆成 10 个),
    所以再发一个"声纹桥"请求:每个说话人取最长的 2 段(≤12 s)拼成一条 WAV 再做一次分离,样本被标成同一个人、
    且从没在同一块里同时出现过的,合并。同一会议合并后与批处理的 4 人一一对应,总耗时不变(57 s)。
  - 结果仍按批处理的 JSON 格式写到同一个 `transcribe.<purpose>.v1.json`,复用 / 强制重转方式不变。
  - 语言:同步 API 只支持 de/en/es/fr/it/ja/ko/pt/zh-CN/zh-HK/zh-TW(用 `en` 而不是 `en-US`);候选里有别的
    语言就整条走批处理。词典直接按名字引用组织词典(内联 Phrases 每种语言最多 100 个,不用)。
  - 连续的纯标点(块尾偶尔出现一串"，。，")只保留第一个。
  - IAM:`transcribe:TranscribeAudio` 没有资源类型,`Resource: *`;读 S3 用任务角色自己的权限。
  - 关掉:`TRANSCRIBE_SYNC=false`。

### 自定义转录服务(组织设置 → Transcription)

owner / admin 可以把新录音的转录换成自己的服务,保存后立即生效,不用部署。设计见
`design/superpowers/specs/2026-12-25-custom-transcription-service-design.md`,代码在 `apps/web/lib/transcription/`。

| 选项 | 填什么 | 说明 |
|---|---|---|
| Custom service | OpenAI 兼容地址(含 `/v1`)、模型名、API Key | 必须支持 `verbose_json` 并返回时间戳。超过"单次最大文件"的录音自动切段 |
| Voice Gateway | `FrontendUrl`、`X-Mcp-Api-Key` 的值、Lambda 或 GPU | 提交任务后每 15 秒查一次,最多等 4 小时 |

- **失败不会回退。** 自定义服务出错时视频标记为 `ERROR`,录音不会发到 Amazon Transcribe。
- **必须先点 Test 且通过,才能启用。** 改了地址的主机、协议或端口,要重新输入 Key。
- **地址:** 公网必须 `https`;同 VPC 的内网地址可用 `http`;本机、链路本地和实例元数据地址一律拒绝。
- **Voice Gateway** 会另存一份录音,默认 7 天后过期,在这里删视频不会删掉那一份。
- **不受影响的部分:** 实时字幕、桌面端会议片段、开发者 API 仍走原来的服务。
- **没有部署默认服务的实例不能只靠自定义服务。** `isTranscriptionConfigured()` 只看环境变量,都没配时转录不会启动。
- Voice Gateway 不给逐字时间,每段内的词位置是估算的,按文字剪辑可能偏。OpenAI 兼容服务未实测。
- **结果复用:** 存在 `<userId>/<videoId>/transcription-<purpose>/`,文件名带配置指纹。换地址、模型或语言会重新转;
  要强制重转同一配置,先删掉这个目录。
- Key 用 `DATABASE_ENCRYPTION_KEY` 加密存在 `organization_transcription_services` 表,不进日志和 workflow 记录。

### 自定义词典(组织设置 → Transcription)

中英混说的弱点靠组织级词典补:owner / admin 在 **Organization Settings → Transcription** 里一行写一个词,
`读法 -> 显示为` 改写法(数字和符号只能放 `->` 右边,如 `五-G -> 5G`、`C-plus-plus -> C++`)。
代码:`apps/web/lib/transcribe-vocabulary.ts`(解析、按语言拆分、生成表格格式文件,纯函数有单测)、
`lib/transcribe-vocabulary-store.ts`(S3 + Transcribe API)、`app/api/organization/transcription-vocabulary/`。

- 每种候选语言一个 Transcribe 词典 `cap-vocab-<orgId>-<语言>`;原文和词典文件在系统桶
  `system/transcribe-vocabulary/<orgId>/`。含汉字的词只进中文词典,纯拉丁字母的词进所有语言(中文词典接受
  英文词,实测 GraphRAG、Agent 都能 READY)。保存后状态 PENDING 几分钟再变 READY,期间不能再改。
- **批量转写**:开任务时只用 READY 的词典,经 `LanguageIdSettings` 按语言挂;只有中文词典、识别出英文也照常
  完成(实测)。**只对新转写生效**,已有转写要按上面"强制重转"重做。
- **实时字幕**:Transcribe Streaming 在识别出的语言没有对应词典时**整条流失败**,所以只有每种候选语言都有词典
  时才传 `VocabularyNames`(设置页会提示加一个英文词)。
- IAM:`CreateVocabulary` 无资源类型,只能 `*`;Get / Update / Delete 收窄到 `vocabulary/cap-vocab-*`。

### 听错词校对(转写后、总结前,`lib/transcript-word-fixes.ts`)

思路取自 cicada(Apache-2.0)和 voice-gateway 的"听错的词"校对(没有照抄代码):转写稿按句编号、每 60 句一批
交给 Claude Sonnet(`generation` 角色),带上组织词表,让它只报"读音相近被听成别的词 / 术语被拆成怪拼写",
返回 `{line, from, to, confidence}`。**只有过了门槛的才改**,而且只改它所在的那一句:
- 置信度 ≥ 0.6;中文:去掉共同前后缀后拼音相似度 ≥ 0.75(声母、韵母各半,n/ng 视同);
  英文:置信度 ≥ 0.8 且整词编辑距离 ≤ 2;
- 改成组织词表里的词时放宽:置信度 ≥ 0.8,整词拼音相似度 ≥ 0.5(工商师→工程师),或把中文识别出的
  怪词换成词表里的英文(A级→Agent)。
实测 90 分钟会议前 180 句:模型提了 23 条,门槛留下 7 条且都对(预诊段→预诊断、根引→根因、粒粒风行→雷厉风行…),
拦下的多是改了意思的猜测(卧室→陌生)。每批约 5-9 s;失败时原样保留转写。只跑正式转写,编辑用的转写不跑。

### 纠错规则(同一设置页 → Corrections)

词典管"认不出来",纠错管"认成了别的字"(同音字:公单→工单)。一行一条 `错词 -> 正确词`,存在
`system/transcribe-vocabulary/<orgId>/corrections.json`,最多 500 条。转写完成后在 `workflows/transcribe.ts`
里对词序列做替换(`lib/transcript-corrections.ts`):可以跨词(识别器把"工单"切成"公"+"单"也能命中),
合并后的词沿用第一个词的说话人、时间覆盖到最后一个词;英文按整词、不分大小写;同一位置最长的规则优先。
Transcribe 和自定义转录服务都生效,**只对新转写生效**;读不到规则时照常转写、不纠错。
  Transcribe 用任务角色自己的 S3 权限读词典文件。

## 视频问答(Ask 标签页)

分享页的 Ask 标签页基于视频内容回答问题,回答里的 `[mm:ss]` 可点击跳转。全部是 fork 自有代码:
`apps/web/lib/video-qa/`、`apps/web/workflows/visual-timeline.ts`、
`apps/web/app/api/videos/[videoId]/ask/route.ts`、`apps/web/app/s/[videoId]/_components/tabs/Ask.tsx`、
`apps/media-tasks/src/keyframes.py`。

**两段式:离线理解一次,问答时只读文字。** 不在提问时把原视频喂给模型(长视频超限、慢、没时间戳)。

1. 转写完成后(`transcribe.ts` 里 `queueVisualTimeline`),或老视频第一次被提问时,`ensureVisualTimeline`
   启动 `visualTimelineWorkflow`:
   - 媒体任务 `TASK_MODE=keyframes`:每秒一张 64×36 灰度图做变化检测,画面停稳后取帧,
     静止画面每 90 秒补一帧,超过 200 张时提高阈值;另每 10 秒一张网格帧供 `look_at` 用。1280px JPEG。
     实测 64 分钟录制:155 张关键帧 / 489 帧 / 35 MB。
   - 关键帧约 10 张一批,连同该时间窗的字幕交给 `generation` 模型(Sonnet 5.5),产出画面描述 +
     **原样照抄的屏幕文字**。
2. 提问时 `POST /api/videos/<id>/ask`:带时间戳的完整字幕 + 画面时间线 + 总结/章节作为一个**带缓存点的
   system 块**交给 `chat-streaming` 模型(Opus 5.5),追问走缓存读。模型可调 `look_at(start,end)` 看已存的帧
   (每次最多 6 张、每个回答最多 3 次)。

**S3 产物**(都在 `<userId>/<videoId>/` 下):`frames.v1.json`(帧索引,任务最后写,是完成信号)、
`frames/v1/*.jpg`、`visual.timeline.v1.json`、`visual.timeline.lock`(防重复启动,3 小时过期,跑完删除)。

**权限与 Q&A 开关:** 必须登录(否则 401),再走 `VideosPolicy.canView`(含视频/空间密码);字幕被隐藏
(`disableTranscript`,含空间规则)时问答一并关闭,因为回答会引用字幕。按用户的内存限流 12 次/分钟。

**整个实例要求登录才能看视频:** `CAP_REQUIRE_SIGN_IN_TO_VIEW=true`(CDK 里给 cap-web 设的)。
`decideCanView` 在所有规则之前拒绝匿名用户(reason `sign_in_required`),视频设成公开、链接"任何人可访问"、
邮箱域例外都不再放行;已登录用户照旧按原规则(私有仍私有、密码仍要输)。
**有四条路径不走 VideosPolicy,各自单独加了判断**(`lib/sign-in-required.ts`):`/api/video/og`(只给锁图)、
`getPublicShareVideo`(oEmbed / Slack 展开 / Iframely)、公开合集 `/c/[id]`、`/api/video/domain-info`。
**新增任何自己判断可见性的路径时也要调用 `isSignInRequiredToView()`**,否则就是一个匿名可见的口子。
这个开关直接读 `process.env`,不走 `serverEnv()` —— 后者校验整套 schema,而 `VideosPolicy` 会在只配了
部分 env 的测试/脚本里被构造。已签发的媒体签名 URL 最长 1 小时后失效;App 分发不缓存,无需清 CDN。

**重建画面时间线:** 删掉 `visual.timeline.v1.json`(只重做描述)或连同 `frames.v1.json` 一起删(重新抽帧),
再在 Ask 里提一个问题即可触发。若卡住,检查是否残留了 `visual.timeline.lock`。

**排查日志:** `[visual-timeline]`(帧数、批次数、保存的片段数、失败的时间窗)、
`[video-qa] <id> <model>: N steps, usage {...}`(含 `cacheReadTokens`,确认缓存生效)。
媒体任务日志组(名字含 `Whisper`)里 `wrote N frames (K keyframes)`。

**限制:** 用户自配 S3 桶的视频没有画面时间线(媒体任务角色只能访问本桶),只有基于字幕的回答;
截图类视频没有 Ask;上下文上限约 70 万字符,超过返回 413。

### 说话人真名

分享页 Transcript 标签上方的 **Speakers**(只有视频所有者看得到)。设计见
`design/superpowers/specs/2026-12-29-speaker-names-voiceprint-design.md`,代码在 `apps/web/lib/speakers/`。

- **原始字幕不变。** `transcription.vtt` 里永远是 `Speaker A:`,名字存在 `video_speaker_names`(视频 + 标签 → 人)和
  `known_people`。读字幕必须经过 `lib/speakers/transcript.ts` 的 `withSpeakerNames`,写回要用 `restoreSpeakerLabels`;
  `transcript-readers.test.ts` 会拦住漏掉的读取处。同步上游时新增的读取处也要接上。
- **建议**由 `workflows/speaker-suggestions.ts` 生成,存在 `video_speaker_suggestions`,用户点保存才生效。画面时间线做完后
  自动触发(没有画面就转录后直接触发);旧录音在面板里点 `Suggest names`。不同说话人的画面**必须放在同一次请求里**:
  只给一个人的画面时,模型会把发言框当成录制者自己。
- 模型按**画面编号**回答,不要改回列表:几十张图时它会数错,整份结果就作废(实测 9 场有 2–3 场)。发言标记有三种:
  格子边框(Teams)、「正在讲话」文字(腾讯会议)、变色的麦克风。名字旁的信号条不是发言标记,静音的人不算。
- 会议室会作为一个参会人出现,里面坐着好几个人,所以不建议会议室的名字;这些人只能手填。
- **重新转录会清掉名字和建议**(标签会重新分配)。剪辑后按说话时间重新对应,对不上的清掉并提示。剪辑过的视频不用画面线索。
- 保存名字后重写总结、重建知识库、删掉旧翻译;手改过的总结只替换标签。在设置里给人改名不重写总结。
- **声纹**:名字旁勾 `Remember this voice`(需先征得对方同意)后,`workflows/voice-samples.ts` 启动媒体任务
  `TASK_MODE=speaker-embeddings` 算出这个人的平均声纹,用 `DATABASE_ENCRYPTION_KEY` 加密存在 `video_speaker_names.voiceprint`;
  清空名字、换人、删人、删视频、重新转录都会一起删掉。同意时间在 `known_people.voiceConsentAt`。每人最多 10 份。
  - 以后出建议时,只要这个用户记住过人,就给会议里**每个标签**临时算声纹来比对。临时文件在 `system/voiceprints/`,读完即删,
    生命周期规则 1 天兜底。声纹不进日志、不进 workflow 记录、不通过 API 返回。
  - 不启动的情况:没记住任何人、没配媒体任务、没有加密密钥、视频在用户自己的桶或 Google Drive、说话不足 12 秒。
  - **People 页**(`/dashboard/people`,取代个人设置里的名单):集中确认各场的建议、管理每个人的声音、上传或现场录一段声音、
    用声音把旧录音再认一遍。上传的音频放在 `system/voiceprints/uploads/<id>/audio`,`workflows/voice-upload.ts` 算完就删,
    声纹存 `person_voice_uploads`(每人最多 5 份)。`workflows/identify-people.ts` 每次 4 场,不重跑画面和对话。设计见
    `design/superpowers/specs/2026-12-30-people-page-design.md`。
  - 分数线在 `lib/speakers/voices.ts`(`LIKELY`/`MAYBE`/`MARGIN`),来自盲测,见设计文档。**换模型或改取片段的规则时**,要重新盲测、
    改 `VOICE_MODEL`,旧声纹会自动不用,下次保存名字时补新的。
  - 取样没成功时,面板会写明这场还没加进去,并给 `Try again`(媒体任务失败、网页端重新部署都会中断取样)。
  - **回退到没有声纹的网页版本前**,先清空 `video_speaker_names` 的 `voiceprint` 和 `voiceModel`:旧代码换人时不会清掉它们,
    会把上一个人的声音留在新名字下。
  - 日志:`[speakers] <video>: stored N of M voices`、`comparing voices failed`、`storing voices failed`;媒体任务打印
    `embedded N voices`。
- 排查日志:`[speakers] <video>: N labels, M frames, V known voices, K suggestions`,日志里不写人名。
- **线上验证(2026-12-29)**:17 个建议经视频所有者核对全部正确,但提示词和规则也是看着这些录音调的,新会议上的准确率
  还没测过。用一段合成录音走过:填名字 → 字幕、总结、Ask、知识库搜索、下载(txt)、英文翻译都用名字;剪掉第一句后名字仍在
  对的人上;清空后字幕和总结恢复成 `Speaker A/B`。
- **声纹线上验证(2026-12-30)**:两段合成录音(同样两个声音、内容不同、先后相反),只记住其中一人。第二段认出了他,没同意的人没有
  提示也没存声纹;第二段保存后自动加了样本;忘记后两份都清空,重新找不再提示;`system/voiceprints/` 没有残留,日志里没有名字和向量。
  存一份约 1 分钟内完成。真人录音只在盲测里验证过,线上还没用过;界面上的 `Try again` 和 `Forget voice` 按钮只有自动测试。
- **People 页线上验证(2026-12-30)**:上传一段单人合成录音,约一分钟存好,之后导入的录音自动认出了他;两个人的、太短的、坏的
  文件都没存,原因写对了;点 Yes、单独删除一份声音正常;`system/voiceprints/` 无残留,日志里没有名字。再识别 31 场约 12 分钟。
  **没验证的**:浏览器里现场录音(自动化浏览器没有麦克风)、真人单独录音能否认出会议里的同一人、点 No、同一场连点两个 Yes 后总结补写。
- **没在线上测过**(只有自动测试):桌面端、手机端、MCP 和播放器字幕里的名字,重新转录后清除,设置里合并和改名,复制 Cap
  (已知不带名字)。

### 会议材料与问答历史

分享页右侧的 **Materials** 标签:视频所有者和**视频所属组织的成员**可以上传;删除只限**上传者本人**(且仍在组织里)、
视频所有者和组织 owner/admin(`canDeleteMaterial`);能看视频的人都能查看和下载。代码在 `apps/web/lib/video-materials/`、`app/api/videos/[videoId]/materials/`、
`workflows/material-processing.ts`。设计见 `design/superpowers/specs/2026-11-27-meeting-knowledge-design.md`。

- 格式:PDF、docx、pptx、xlsx、html/htm、md、txt、csv、tsv、json。单个 25 MB,每个视频 100 个。
- **上传时**先同步提取一次文字(`extract.ts`),材料马上可用;PDF/Word/PPT/Excel 随后进入
  `materialProcessingWorkflow`:
  1. 媒体任务 `TASK_MODE=render-pages`:LibreOffice 转 PDF(镜像里带 Noto CJK 字体)、PyMuPDF 每页渲染
     1280px JPEG 并取页文字。最多 500 页。
  2. Sonnet 5.5 每批 6 页看图写**视觉笔记**(图表数值、表格、流程图、截图)和一句话大纲;没有文字层的页
     (扫描件)直接转写。最多 300 页。
  3. 合成逐页内容写 `content.v1.json` 和 `text.txt`,清单状态 `processing` → `ready`(全程无文字为 `failed`)。
- **问答**:材料总字数 ≤ 15 万时全文进缓存上下文;超过时只放"目录"(每页一行大纲),模型用
  `search_materials`(知识库混合检索,索引没有时退回本地关键词打分)和 `read_material` 按页读;
  `look_at_material` 看页面原图。
- S3(都在 `<owner>/<video>/materials/<id>/` 下):原件、`text.txt`、`pages.v1.json`(渲染索引,最后写)、
  `pages/NNNN.jpg`、`notes.v1.json`、`content.v1.json`;清单 `<owner>/<video>/materials.v1.json`(条件写)。
  删除材料会删掉整个目录。下载一律走 `attachment` 签名 URL——上传的 HTML 绝不能在本域渲染。
- 问答历史按"视频 × 用户"存在 `<owner>/<video>/ask-history/<userId>.v1.json`,最多 60 条。
- 排查日志:`[materials] <video>/<material>: rendered N of M pages`、`…: ready, N pages, K notes`;
  媒体任务日志组里 `rendered N of M pages`。

### 纯音频 Cap(导入页的音频文件、桌面端会议录音)

- 音频(mp3/m4a/aac/wav/ogg/opus/flac)按普通上传走,原始文件存成 `raw-upload.<扩展名>`。处理工作流第一步
  `wrapAudioOnlyUpload` **只看扩展名**(视频上传不读任何字节,上游有"视频字节不经 web"的测试),在 web 容器里
  用 ffmpeg 把音频放到 640×360、1 fps 的黑画面上转成 `raw-upload.mp4`(AAC 64k 单声道,33 分钟约 27 s),
  更新 `video_uploads.rawFileKey`,然后照常走 media-server、转写、总结、知识库;原音频在处理完成后删除。
- 导入页(Dashboard → Import → File)直接接受音频;默认一个文件,**同时选两个音频**(如会议笔记的
  `you.ogg` + `others.ogg`)会从各自开头对齐混成一条:第二个存成 `raw-upload-second.<扩展名>`,键记在
  `videos.metadata.audioMixKey`,处理时 ffmpeg `amix`(按较长的那条结束)。
- 桌面端会议:`POST /api/desktop/meetings/upload {format, title?, durationSecs?}` 返回 `{videoId, rawFileKey,
  bucketId, upload: {url, headers}, shareUrl}`;桌面端 PUT 文件后调 `POST /api/desktop/meetings/upload/complete
  {videoId, rawFileKey, bucketId}`。只支持 PUT 型上传目标(本桶 S3),Google Drive 存储返回 501。
- 桌面端(`apps/desktop-gpui/src/meetings/library_upload.rs`):会议录完、drain 结束后,把**保留的**音频
  (Keep audio 开着时的 `you*.ogg` / `others*.ogg`,不碰 scratch)按各段的时间偏移混成一条 16 kHz 单声道
  Ogg/Opus(1 小时约 11 MB),调上面两个接口上传;成功后在笔记元数据 `meeting.extra.capUpload` 记
  `{videoId, shareUrl, audioMs}`,同一条笔记只有音频变长(续录)才再传一次。没登录、服务器没有这个接口
  (官方 cap.so)或套餐不允许时安静跳过。修复(repair)和空会议不上传。
  **这个改动要在 Mac 上自己编译**:这台 Linux 机器缺 ffmpeg/ALSA/Wayland 等开发库,`gpui` 又 patch 到本地的
  `../zed-cap`,只做过 rustfmt 语法检查。

## 会议知识库(Dashboard → Knowledge)

跨会议搜索与问答。代码在 `apps/web/lib/knowledge/`、`app/api/knowledge/`、`workflows/knowledge-*.ts`、
`app/(org)/dashboard/knowledge/`。

- **存储**:S3 Vectors 向量桶 `capstack-knowledge`(CDK 建,只能 IAM 访问),索引 `content-v1` 由应用首次使用
  时创建(CloudFormation 还不支持全文检索配置):1024 维 cosine,`text` 字段中文全文检索,混合检索。
  向量桶在 2026-09-30 之后创建,索引默认 ENHANCED(先过滤再检索、支持全文)。
- **Embedding**:`amazon.nova-2-multimodal-embeddings-v1:0`,文本和图片同一空间——关键帧和材料页图片直接
  按图片入库,文字问题能搜到图。
- **入库内容**:字幕(约 800 字 / 90 秒一块)、画面时间线段、关键帧图片、总结与章节、材料每页文字与页面图片。
  每个会议一份 `<owner>/<video>/knowledge.v1.json` 记录 key → 内容哈希,只重新 embed 变化的块。
- **触发**:转写完成、AI 总结完成、画面时间线完成、材料处理完成/上传/删除。历史会议:组织 owner/admin 在
  Knowledge 页面点 "Index existing meetings"(`knowledgeBackfillWorkflow`,按会议逐个跑)。
- **权限**:查询按当前组织 `orgId` 预过滤,再对每个命中的会议跑分享页同一套 `VideosPolicy.canView`,并排除
  关闭了字幕的会议。已删除视频的向量在被搜到时清掉。**任何新的检索入口都必须走 `loadViewableMeetings`**。
- **问答**:Opus 5.5,工具 `search_knowledge` / `read_meeting` / `read_material` / `look_at`,最多 12 步;
  引用写成 `cap://video/<id>?t=` / `cap://material/<id>/<mid>?page=`,前端转成分享页链接
  (`?t=` 定位;`?tab=materials&material=&page=` 打开材料对应页)。历史存在
  `knowledge/<orgId>/history/<userId>.v1.json`。
- 排查日志:`[knowledge] <video>: N chunks, E embedded, R removed, F failed`、`[knowledge-qa] … steps, usage`。
- 关掉:去掉 cap-web 的 `KNOWLEDGE_VECTOR_BUCKET`。

## 问答生成文件(Markdown / Word / PPT / Excel)与 run_python

两个问答入口(视频的 Ask、Dashboard → Knowledge)都能生成文件。代码在 `apps/web/lib/artifacts/`、
`app/api/artifacts/`、`workflows/artifact-preview.ts`、`components/artifacts/ArtifactCard.tsx`。

- **create_document**:模型只填结构(Markdown 正文、幻灯片列表、表格),服务端用 `docx` / `pptxgenjs` /
  `exceljs` 渲染,版式统一(16:9、微软雅黑、主色 #2563EB)。幻灯片可以嵌入关键帧(`frame@<秒>`)、材料页
  (`material:<文件名>#<页>`)、知识库结果图片(`S1R3`)和 run_python 画的图(`python:<文件名>`);
  引用的时间戳和 `cap://` 链接在文件里变成分享页的绝对链接,PPT 里的出处写进演讲者备注。
  `read_document` + `basedOn` 用来改稿,每次是一个新版本。
- **run_python**:AgentCore Code Interpreter(CDK 建,`SANDBOX` 网络模式、没有执行角色),没有网络也没有
  AWS 凭证,只能处理工具传进去的数据。每个回答最多 6 次;预装 pandas / matplotlib / python-pptx /
  python-docx / openpyxl 等。沙箱里没有中文字体,每次会话开始时上传 `lib/artifacts/fonts/` 里的
  Noto Sans SC 子集(3 MB,GB2312 + 拉丁,OFL)。`output/` 里的 PNG 变成图片 ref,Office/PDF/CSV 变成可下载文件。
- **存储**:`artifacts/<userId>/<id>/`(meta.json、spec.json、`file.<扩展名>`、`preview/`),在用户自己的默认桶里;
  key 由登录用户推出,别人拿到 id 也取不到。下载一律带 `attachment` 的签名 URL。
- **预览**:PPT 和 Word 生成后用媒体任务的 `render-pages` 渲染缩略图(和会议材料同一套),约 1–2 分钟。
- **导出按钮**:每条回答下面的 "Export Markdown / Word" 不再调用模型,直接把这条回答转成文件。
- **流式输出**:`lib/ai/stream-answer.ts` 在模型开始调用工具时就开始响应,工具跑着时每 15 秒发一个零宽空格
  (`\u200b`),否则生成文件超过 60 秒会被 CloudFront 的读超时断开;前端显示和保存历史时都会去掉它。
- 排查日志:`[artifacts] <user> pptx <id> (N bytes, M parts)`、`[artifacts] run_python failed`、
  `[artifacts] render failed`。关掉 run_python:去掉 cap-web 的 `CODE_INTERPRETER_ID`。

## 实时字幕与翻译(Instant 模式录制)

**只对桌面端 Instant 模式的录制生效**(`desktopSegments` 源,录制中每 ~3 秒传一个音频分片)。
Studio 模式和上传的视频没有实时字幕,只有录完后的批量转写。

- **转写:** media-server 为每个录制开一路 Amazon Transcribe Streaming(`apps/media-server/src/lib/live-transcribe-stream.ts`)。
  分片按到达顺序灌进一个常驻 ffmpeg 解码成 16 kHz PCM;开启 partial results stabilization,
  Transcribe 标为 stable 的词一落到"已完整听完的分片"里就通过原有 webhook
  (`/api/webhooks/media-server/live-transcribe`)上报,web 写 `transcription.live.json`。
  实测:分片上传后约 4 秒出字,加上桌面端分片上传与页面 2.5 秒轮询,说话到看到字幕约 6–10 秒。
  语言在 `TRANSCRIBE_LANGUAGE_OPTIONS` 里自动识别(最多 5 种)。
- **翻译:** 分享页 Transcript 标签的实时字幕标题栏有语言下拉框,选了之后每条字幕下面显示译文,播放器字幕也切成译文。
  每条字幕用 Amazon Translate 只翻一次,按原文 hash 缓存在 `<owner>/<video>/transcription.live.<lang>.json`;
  同一进程内多名观众共享同一轮翻译。每次轮询最多翻 30 条新字幕,其余先显示原文。
- **录完以后:** 实时字幕**不会**直接升级成正式字幕(流式结果没有说话人,准确度也不如批量)。
  `promoteLiveTranscript` 直接排一次批量 Transcribe;批量完成前页面继续显示实时字幕,之后无缝换成正式字幕,
  之前选的语言会对正式字幕再请求一次翻译(走原有的 LLM 翻译)。
- **开关(CDK 给 cap-web 设的):** `LIVE_TRANSCRIBE_RUNNER=media-server`、`LIVE_TRANSCRIBE_ASR=aws-transcribe`、
  `LIVE_TRANSLATE_BACKEND=aws-translate`。去掉后两个就回到上游行为(没有 `ASSEMBLY_API_KEY` 时即无实时字幕)。
  IAM:任务角色加了 `transcribe:StartStreamTranscription`、`translate:TranslateText`、
  `comprehend:DetectDominantLanguage`(Translate 源语言为 auto 时用),这三个动作都没有资源类型,只能 `*`。
- **容错:** 流断了会从 web 记录的游标处重开一路流(分片在内存里缓存了最近 64 个),连续 3 次失败才放弃;
  没有新音频超过 5 秒会补 1 秒静音保活(Transcribe 15 秒收不到音频就断),补的静音会从时间轴上扣掉。
  单路会话上限 3 小时。
- **排查日志:** media-server 日志 `[live-transcribe] <id> stream restarting:`;web 日志
  `[liveTranscribe] <id> chunk a..b (… words) via media server`、`[liveTranslate] … failed`。
- **重新部署 media-server 可能打断正在进行的实时字幕**:旧任务 release 时 web 会先尝试把会话交给新的
  media-server 任务(从游标续上);新任务还没就绪就落到 workflow,而 workflow 没有 AssemblyAI key 会直接结束
  实时字幕。录制本身和录完后的批量转写不受影响。

## MCP:让用户自己的 agent 上传、下载和查询

`https://<实例>/api/mcp`(Streamable HTTP,OAuth 2.1 + 动态注册)。接入:

```bash
claude mcp add -s user --transport http cap-cloud https://<实例>/api/mcp   # 之后在 /mcp 里授权
codex mcp add cap-cloud --url https://<实例>/api/mcp                       # 会直接打开浏览器授权
```

浏览器里登录 Cap(团队实例走 Midway)并在授权页勾选要给的权限。

**名字用 `cap-cloud`,不要用 `cap`。** 桌面 App(设置 → MCP & CLI)给 Claude Code、Codex、Cursor 注册的本地服务器
固定叫 `cap`;同名时 App 会报配置不兼容,或在某个项目里被云端那份盖住。本地那份也带一套云端工具(与云端至少 42 个
同名,登录各自独立),录制和剪辑用 `cap`,查视频库、知识库和会议材料用 `cap-cloud`。

**2026-12 起用上游的 MCP。** 上游 12-17 自己做了按 scope 授权的 MCP(15 种权限、约 50 个工具:读写录像、
转写、评论、上传、文件夹、空间、组织成员等,见 `apps/web/lib/mcp-tools.ts`、`mcp-scopes.ts`),覆盖了我们
原来的大部分工具,所以 fork 只在上面加上游没有的:

- `apps/web/lib/mcp-fork-tools.ts`(按上游的工具定义写),数据在 `lib/mcp-files.ts`:
  - `caps:read`:`caps_download`(MP4、VTT 的一小时下载链接)、`caps_materials`、`caps_material_text`、
    `knowledge_search`(跨会议知识库)。资料和知识库按分享页的可见规则,和网页一致。
  - `caps:upload`:`caps_material_upload_start` / `_complete`(暂存区 PUT URL → 读出来走网页同样的
    `uploadMaterial`),和上游的写工具一样要 `confirmed: true`。
- `lib/mcp-server.ts` 只改一行(把 `forkMcpTools` 并进注册循环);`regular-mcp-unchanged.test.ts` 算哈希时
  去掉 fork 的工具,所以仍然校验上游工具没变。
- `app/api/mcp/route.ts` 的 421 检查改成认 `X-Forwarded-Host`(CloudFront 函数转发的真实地址),上游原样会在
  CloudFront 后面全部 421。同步上游时这一处要保留。
- **语义注意**:上游的 `caps:write` 是"编辑录像和转写",上传是 `caps:upload`。fork 以前用 `caps:write` 表示上传。
- **迁移**:上游 `0076_mcp_oauth_scope` 在 fork 里改成先查 `information_schema`:没有 `scope` 列(新安装)就照上游
  ADD;有 fork 旧的 `varchar(64)` 列就把值重置为 `caps:read` 再 MODIFY 成上游定义(旧的 `caps:write` 在上游
  意思变了,不能原样留着)。旧令牌因此回到只读,要重新授权。fork 自己的 `0076_mcp_token_scopes` 已删除。
  已用 MySQL 8.0 实测过新安装、旧 fork 实例、重复执行三种情况。

## 媒体服务器规格

AV1 等非 H.264 上传要在 CPU 上完整转码。2 核 + libx264 `medium` 时 1080p60 实测约 0.33 倍实时、
一次只能转一个,超过 2 小时处理上限(`MAX_PROCESS_TIMEOUT_MS`)必然失败(77 分钟和 3 小时的 AV1 录屏都卡住过)。
现为 8 核 16 GB,`MEDIA_SERVER_X264_PRESET=veryfast`,可同时转 4 个;新规格下的速度还没实测。
转码超时不在自动恢复(见 EventBridge 定时任务)认的可恢复错误里,这类视频要在分享页点 Retry。

## 已知的坑

**Service Connect 只认 deployment 创建时已存在的端点。** cap-web 调 media-server(`media-server:3456`),
media-server 回调 cap-web(`cap-web:3000`,处理进度和实时字幕的 webhook),两个方向都走 Service Connect。
一个 deployment 创建时命名空间里还没有的端点,它的任务永远解析不到——所以服务**同时新建**时总有一个方向不通,
而且不会自愈。CDK 让 cap-web 在 media-server 之后创建(保证 web → media),`deploy.sh` 首次部署结束时
再把两个服务各滚一次(保证反方向)。症状:桌面端录制全部 "Processing failed"(cap-web 日志
`Preverification skipped … fetch failed`),或 media-server 回调失败。处理:对受影响的服务
`aws ecs update-service --force-new-deployment`。新增服务间调用时也要记得这一点。

**VPC Block Public Access 会挡掉 CloudFront VPC origin。** BPA 把经 VPC origin 进来的流量当作公网入站;
origin(内部 ALB)所在的子网全部被挡时,CloudFront 丢弃请求,整站 5xx,经 CloudFront 调用的定时恢复任务也一起失败。
`infra-aws/lib/frontdoor.ts` 给 ALB 所在的每个子网建一个双向排除(`allow-bidirectional`,ingress-only
模式只认这种),排除随栈创建和删除。**只在账号开了 BPA 时才建**:`deploy.sh` 每次部署都读
`describe-vpc-block-public-access-options`,模式不是 `off` 才传 `-c bpaExclusions=true`(直接用 `cdk deploy`
要自己加)。负载均衡的子网若**已经被栈外的排除覆盖**(账号管理员或安全自动化手工建的),`deploy.sh` 不再重复建(同一子网建第二个排除会让部署失败),只提示;栈自己已经建过的排除则始终保留开关,否则 CloudFormation 会删掉它们、整站断开。没开 BPA 的账号不建,因为排除在那里不起作用,而组织的声明式策略可能禁止创建排除、让整个栈部署失败。这些是私有子网,只经 NAT 出网,没有 IGW 路由和公网 IP,排除不会多出别的入站路径;
ALB 安全组仍然只放行 CloudFront 的 service SG。注意这两个子网里也有 ECS 任务和 Aurora;更窄的做法是给 ALB
单独建子网只排除那两个,但要把 ALB 和 VPC origin 的 ENI 迁过去,未验证过不会断流,暂不做。
**`block-bidirectional` 模式还会挡住 NAT 网关出公网**(ECS 访问 Bedrock、Transcribe 等都走 NAT),排除 ALB 的
子网解决不了这一点;要么改用 `block-ingress`,要么另行给 NAT 网关所在的公有子网做排除(栈不做,`deploy.sh` 会提示)。
不要在控制台或 CLI 手动给这些子网另建排除:手动建的不归栈管理,删栈时不会清理,也可能和栈里的排除冲突。
排查:`aws ec2 describe-vpc-block-public-access-options` 看模式,
`aws ec2 describe-vpc-block-public-access-exclusions --max-results 10` 看排除状态。

**上游的恢复逻辑靠定时任务触发,自建部署用 EventBridge 代替 Vercel Cron。** 桌面端录制自动重试 5 次仍失败后,
处理任务停在 `source-blocked` / `processing-retry-exhausted`,只有 `/api/cron/finalize-stale-desktop-segments`
和 `/api/cron/recover-failed-video-processing` 会把它们捡回来;上游在 `apps/web/vercel.json` 里定时调用,
AWS 上没有 Vercel。`infra-aws/lib/cron.ts` 用 EventBridge 规则 + API destination 按同样的频率
(每 15 分钟 / 每小时的 7、22、37、52 分)经 CloudFront 调这两个接口,`Authorization: Bearer <CRON_SECRET>`
由 EventBridge connection 从 Secrets Manager 动态引用,模板里没有明文。接口在处理不健康时返回 503,
规则不重试(下一次 15 分钟内就到)。`-c skipTasks=true` 的首次部署里规则是 DISABLED。
排查:EventBridge 规则的 `FailedInvocations` 指标;cap-web 日志 `[desktop-segments-recovery]`、
`[recording-health] Processing needs attention`。只在 `vercel.json` 里新增的 cron 不会自动跑,
同步上游时要看一眼这个文件。

**Aurora 的 TLS 必须用 `?ssl=Amazon%20RDS`。** 写 `?ssl={"rejectUnauthorized":true}`
会失败并报 `unable to get local issuer certificate` / `HANDSHAKE_SSL_ERROR`——Aurora 的
证书由 Amazon RDS CA 签发，那个 CA 不在容器的信任库里。mysql2 内置了该 CA，用
`Amazon RDS` 这个 profile 名即可真正校验证书（比关掉校验好）。
`packages/database/index.ts` 只接受一个 URL 字符串，没有 options 入口，所以只能写在
query 里。

**ALB 健康检查必须接受 `200-399`。** cap-web 的 `/` 对未登录用户返回 307，只认 200
会让每个任务被判不健康、反复替换，而容器日志看起来完全正常。

**CloudFront VPC origin 必须按安全组引用放行。** 匹配 VPC CIDR 不管用，即使
CloudFront 的 ENI 确实在那个 CIDR 里。症状是目标 healthy、distribution 和 VPC origin
都 Deployed，却 504 三十秒。

**修改 `packages/env/server.ts` 里 `AI_PROVIDER` 的字面量 union 时，要同时改
`apps/web/lib/ai/provider.ts` 里的 `AiProviderId`。** 只改一处的症状是 env 校验拒绝该值，
报错指向配置而非代码。

**批处理转写的门控有十处,同步上游后要全部检查,而且上游还在不断加新的。** 上游把
`if (!serverEnv().ASSEMBLY_API_KEY)` 复制在每个会排转写的入口,我们统一改成了
`isTranscriptionConfigured()`(定义在 `apps/web/lib/transcription/configured.ts`,含义是"有任一批处理
转写后端可用")。分别是:

- `apps/web/lib/transcribe.ts` — **入口**,漏了这处会让转写根本不进队列
- `apps/web/actions/videos/get-status.ts` — 注意这处是**正极性**判断
- `apps/web/app/s/[videoId]/page.tsx` — 分享页触发转写的条件
- `apps/web/workflows/transcribe.ts` ×2 — 两个 workflow 守卫
- `apps/web/lib/queue-video-transcription.ts`、`apps/web/lib/desktop-segments-finalization.ts`、
  `apps/web/workflows/finalize-desktop-recording.ts`、`apps/web/workflows/process-video.ts`、
  `apps/web/workflows/edit-video.ts` — 2026-11 同步时上游新增的五处,上传处理、桌面端分段、
  剪辑后重新转写各走一条;漏改的症状是**只有某一类录制**没字幕

判断标准:门控后面最终调用 `transcribeVideo()` 的就要改。`apps/web/lib/developer-transcript-speech.ts`
直接用 AssemblyAI SDK(开发者 API),**不要改**。

上游合并后用 `grep -rn "ASSEMBLY_API_KEY" apps/web packages` 复查(**不要只 grep
`workflows/transcribe.ts`** —— 实际踩过这个坑:入口那处在 `lib/` 而非 `workflows/`,
两个文件同名,只查一个就会漏)。

`apps/web/lib/live-transcribe.ts` 和 `apps/web/workflows/live-transcribe.ts` 里的
`ASSEMBLY_API_KEY` 判断**应当保留**:那是实时流式字幕,依赖 AssemblyAI 的 streaming
API,批处理转写替代不了,该功能在本实例上不可用。

症状与排查:日志出现 `Failed to queue transcription` 或
`No transcription backend configured` 就是门控没改全。视频照样能上传播放,只是永远没字幕。

**"没出字幕"先确认素材有音轨。** 日志里
`Probe result: audioCodec=null` 表示这段录制根本没有声音,跳过是正确行为。
macOS 上最常见的原因是没给 Cap 麦克风权限,或者录制时没选中麦克风——两种情况都表现为
"看起来在录、但音轨为空"。

**不要在有人录制的时候重新部署 web 服务。** 转写 workflow 跑在 cap-web 的任务里,
`force-new-deployment` 会把它连同进行中的 workflow 一起回收。Transcribe 批处理任务和 Voice Gateway 任务在外部
照样会跑完,但负责取结果、生成 VTT、写 `COMPLETE` 的那一步没了,于是:

- `transcriptionStatus` 永久停在 `PROCESSING`(没有任何服务端回收机制,
  `markError` 只在 workflow 的 catch 里执行)
- `audio-temp.mp3` 留在桶里(`cleanupTempAudio` 没跑),这是判断"卡在半路"最快的标志
- 没有 `transcription.vtt`

**恢复办法:让 owner 在分享页点 Retry Transcription**(或 POST
`/api/videos/<videoId>/retry-transcription`,它把状态置回 `null`,由 `get-status.ts` 自动重排)。
重试时会复用已经存下的转写结果或进行中的外部任务,不重复付费。

**Server Actions 必须把 CloudFront 域名加进 `allowedOrigins`。** 这是本部署形态最隐蔽的一个坑,
症状极具误导性:**页面能正常打开、数据也是对的,但任何客户端交互都不生效,手动刷新才会更新**。

原因是 CloudFront 的 `ALL_VIEWER_EXCEPT_HOST_HEADER` 会把 `Host` 换成 ALB 的内网 DNS 名,
并以 `x-forwarded-host` 转发;而 Next.js 对 Server Action 做 CSRF 校验时拿它和浏览器发来的
`Origin` 比对,不一致就整个拒绝:

```
`x-forwarded-host` header with value `internal-capsta-front-....elb.amazonaws.com`
does not match `origin` header with value `dxxxxxxxxxxxxx.cloudfront.net`
from a forwarded Server Actions request. Aborting the action.
⨯ Error: Invalid Server Actions request.
```

被打死的是**全部** Server Action:`getVideoStatus`(分享页每 2 秒的状态轮询)、
`getTranscript`、发评论、表情反应、改标题、各种设置。服务端渲染不受影响,所以看起来
"只是某个地方不刷新"。

`apps/web/next.config.mjs` 里的 `experimental.serverActions.allowedOrigins` 从
`NEXT_PUBLIC_WEB_URL` 推导,所以**换域名时不需要额外改动**,但必须记住这个值是构建期烧进
产物的(和 `NEXT_PUBLIC_WEB_URL` 本身一样),换域名要重建镜像。验证方法:

```bash
docker run --rm --entrypoint sh <image> -c \
  "node -e \"console.log(JSON.stringify(require('./apps/web/.next/required-server-files.json').config.experimental.serverActions))\""
```

排查时直接查日志关键字:`aws logs filter-log-events ... --filter-pattern '"Server Actions"'`。

**相关的待办:`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` 目前没设。** Next 用它加密 action 闭包变量,
不设时每次构建/重启都会换一把新 key。单任务实例下影响有限(老页面上的 action 会失效,报
"Failed to find Server Action",刷新即可),但一旦把 web 服务扩到 2 个任务,同一用户的请求
落到不同任务上就会随机失败。扩容前要先把它做成 secret 注入。

**Bedrock 的 AWS SDK 不会自己走凭据链,必须显式传 `credentialProvider`。**
`@ai-sdk/amazon-bedrock` 只读 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` 环境变量,或者
接收内联的 key —— 它**不**走 AWS 默认凭据链。ECS 的 task role 是从容器元数据端点
(`169.254.170.2`)下发的,不在环境变量里,所以不传就永远签不出名:

```
[ai] bedrock (...) failed for the "generation" role
Error: AWS SigV4 authentication requires AWS credentials.
Original error: AWS access key ID setting is missing.
→ AiUnavailableError: All AI providers failed → aiGenerationStatus = ERROR
```

`apps/web/lib/ai/provider.ts` 里传的是 `fromNodeProviderChain()`(环境变量、共享配置、
SSO、ECS 容器元数据、EC2 IMDS 全覆盖),并且做了记忆化 —— 凭据链自身带缓存和到期前刷新,
每次生成都新建一个会重复走链。仍然零静态密钥。

**注意这个坑用 `aws bedrock-runtime invoke-model` 是验不出来的** —— CLI 用的是你自己的
凭据,不是 task role,而且根本不经过这个 SDK。task role 的 `bedrock:InvokeModel` 权限本身
一直是对的。要验证只能让应用真的跑一次生成,或者看
`filter-log-events --filter-pattern '"[ai] bedrock"'`。

**新 Claude 模型在 Bedrock 上拒绝 `temperature`。** Sonnet 5.5 / Opus 5.5 收到它会返回
`ValidationException: \`temperature\` is deprecated for this model`。`apps/web/lib/ai/provider.ts` 的
`supportsTemperature()` 对 Bedrock 上的 Claude 一律返回 false;messenger 和转写翻译都靠这个开关决定传不传。
当前默认:总结 `us.anthropic.claude-sonnet-5-5`,问答聊天 `us.anthropic.claude-opus-5-5`。

**Bedrock 模型 id 要先核实存在。** 只列 inference profile 不够，`ACTIVE` 只说明 profile
存在、不代表账号有访问权。用真实调用验证：

```bash
aws bedrock-runtime invoke-model --model-id <id> --region us-east-1 \
  --content-type application/json \
  --body "$(printf '%s' '{"anthropic_version":"bedrock-2023-05-31","max_tokens":10,"messages":[{"role":"user","content":"say ok"}]}' | base64 -w0)" /tmp/out.json
```

## 同步上游

```bash
git fetch upstream
git merge upstream/main
```

**上游 2026-11 起改用 Bun 1.4**(`bun.lock`,workspaces 写在根 `package.json`)。
`bun.lock` 冲突不要手改,取上游版本后重新解析:

```bash
git checkout --theirs bun.lock && git add bun.lock
bun install                     # 按合并后的 package.json 重新解析
```

根 `package.json` 的 `workspaces` 里要保留 `infra-aws`。`@ai-sdk/amazon-bedrock` 要钉在与上游
`ai` 共用同一个 `@ai-sdk/provider` 的版本(`bun.lock` 里查 `ai@` 的依赖),否则 `^` 会解析到最新版,
hoist 出第二套 provider 类型。

本地 `node_modules` 若还是 pnpm 时代留下的,`next typegen` 会报找不到
`node_modules/.pnpm/...`,`tsc` 报上百个假错误。删掉所有 `node_modules` 再 `bun install`。

`apps/web/package.json` 通常能自动合干净。合完确认三个包都在:
`@ai-sdk/amazon-bedrock`、`@aws-sdk/client-ecs`(我们的)以及上游新加的。

**合并后必查的不变量**(这些是自建能用的前提):

- `packages/utils/src/constants/plans.ts` 里 `if (!buildEnv.NEXT_PUBLIC_IS_CAP) return true`
- 十处 `isTranscriptionConfigured()` 门控(见上一节)
- 登录不再需要 fork 改动:上游的 OIDC provider 读 `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET`。
  上游若改了这三个变量名或回调路径 `/api/auth/callback/oidc`,要同步改 `infra-aws/lib/compute.ts` 和 `auth.ts`
- `apps/web/lib/ai/provider.ts` 里的 `bedrock` 分支

**`__tests__/unit/slack-app-manifest.test.ts` 有一条测试恒定失败**,上游自带:
测试写死 `#4785FF`,`apps/web/slack-app-manifest.json` 里是 `#1e60e6`。不是我们
引入的,也不影响任何功能(Slack 集成在本实例不可用)。看到它失败不要去查自己的改动。

### 上游的迁移会在下次部署时自动执行

`apps/web/instrumentation.node.ts:15` 在 `NEXT_PUBLIC_IS_CAP` 未设置时跑 drizzle
迁移——也就是**我们这种部署一定会跑**。重试 3 次后 `process.exit(1)`,容器死掉、
ECS 反复替换,症状是部署迟迟不 `COMPLETED`。

因此同步上游后要先看新增的 `packages/database/migrations/*.sql` 是否有破坏性语句
(`DROP`、`MODIFY COLUMN ... NOT NULL` 之类)。纯 `CREATE TABLE` 可以放心。

**drizzle 只跑比"已执行的最新迁移"更新的迁移,按 `when` 时间戳,不按编号。** 我们自己加的迁移
若时间戳晚于上游后来补进来的迁移,那些上游迁移会在已部署的实例上被**静默跳过**。2026-12 合并时就遇到过:
fork 的 `0066_mcp_token_scopes`(11-30)让上游 `0066`、`0067`(11-21、11-24)在两个实例上被跳过。
处理方式:fork 的迁移改号排到最后并**保留原时间戳**(已执行过的实例不会重跑),再加一个
`CREATE TABLE IF NOT EXISTS` 的修复迁移(`0077_repair_meeting_tables`)。`__tests__/unit/migration-order.test.ts`
会模拟这个规则检查。以后给 fork 加迁移前,先同步上游,尽量让 fork 的迁移排在上游之后。
Aurora 保留 7 天备份,真出事可以按时间点恢复。

**Aurora 从 3.08.0 改为 3.10.3(2026-12-30)。** 3.08 已被 AWS 停用,新部署会报 `Cannot find version`。还在 3.08.0 上的实例,
**下次 `deploy.sh` 会原地升级数据库**,期间网站短暂不可用:挑没人录制、转录的时候做,先手动打一个快照。数据库引擎升级后
**不能降级**,要退回只能从快照恢复成新集群。
实测(2026-12-30,`deploy.sh --skip-images`,只含这一项改动):升级约 3 分钟,网站中断约 14 秒,之后转录、总结、知识库都正常。

## 拆除

`RemovalPolicy` 是 `RETAIN`（S3、ECR）和 `SNAPSHOT`（Aurora），所以 `cdk destroy`
**不会**删掉它们。这是刻意的（保护数据），但意味着拆除后要手工清理，否则会继续
产生存储费用。CREATE 失败回滚也一样会留下这些孤儿资源。

## 已知功能缺失

均为设计文档 §2 明确列出的非目标，不是缺陷：

- **邮件全部不发**。`packages/database/emails/config.ts` 写死 Resend，缺 key 时静默
  `return`。评论通知、分享通知、团队邀请都不会发出，也不会报错
- 音频增强不可用（依赖第三方 Replicate）
- 无自定义域名，用 CloudFront 默认域名
- Cap 的手机 App 连到本实例找不到可用登录方式——它读自己的配置结构，只认
  apple/google/workos
- 用户自配的 S3 桶里的视频没有画面时间线，也不能用 Amazon Transcribe 批处理任务（IAM 只能访问我们的桶）；
  自定义转录服务经签名 URL 读音频，代码上没有这个限制，未实测
