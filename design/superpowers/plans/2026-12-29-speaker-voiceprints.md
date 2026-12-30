# 说话人声纹（第二段）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 视频所有者勾选“记住声音”后，以后的录音即使没有会议画面，也能提示“听起来像某某”，仍由所有者确认才生效。

**Architecture:** 网页端按字幕挑出每个标签的 3 秒片段，按需启动现有的媒体任务算平均声纹；结果经 S3 临时文件交回，读完即删。同意过的人的声纹加密后存在 `video_speaker_names` 那一行上，所以清空、改人、删视频时会跟着消失。比对在网页端的一个 workflow 步骤里完成，只把“标签像谁”交给现有的 `combineEvidence`。

**Tech Stack:** Python 3.12、`sherpa-onnx==2.0.4`、ONNX 模型、ECS Fargate、AWS CDK、Next.js、Vercel `workflow`、Drizzle/MySQL、vitest、pytest。

**Spec:** `design/superpowers/specs/2026-12-29-speaker-names-voiceprint-design.md`（本计划做第七节的“第二段”）

> **状态（2026-12-30）：任务 1 第二轮通过。** 模型 ResNet152，`LIKELY = 0.655`、`MAYBE = 0.55`、`MARGIN = 0.05`，见设计文档第二节。
> 片段从字幕的每一条取（同一个人间隔不到 0.6 秒的合并），不能用 `labelSpans`，它会把停顿也算进去。任务 4 的 `pickWindows` 因此要改成接收字幕条目。

## Global Constraints

- **任务 1 不达标就停下，后面的任务一个都不做**，并向用户说明结果。
- 声纹不进日志、不进 workflow 的输入和返回值、不通过任何 API 或 MCP 返回。没勾“记住”的人，数据库里没有声纹，S3 里最多有读完即删的临时文件。
- 没记住任何人、没配置媒体任务、没有 `DATABASE_ENCRYPTION_KEY`，或视频不在自己的桶里（`video.bucket` 或 `video.storageIntegrationId` 有值）时，不启动声纹任务，界面不显示相关选项。
- 声纹出错只记 `[speakers] <video>: comparing voices failed`，其余线索照常给建议；转录、总结和视频状态不受影响。
- 说话不足 12 秒的标签不算声纹，也不给声纹建议。
- 不新增公开访问的 AWS 资源。迁移用 `drizzle-kit generate` 生成，不手改。
- 界面文案用英文；仓库里不写真实同事的名字。
- 测试在 `apps/web` 用 Node 24 跑 `node ../../node_modules/vitest/vitest.mjs run <文件>`；媒体任务用 `uv run --extra dev pytest`。不启动开发服务器，不用固定等待。
- 提交前跑 `bunx biome check --write <改动文件>`。提交信息不加署名。部署、合并、推送都要用户另外同意。

## Review Focus

1. 声纹任务还在算时，用户忘记了声音、改了人或清空了名字：算完后不能再把声纹写回去。（任务 5）
2. 认识的人只存了中文名，会议名单是英文：不能因为“不在名单里”就当成没来。（任务 6）
3. 字幕时间超出录音长度，或某段读不出声音：跳过那一段，不让整个任务失败。（任务 3）
4. 名字没变，只勾了“记住声音”：能保存，且不重写总结。（任务 5、7）
5. 换模型后数据库里还有旧声纹：不拿来比对，也不报错。（任务 6）

## 和设计文档的出入

- 不建 `voice_people`、`voice_samples`。同意时间加在 `known_people`，声纹加在 `video_speaker_names`。一份声纹必定对应一个已确认的名字，不需要另写清理逻辑。
- 设计说“名单看起来完整时，不在里面的人不建议”。这里只对**有画面写法（alias）的人**这么做；没有写法的人无法判断是不是同一个名字，降为“没把握”。
- 只有一个说话人的录音，原来直接结束；记住过声音后也会比对，因为单人录音正需要声纹。
- 比对时会给这场会议里**每个标签**临时算声纹，包括没同意的人，比完即删。这是比对所必需的。

## 文件

