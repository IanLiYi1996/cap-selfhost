# Cap Self-Hosted on AWS

> 把开源录屏工具 [Cap](https://github.com/CapSoftware/Cap)(Loom 的开源替代)完整部署到**你自己的 AWS 账号**,
> 并加上 Amazon Transcribe 转写、Claude 总结和**基于视频内容的问答**。
>
> *A self-hosting branch of [CapSoftware/Cap](https://github.com/CapSoftware/Cap): one-command CDK deploy to your
> own AWS account, Amazon Transcribe captions, and Claude on Amazon Bedrock for summaries and video Q&A.*

录屏上传、播放、分享、评论这些功能沿用上游 Cap;这个分支解决的是**自建部署**和**录制之后的理解**:
一段一小时的会议录完,几分钟内就有带说话人和标点的字幕、AI 总结和章节,还可以直接问"这次会议定了什么"、
"演示里设置页上有哪些选项",回答里的时间戳点一下就跳到视频对应位置。

## 功能

| | 说明 |
|---|---|
| **一条命令部署** | `./infra-aws/scripts/deploy.sh` 从空账号部署到可用实例,之后每次更新也是同一条命令,见 [`infra-aws/DEPLOY.md`](infra-aws/DEPLOY.md) |
| **Amazon Transcribe 转写** | 中英自动识别、说话人识别、完整标点;1 小时 45 分钟的录制约 9 分钟出字幕 |
| **自定义转录服务** | 管理员可在 Organization Settings → Transcription 换成 OpenAI 兼容的转录服务(自建或公开 API)或 Voice Gateway,不用重新部署。失败时直接报错,不会改用别的服务 |
| **Claude 总结与章节** | Amazon Bedrock 上的 Claude Sonnet 5.5 生成标题、总结和章节 |
| **视频问答(Ask 标签页)** | Claude Opus 5.5 基于**完整字幕 + 画面时间线 + 会议材料**回答,每个结论带可点击的 `[mm:ss]`;需要看清画面细节时自己调用 `look_at` 查看关键帧;每人的对话按视频保存,下次打开接着问 |
| **会议材料** | 每个录屏一个 Materials 标签:上传 PDF、Word、PowerPoint、Excel、HTML、Markdown 等,长期保存;每页渲染成图片,模型为图表、表格、截图写视觉笔记,扫描件也能读;问答时与录屏一起引用(《文件名》[第 N 页]),材料很多时按目录检索、按页阅读、看原图 |
| **生成文件** | 问答可以直接生成 PPT、Word、Excel、Markdown 并下载:幻灯片里嵌入会议截图和材料原页、原生图表,出处写进备注;需要统计或画图时在 AgentCore Code Interpreter 沙箱(无网络)里跑 Python;每条回答都能一键导出 |
| **会议知识库** | Dashboard → Knowledge:用 S3 Vectors + Nova 2 多模态 embedding 索引所有会议的字幕、画面、关键帧、总结和材料页,混合检索;跨会议问答带可跳转的出处,权限与看视频完全一致 |
| **实时字幕与翻译** | 桌面端 Instant 模式录制时,media-server 用 Amazon Transcribe Streaming 边录边出字幕(约 6–10 秒延迟);观看者可选语言,用 Amazon Translate 实时翻译 |
| **画面时间线** | 按画面变化抽关键帧,Sonnet 5.5 逐段描述画面并**原样照抄屏幕文字**(幻灯片、代码、报错、界面数值),让问答也能回答"屏幕上显示了什么" |
| **必须登录才能观看** | 整个实例只对登录用户开放,包括设成"公开"的视频;链接预览、oEmbed、公开合集也一并关闭 |
| **Cognito 登录** | 管理员建号,通过 OIDC 登录;支持上游新增的 Passkey |

## 架构

![Cap self-hosted on AWS architecture](design/architecture/aws-architecture.svg)

要点:

- **VPC 里没有任何对公网开放的入口。** 站点走 CloudFront → **VPC origin** → 内部 ALB;公有子网里只有一个 NAT 网关。
- **录像桶是私有的。** 播放和下载用 CloudFront **签名 URL**(1 小时有效),CloudFront 通过 Origin Access Control 读桶;
  ECS 任务经 S3 网关端点访问,不走 NAT。
- **常驻的只有两个 Fargate 服务**:`cap-web`(Next.js)和 `media-server`,通过 ECS Service Connect 互访。
  媒体任务是**按需启动**的一次性 Fargate 任务,只在抽关键帧、渲染材料页时运行。
- **数据库**是 Aurora Serverless v2(MySQL,0.5–4 ACU);所有密钥在 Secrets Manager,镜像在 ECR,日志在 CloudWatch。
- 架构图是 draw.io 可编辑的 SVG:直接拖进 [diagrams.net](https://app.diagrams.net) 就能改。

### 从录制到问答

```mermaid
flowchart LR
    A["录制上传<br/>桌面端 · 浏览器 · Chrome 插件"] --> B["media-server<br/>转码 · 生成播放源"]
    B --> C["Amazon Transcribe<br/>字幕 · 说话人 · 标点"]
    C --> D["Claude Sonnet 5.5<br/>标题 · 总结 · 章节"]
    C --> E["媒体任务抽关键帧<br/>Sonnet 5.5 生成画面时间线"]
    D --> F["Ask 标签页<br/>Claude Opus 5.5 问答"]
    E --> F
```

问答时,整份带时间戳的字幕、画面时间线、总结和章节作为一个**带缓存点**的上下文交给模型;需要看清画面细节时,
模型会调用 `look_at` 直接查看那段时间的关键帧。追问只按缓存读计费
(约为首次的十分之一)。画面时间线在转写流程开启 AI 生成时随之生成,否则(以及更早的视频)在第一次被提问时自动补上,
补上之前的回答只基于字幕。

## 快速开始

前提:一个 AWS 账号(区域 **us-east-1**)、在 Bedrock 里开通 Claude Sonnet 5.5 和 Opus 5.5、
一台装了 Docker / Node 24 / Bun / AWS CLI 的构建机。

```bash
git clone https://github.com/IanLiYi1996/cap-selfhost.git && cd cap-selfhost
./infra-aws/scripts/deploy.sh --admin-email you@example.com
```

首次约 1 小时,完成后打印站点地址和管理员密码。加 `--plan` 可以只看会做什么、不做改动。
完整步骤、添加用户、客户端设置、日常更新和常见问题见 **[`infra-aws/DEPLOY.md`](infra-aws/DEPLOY.md)**。

## Mac 桌面端(自建版)

官方桌面端可以直接连自建服务器(设置里改服务器地址),但**会议录音不会进 Cap 库**。
自建版在官方 0.7.1 的基础上加了这一项,并关掉了自动更新(否则官方版本会把它覆盖)。

**下载**:[最新版 Cap-selfhost-arm64.dmg](https://github.com/IanLiYi1996/cap-selfhost/releases/latest/download/Cap-selfhost-arm64.dmg)
(历次构建见 [Releases 页](https://github.com/IanLiYi1996/cap-selfhost/releases)),只支持 Apple 芯片(M 系列)的 Mac。

**安装**

1. 彻底退出官方 Cap(菜单栏图标 → Quit)。
2. 打开 DMG,把 Cap 拖进“应用程序”,替换官方版。应用标识相同,已有的设置、会议笔记和服务器地址都保留。
3. 没有苹果开发者签名,第一次打开前在终端执行:
   ```bash
   xattr -dr com.apple.quarantine /Applications/Cap.app
   ```
4. **重置旧授权**。签名和官方版不同,macOS 会继续认官方版的授权,应用里显示“已在系统设置中关闭”,怎么点同意都没用:
   ```bash
   osascript -e 'quit app "Cap"'
   tccutil reset All so.cap.desktop
   ```
   然后打开 Cap,按提示重新允许屏幕录制、麦克风等;系统设置里若还残留旧的 Cap 条目,先用“−”删掉再加。
   屏幕录制授权后需要退出并重新打开一次 Cap。
5. 设置里确认服务器地址是你的站点,登录。
6. 会议笔记设置里打开**保留音频**。之后每次会议结束,录音会在一两分钟内作为纯音频 Cap 出现在库里。

**注意**

- 每装一个新构建,第 3、4 步都要再做一遍(临时签名每次都不同)。
- 想更新:在 Actions 里对 `main` 运行 **Desktop (self-hosted build)**(`.github/workflows/desktop-macos-selfhost.yml`),
  Mac 和 Windows 一起构建,有缓存约 25–40 分钟。构建成功后自动发布成最新的 Release,上面的下载链接随之指向新版本。
- 想回到官方版:从官网重新下载安装即可(会议录音就不会自动上传了)。
- 没有自建版时,也可以把会议笔记文件夹里的 `you.ogg`、`others.ogg` 一起拖到网页的
  Dashboard → Import → File,会合成一个 Cap。

## Windows 桌面端(自建版)

和 Mac 自建版相同的改动(会议录音进 Cap 库、不自动更新),x64 的 Windows 10/11。

**下载**:[最新版 Cap-selfhost-x64-setup.exe](https://github.com/IanLiYi1996/cap-selfhost/releases/latest/download/Cap-selfhost-x64-setup.exe)

**安装**

1. 退出官方 Cap(任务栏托盘图标 → 退出)。
2. 运行安装程序。没有代码签名,SmartScreen 会提示“Windows 已保护你的电脑”:点**更多信息 → 仍要运行**。
   安装位置和官方版相同,会直接覆盖它,设置、会议笔记和服务器地址保留。
3. 打开 Cap,设置里确认服务器地址是你的站点,登录;Windows 第一次录音时会问麦克风权限,
   也可以在“设置 → 隐私和安全性 → 麦克风”里允许。
4. 会议笔记设置里打开**保留音频**,会议结束后录音会作为纯音频 Cap 出现在库里。

更新和回到官方版的方式同 Mac。

## 费用

粗略估算,以账单为准:

- **固定约 $200/月起**:NAT 网关、Aurora Serverless v2 最小容量、两个常驻 Fargate 服务、内部 ALB,
  外加少量 CloudFront / S3 / Secrets Manager。
- **按用量**:Amazon Transcribe 约 $1.44/小时音频(Instant 录制的实时字幕另计约 $1.44/小时,翻译按字符计费);画面时间线 1 小时录制约 $0.1–0.3;
  问答首问约 $0.2、追问约 $0.01(按 Anthropic 官方价估算,Bedrock 单独计价)。

## 目前不支持

- **邮件不发送**:没有配置发信服务,邮箱验证码登录、评论通知、邀请邮件都不可用。
- **iOS App**:商店版的服务器地址写死为 cap.so,手机上直接用浏览器打开分享页。
- **Studio 模式和上传视频的实时字幕**:实时字幕只支持桌面端 Instant 模式,其余录完后批量转写。
- **用户自配的 S3 桶**:可以存视频,但不会转写,也没有画面时间线。
- **中英混说时的英文术语**:Transcribe 对 Agent、GraphRAG 这类英文词识别偏弱(纯中文术语反而比 Whisper 准)。

## 和上游的差异

本仓库基于上游提交 `5bc15a52b`(2026-11-23)。新增的部分集中在这些目录:

| 路径 | 内容 |
|---|---|
| `infra-aws/` | CDK 栈(网络、存储、数据库、计算、前门、Cognito、媒体任务)、`deploy.sh`、`DEPLOY.md` |
| `apps/media-tasks/` | 按需运行的媒体任务:抽关键帧、渲染材料页 |
| `apps/web/lib/aws-transcribe.ts` | Amazon Transcribe 转写后端 |
| `apps/web/lib/transcription/` | 自定义转录服务:OpenAI 兼容客户端、Voice Gateway 客户端、切段、配置和测试 |
| `apps/web/lib/speakers/` · `apps/web/workflows/{speaker-suggestions,voice-samples}.ts` · `apps/media-tasks/src/voices.py` | 说话人真名:从画面、材料、对话和记住的声音给出建议,确认后用于字幕、总结、问答 |
| `apps/web/lib/video-qa/` · `apps/web/workflows/visual-timeline.ts` | 视频问答与画面时间线 |
| `apps/web/app/api/videos/[videoId]/ask/` · `apps/web/app/s/[videoId]/_components/tabs/Ask.tsx` | 问答接口和 Ask 标签页 |
| `apps/web/lib/video-materials/` · `apps/web/workflows/material-processing.ts` | 会议材料:上传、逐页渲染与视觉笔记、分层问答 |
| `apps/web/lib/knowledge/` · `apps/web/app/(org)/dashboard/knowledge/` | 会议知识库:S3 Vectors 索引、搜索、跨会议问答 |
| `apps/media-server/src/lib/live-transcribe-stream.ts` · `apps/web/lib/live-translate*.ts` | 实时字幕(Transcribe Streaming)与实时翻译(Translate) |
| `apps/web/lib/sign-in-required.ts` | 实例级"必须登录才能观看" |

对上游文件的改动(转写门控、权限策略、限流、OG 图等),以及每次合并上游新版本后必须检查的地方,
都记录在 [`design/notes/aws-deployment-runbook.md`](design/notes/aws-deployment-runbook.md) 的「同步上游」一节。
设计文档在 [`design/superpowers/specs/`](design/superpowers/specs/)。

上游 Cap 本身的介绍、桌面端和本地开发说明,见上游的 [README](https://github.com/CapSoftware/Cap#readme)。

## 许可证

沿用上游:除 `cap-camera*` 和 `scap-*` 系列 crate 为 MIT 外,其余代码均为 **AGPLv3**,见 [`LICENSE`](LICENSE)。
如果把部署出来的实例提供给组织以外的人使用,需要向他们提供修改后的源代码。