| 文件 | 职责 |
|---|---|
| `apps/media-tasks/src/voices.py` | 读片段、算每个标签的平均声纹 |
| `apps/web/lib/speakers/voices.ts` | 纯函数和常量：挑片段、相似度、比对规则 |
| `apps/web/lib/speakers/voice-task.ts` | 启动任务、取回并删除临时结果 |
| `apps/web/lib/speakers/voice-store.ts` | 同意、加密存取、忘记 |
| `apps/web/workflows/voice-samples.ts` | 保存名字后，为同意过的人存声纹 |
| 修改 `evidence.ts`、`speaker-suggestions.ts`、`speakers/route.ts`、`people` 路由、`SpeakerNames.tsx`、`KnownPeople.tsx` | 接入 |

---

### Task 1: 盲测（关口，不改仓库代码）

**Files:** 都在 `~/voiceprint-spike/`，不进仓库。`truth.json` 含真实姓名，权限 600。

**Interfaces:**
- Produces: 选定的模型，以及 `LIKELY`、`MAYBE`、`MARGIN` 三个数。

**数据：** 旧的 5 场（调参用），加上第一段验收时用户已确认过人名的 7 场（没算过声纹，只用来考试）。

- [ ] **Step 1: 写 `blind.py`，取片段的规则和正式代码一致**

从 S3 读 `transcription.vtt` 和录音。每个标签取 3 秒片段，避开段首 0.1 秒，全场均匀最多 40 段；不足 4 段（12 秒）的标签不算。每段归一化后取平均，再归一化。

- [ ] **Step 2: 只用旧的 5 场定模型和分数线**

候选：ResNet152；ERes2Net-large + TitaNet-large；三个一起。多个模型时，相似度取各模型余弦的平均。先核对旧 5 场现在的字幕标签和当时确认的标签是同一批人。

按固定规则：选“同一人最低分”减“不同人最高分”最大的那个；`LIKELY` = 两者中点，`MAYBE = LIKELY - 0.1`，`MARGIN = 0.05`。差值不大于 0 就停。

- [ ] **Step 3: 冻结，再对 7 场给出预测**

先把模型和三个数写进 `frozen.json`，记下 SHA-256，再跑这 7 场。每个标签和“其他所有场次里确认过的人”比，写入 `predictions.json`。之后不许改规则；改了就要换没用过的会议。

- [ ] **Step 4: 判分**

已有答案的标签由脚本判。没有答案但被预测为“像某某”的标签，把视频链接和时间点发给用户听。

达标：“像某某”里错的不超过 1/20（不足 20 个时要求 0 个错），并且认识的人至少一半给出了建议。同时报告总数、只记住一场时的结果，以及另外两个候选的成绩（只供参考，不据此换模型）。

- [ ] **Step 5: 清理并报告**

删除录音、字幕、声纹和片段，只留下脚本、`frozen.json` 和汇总数字。把结果（不含姓名）写进设计文档第二节并提交：`docs: record the voiceprint blind test`。不达标就在这里结束。

---

### Task 2: 表结构和声纹存取

**Files:**
- Modify: `packages/database/schema.ts`（`knownPeople`、`videoSpeakerNames`）、`apps/web/lib/speakers/store.ts`、`packages/database/auth/drizzle-adapter.ts`（`deleteUser`）
- Create: 生成的迁移、`apps/web/lib/speakers/voice-store.ts`、`apps/web/lib/speakers/voices.ts`（先只放下面的类型和 `VOICE_MODEL`）
- Test: `apps/web/__tests__/unit/speaker-voice-store.test.ts`、`apps/web/__tests__/integration/speaker-names-database.test.ts`

**Interfaces:**
- Produces:
  - 列：`known_people.voiceConsentAt`（timestamp，可空）；`video_speaker_names.voiceprint`（text，可空）、`voiceModel`（varchar 64，可空）
  - `type Voiceprint = number[][]`（每个模型一个向量）、`VOICE_MODEL: string`（任务 1 选定的模型名加版本号）
  - `rememberVoices(ownerId: string, videoId: string, labels: string[]): Promise<void>`：给这些标签对应的人记同意时间，已有的不覆盖
  - `voicesToSample(videoId: string): Promise<{ label: string; personId: string }[]>`：同意过、且这一行没有当前模型声纹的
  - `storeVoice(row: { videoId: string; label: string; personId: string }, voice: Voiceprint): Promise<boolean>`
  - `loadVoices(ownerId: string): Promise<{ personId: string; name: string; aliases: string[]; samples: Voiceprint[] }[]>`：只含同意过且有当前模型声纹的人
  - `hasVoices(ownerId: string): Promise<boolean>`：不解密
  - `forgetVoice(ownerId: string, personId: string): Promise<string[] | null>`：清同意时间和此人所有声纹；不是自己的人返回 null
  - `Person` 增加 `voices: number`、`remembered: boolean`

- [ ] **Step 1: 写失败的单元测试**

```ts
it("keeps a voiceprint encrypted", …)             // 写入值不含 "[[0.1"，decrypt 后等于 JSON
it("ignores voiceprints of another model", …)     // voiceModel "old" → loadVoices 为 []
it("never reads voiceprints to show a transcript", …) // loadSpeakerNames 的 select 只含 label 和 personId
```

- [ ] **Step 2: 写失败的 MySQL 测试**（`CAP_SPEAKERS_TEST_DATABASE_URL`）

```ts
it("does not store a voice after it was forgotten", …)        // forgetVoice 后 storeVoice → false，列为 null
it("does not store a voice once the label is someone else", …) // personId 不符 → false
it("drops the voiceprint when a label gets another person", …) // saveSpeakerNames 改人 → voiceprint null
it("keeps the voiceprint when the same name is saved again", …)
it("moves the voiceprint with its name after an edit", …)      // remapSpeakerNames {A:"B"} → 在 B 上
it("removes voiceprints with the video, the person and the account", …)
it("keeps consent when two people are merged", …)              // 任一方同意过 → 合并后仍算同意
```

- [ ] **Step 3: 跑测试，确认失败**

- [ ] **Step 4: 改表并生成迁移，实现函数**

- `storeVoice` 在事务里先锁人（`for("update")`），确认同意时间仍在、这一行的 `personId` 没变，再写入。
- 每人最多 10 份当前模型的声纹，满了就返回 false。
- `saveSpeakerNames` 的 upsert 在 `personId` 变化时把两个声纹列设为 null。MySQL 按顺序赋值，声纹列必须写在 `personId` 之前。
- `deleteUser` 在同一事务里删掉此人的 `known_people` 和指向它们的名字行。
- 加密用 `@cap/database/crypto` 的 `encrypt` / `decrypt`。

- [ ] **Step 5: 两组测试通过，提交** `feat(speakers): keep consented voiceprints encrypted beside confirmed names`

---

### Task 3: 媒体任务算声纹

**Files:**
- Create: `apps/media-tasks/src/voices.py`、`apps/media-tasks/tests/test_voices.py`、`apps/media-tasks/MODEL_LICENSES.md`
- Modify: `apps/media-tasks/src/main.py`、`pyproject.toml`、`uv.lock`、`Dockerfile`、`tests/test_main.py`

**Interfaces:**
- Consumes: 任务 1 选定的模型。
- Produces: `TASK_MODE=speaker-embeddings`
  - `INPUT_KEY` 指向 `{"source": "<录音 key>", "windows": {"A": [12.1, 48.0]}}`，数字是 3 秒片段的起点（秒）
  - `OUTPUT_KEY` 写出 `{"voices": {"A": [[…], […]]}}`，每个模型一个归一化向量
  - `average(vectors: list[np.ndarray]) -> np.ndarray | None`
  - `run(s3, bucket, input_key, output_key, extractors) -> int`，返回标签数

- [ ] **Step 1: 写失败的测试**（`extractors` 用假的，录音用 ffmpeg 现场生成）

```python
def test_averages_normalised_windows(): ...      # [2,0] 和 [0,5] → [0.7071, 0.7071]
def test_skips_windows_past_the_end(): ...       # 10 s 录音、起点 9.5 → 不参与
def test_skips_silent_windows(): ...             # 全零片段 → 不参与
def test_leaves_out_a_label_with_under_four_windows(): ...  # 3 段 → voices 里没有它
def test_prints_no_vector_and_no_label(capsys): ...
```

- [ ] **Step 2: 跑测试，确认失败**

- [ ] **Step 3: 实现**

用 ffmpeg 转成 16 kHz 单声道 `f32le` 后按片段切，标签之间用线程池并行。`main.py` 只打印 `embedded N voices`，错误信息的模式列表加上 `speaker-embeddings`。

- [ ] **Step 4: 模型进镜像**

Dockerfile 用 `ADD --checksum=sha256:<值>` 从 `https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/<文件名>`（地址里的拼写就是这样）下载到 `/models/`，只放选定的：

| 文件 | sha256 | 许可 |
|---|---|---|
| `wespeaker_en_voxceleb_resnet152_LM.onnx` | `4ff3f07cad88fb4697ecf3358ab5634f7217e8398b24bd6da43bf48dd3567423` | CC BY 4.0 |
| `3dspeaker_speech_eres2net_large_sv_zh-cn_3dspeaker_16k.onnx` | `5d2456a101e8d9e785027c8af5ece72ccdef0bd8c1946388cb4391a6b62b2a2a` | Apache 2.0 |
| `nemo_en_titanet_large.onnx` | `d51abcf31717ef28162f26acb9d44dd4127c3d44c9b8624f699f3425daca8e77` | CC BY 4.0 |

到模型原始页面核对许可，把署名写进 `MODEL_LICENSES.md` 并复制进镜像。

- [ ] **Step 5: 测试通过；本地构建镜像，用合成录音跑一次**

预期：同一段录音的结果和 `blind.py` 的余弦 ≥ 0.999；用 `--cpus=4 --memory=8g` 跑 40 分钟的录音，不超过 3 分钟。

- [ ] **Step 6: 提交** `feat(media-tasks): compute speaker voiceprints`

---

### Task 4: 从网页端启动，并清理临时文件

**Files:**
- Create: `apps/web/lib/speakers/voice-task.ts`
- Modify: `apps/web/lib/speakers/voices.ts`、`apps/web/lib/media-tasks.ts`（`mode` 加 `"speaker-embeddings"`）、`infra-aws/lib/storage.ts`
- Test: `apps/web/__tests__/unit/speaker-voices.test.ts`、`speaker-voice-task.test.ts`、`infra-aws/test/storage.test.ts`

**Interfaces:**
- Consumes: 任务 2 的 `Voiceprint`，任务 3 的输入输出格式。
- Produces:
  - `LIKELY`、`MAYBE`、`MARGIN`（任务 1 的值）
  - `pickWindows(spans: LabelSpan[], labels?: string[]): Record<string, number[]>`
  - `voicesAvailable(video): boolean`（见 Global Constraints 的条件，不含“记住过人”）
  - `computeVoices(video, bucket, spans: LabelSpan[], labels?: string[]): Promise<Record<string, Voiceprint>>`

- [ ] **Step 1: 写失败的测试**

```ts
it("takes whole 3 s windows inside one label's own speech", …) // A 0–7 s → [0.1, 3.1]
it("leaves out windows in which someone else also speaks", …)
it("spreads at most 40 windows over the meeting", …)           // 首尾两段都在内
it("skips a label with under four windows", …)
it("deletes both temporary files when the task fails", …)
it("deletes both temporary files when no answer comes", …)      // 假计时器
it("starts no task when no label has enough speech", …)
```

基础设施测试：前缀 `system/voiceprints/` 的过期时间为 1 天。

- [ ] **Step 2: 跑测试，确认失败**

- [ ] **Step 3: 实现**

- 临时文件为 `system/voiceprints/<videoId>/<nanoId>/in.json` 和 `out.json`，在 `finally` 里删除。生命周期规则兜底，处理超时后才写出来的结果。
- 录音 key 用 `resolveRecordingObjectKey(video, "<owner>/<video>/result.mp4")`，和画面任务一样。
- 每 5 秒查一次，最多 8 分钟。单次建议的占用期是 15 分钟，不能超过。
- 挑片段的规则和 `blind.py` 相同，包括段首 0.1 秒。

- [ ] **Step 4: 测试通过，提交** `feat(speakers): run the voiceprint task and remove its files`

---

### Task 5: 记住声音，忘记声音

**Files:**
- Create: `apps/web/workflows/voice-samples.ts`
- Modify: `apps/web/lib/speakers/queue.ts`、`app/api/videos/[videoId]/speakers/route.ts`、`app/api/people/[personId]/route.ts`
- Test: `apps/web/__tests__/unit/voice-samples.test.ts`、`speakers-route.test.ts`、`people-route.test.ts`、`speaker-names-database.test.ts`

**Interfaces:**
- Consumes: 任务 2、4 的函数。
- Produces:
  - `voiceSamplesWorkflow({ videoId, userId })`、`queueVoiceSamples(videoId: string): Promise<void>`
  - `PUT /api/videos/:id/speakers` 多收 `remember?: string[]`（标签）；此时 `names` 可以为空对象
  - `GET` 多返回 `voice: { available: boolean; remembered: string[] }`，`remembered` 是同意过的人名
  - `PATCH /api/people/:id` 接受 `{ forgetVoice: true }`

- [ ] **Step 1: 写失败的测试**

```ts
it("remembers a voice without touching the summary when no name changed", …) // summary: "unavailable"，workflow 启动 1 次
it("refuses to remember a label without a name", …)                         // 422
it("refuses to remember a voice where voices are unavailable", …)           // 422
it("samples again by itself for someone already remembered", …)             // 没传 remember 也启动
it("computes only the labels that need a sample", …)                        // computeVoices 的 labels 为 ["A"]
it("returns no voiceprint from any step", …)                                // 返回值只有数量
it("still saves the names when the voice task cannot start", …)             // 200
it("does not write a voice forgotten while it was computed", …)             // MySQL：先算，再 forgetVoice，再存 → null
it("forgets only the user's own people", …)                                 // 别人的 → 404
```

- [ ] **Step 2: 跑测试，确认失败**

- [ ] **Step 3: 实现**

计算和存储放在**同一个 `"use step"`** 里，声纹不经过 workflow 的记录。先存名字，再 `rememberVoices`，最后启动 workflow；启动失败只记日志。GET 响应的类型里没有声纹字段。

- [ ] **Step 4: 测试通过，提交** `feat(speakers): remember a voice with consent, and forget it`

---

### Task 6: 比对，并和其他线索合起来

**Files:**
- Modify: `apps/web/lib/speakers/voices.ts`、`evidence.ts`、`workflows/speaker-suggestions.ts`、`speakers/route.ts`（`canSuggest`）、`packages/database/schema.ts`（`SpeakerSuggestion` 的 `kind` 加 `"voice"`，只改类型）
- Test: `speaker-voices.test.ts`、`speaker-evidence.test.ts`、`speaker-suggestions.test.ts`

**Interfaces:**
- Produces:
  - `type VoiceMatch = { label: string; name: string; aliases: string[]; level: "likely" | "maybe" }`
  - `matchVoices(voices: Record<string, Voiceprint>, people: Awaited<ReturnType<typeof loadVoices>>): VoiceMatch[]`
  - `combineEvidence` 多收 `voices: (VoiceMatch & { at: number })[]`、`participants: string[]`；`at` 是这个标签最长一段的起点

- [ ] **Step 1: 写失败的测试**

`matchVoices`（用能算出指定余弦的二维向量）：

```ts
it("is likely above the line and clear of the next person", …)
it("is only maybe when the next person is within the margin", …)
it("says nothing below the lower line", …)
it("can give one person two labels", …)
it("compares with the average of a person's samples", …)
it("skips a stored voice with other dimensions", …)
```

`combineEvidence`：

| 画面 | 声纹 | 名单 | 结果 |
|---|---|---|---|
| 像甲 | 像甲（名字或 alias 相同） | 任意 | likely 甲，两种依据 |
| 像甲 | 像乙 | 任意 | maybe 甲、乙 |
| 可能甲或乙 | 像甲 | 任意 | likely 甲 |
| 无 | 像甲 | 不完整，或里面有甲 | likely 甲 |
| 无 | 像甲，甲有 alias | 完整且没有甲 | 不建议 |
| 无 | 像甲，甲没有 alias | 完整且没有甲 | maybe 甲 |
| 无，对话提到乙 | 可能甲 | 任意 | maybe 甲、乙 |

“完整”指画面名单人数（不含会议室）不少于标签数。名字比较忽略大小写和多余空格。

workflow：

```ts
it("starts no voice task when nobody is remembered", …)
it("still suggests from the screen when the voice task fails", …)
it("compares a one-voice recording once somebody is remembered", …)
it("records which label sounds like whom, never a voiceprint", …)
```

- [ ] **Step 2: 跑测试，确认失败**

- [ ] **Step 3: 实现**

新步骤 `compareVoices` 在一步内完成计算、解密和比对，只返回 `VoiceMatch[]`，出错返回 `[]`。它和读画面、读对话并行（`Promise.all`），总时长才不会超过 15 分钟。三类线索都没有才算失败。单人录音在 `hasVoices` 为真时只跑声纹；`canSuggest` 相应放宽。

- [ ] **Step 4: 测试通过，提交** `feat(speakers): suggest people by voice`

---

### Task 7: 界面

**Files:**
- Modify: `app/s/[videoId]/_components/tabs/SpeakerNames.tsx`、`app/(org)/dashboard/settings/account/components/KnownPeople.tsx`
- Test: `speaker-names-panel.test.tsx`、`known-people.test.tsx`

**Interfaces:**
- Consumes: 任务 5 的 `voice`、`remember`、`forgetVoice`，任务 2 的 `Person.voices`、`Person.remembered`。

**文案（照抄）：**

- 有名字的行：勾选框 `Remember this voice`，默认不勾；已记住的人改为文字 `Voice remembered`
- 勾了任何一个时，在保存按钮上方显示：`Ask them first. Their voiceprint is stored encrypted in this Cap's own database, and only you can use it.`
- 依据：`Sounds similar · 12:34`
- 设置页：`Voice remembered from 3 recordings`，按钮 `Forget voice`，确认语 `Forget this voice? The name stays.`

- [ ] **Step 1: 写失败的测试**

```ts
it("offers to remember a voice only next to a name, unticked", …)
it("hides everything about voices where they are unavailable", …)
it("can save when only a voice was ticked", …)        // PUT body: { names: {}, remember: ["A"], version }
it("unticks the box when the name is changed", …)
it("asks before forgetting a voice", …)
```

- [ ] **Step 2: 跑测试，确认失败**

- [ ] **Step 3: 实现，测试通过，提交** `feat(web): remember and forget voices`

---

### Task 8: 文档、部署、线上验证

**Files:**
- Modify: `design/notes/aws-deployment-runbook.md`（“说话人真名”一节）、`README.md`

- [ ] **Step 1: 全套检查**

网页测试（两个分片并行）、类型检查、`infra-aws` 测试、媒体任务测试、MySQL 集成测试，全部 0 失败。`cdk diff` 只应有生命周期规则和任务定义的变化，不得出现资源替换。

- [ ] **Step 2: 独立审查整个分支**，重点查声纹会不会进日志、workflow 记录或 API。

- [ ] **Step 3: 征得用户同意后部署**

顺序：媒体任务镜像 → CDK → 迁移和网页端。先记下可回退的镜像摘要。

- [ ] **Step 4: 线上验证**

用两段合成语音的录音（同一组声音、不同内容）：第一段填名字并记住，第二段应提示“Looks like …”，依据为声音。再验证：忘记声音后不再提示；`system/voiceprints/` 下没有残留文件；日志和 workflow 记录里没有向量。最后删除测试录音和测试人名。

- [ ] **Step 5: 更新运维手册并提交**，写明换模型的步骤、日志、没测过的部分。请用户在下一场真实会议上试用。
