# 自定义转录服务 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 管理员能在设置页把转录切到 OpenAI 兼容服务或 Voice Gateway,并移除本项目自带的 Whisper 转录。

**Architecture:** 新代码集中在 `apps/web/lib/transcription/`:纯函数(配置、归一化、切段)、受限 HTTP 客户端、两个服务的客户端、数据库读写。workflow 只负责选服务和串步骤。两种服务都产出现有的逐词结构,之后的纠错、字幕、剪辑词表不变。Whisper 移除是单独一次部署。

**Tech Stack:** Next.js、Vercel `workflow` 4.6、Drizzle/MySQL、Vitest、FFmpeg、`opencc-js` 1.4.2、AWS CDK、Python(媒体任务容器)。

**Spec:** `design/superpowers/specs/2026-12-25-custom-transcription-service-design.md`

## Global Constraints

- 自定义服务失败时**不得**改用 Amazon Transcribe,视频标记为 `ERROR`。
- API Key 不得出现在前端响应、日志、错误信息、workflow step 的参数或返回值里。
- 不跟随重定向。公网地址必须 `https`;RFC 1918 和 `fc00::/7` 内网地址可用 `http`;本机、链路本地、`fd00:ec2::/32` 始终拒绝。
- 发送的音频:16 kHz 单声道 64 kbps MP3。切段重叠 60 秒,最多 3 段并行,最短段 3 分钟。
- 请求超时 `max(10 分钟, 2 × 时长)`,上限 4 小时。设置页测试上限 50 秒。
- Amazon Transcribe、AssemblyAI 的行为和现有测试不变。实时字幕、桌面端、开发者 API 不动。
- 界面文案用英文。代码用 tab 缩进、双引号,不写多余注释。
- 迁移只能用 `bun run db:generate` 生成,不手改。
- 不启动 dev server。提交信息**不加** `Co-Authored-By` 等署名行(AGENTS.md)。
- 在 `feat/custom-transcription` 分支上做,不直接提交到 `dev`,不推送到公开仓库 `cap-selfhost`。

**测试命令**(下文写作 `VITEST <文件>`),在 `apps/web` 下运行,不要用 `bunx vitest`:

```bash
PATH=~/.nvm/versions/node/v24.19.0/bin:$PATH node ../../node_modules/vitest/vitest.mjs run <文件>
```

每个任务提交前:对改动文件跑 `bun run biome check --write <文件>`,再跑 `bunx tsc-rs -b`,两者都应无错误。测试里不用固定等待。

## Review Focus

1. 域名同时解析到公网和内网地址,或解析到 `fd00:ec2::254`:拒绝连接(任务 3)。
2. 服务返回 200,正文却是 HTML 或不是合法 JSON:明确报错,不保存空字幕(任务 3)。
3. 转录进行中管理员换了地址或停用服务:停止,新 Key 不发给旧地址(任务 6、9)。
4. Voice Gateway 任务已过期,404 的正文是网页:重新上传,不当成 JSON 解析(任务 5)。
5. 视频记录里没有时长(为 0):以转码后文件的时长切段(任务 4)。

## 文件结构

| 文件(`apps/web/lib/transcription/`) | 职责 |
|---|---|
| `words.ts` | 逐词类型,转成剪辑词表的输入 |
| `chunks.ts` | 切段计划、说话人对应、拼接(与厂商无关) |
| `service-config.ts` | 配置类型、校验、指纹、词汇表提示(纯函数) |
| `normalize.ts` | 服务响应 → 逐词结构,繁转简 |
| `service-http.ts` | 地址检查、固定 IP 连接、超时、错误分类 |
| `openai-service.ts` | OpenAI 兼容客户端 |
| `voice-gateway.ts` | Voice Gateway 客户端 |
| `custom-run.ts` | 音频准备、切段执行、断点续做 |
| `service-store.ts` | 数据库读写和 Key 解密 |
| `service-test.ts` | 设置页的测试 |

---

### Task 1: 抽出共用的逐词类型和切段函数

**Files:**
- Create: `apps/web/lib/transcription/words.ts`、`apps/web/lib/transcription/chunks.ts`
- Modify: `apps/web/lib/whisper.ts`、`aws-transcribe.ts`、`aws-transcribe-sync.ts`、`transcript-corrections.ts`、`transcript-word-fixes.ts`、`apps/web/workflows/transcribe.ts` 及引用这些类型的测试
- Test: `apps/web/__tests__/unit/transcription-chunks.test.ts`

**Interfaces:**
- Produces(`words.ts`):`TranscriptWord`、`TranscriptResult`(字段同现在的 `WhisperWord`、`WhisperResult`);`transcriptResultToEditResult(result: TranscriptResult): AssemblyAIEditResult`
- Produces(`chunks.ts`):`TranscribeChunk`、`planTranscribeChunks(totalSeconds, maxSeconds, overlapSeconds)`、`TimedItem`、`matchSpeakers`、`alignTimedChunks(chunks: { startSeconds: number; languageCode: string | null; items: TimedItem[] }[], overlapSeconds: number): AlignedTranscript`。`items` 的时间已经是整段录音的绝对时间。

- [ ] **Step 1: 写失败的测试**

```ts
const item = (content: string, start: number, speaker: string): TimedItem =>
	({ content, start, end: start + 1, punctuation: false, speaker });

it("keeps one label for a speaker across chunks and drops the overlap once", () => {
	const aligned = alignTimedChunks(
		[
			{ startSeconds: 0, languageCode: "zh", items: [item("a", 10, "x"), item("b", 130, "y")] },
			{ startSeconds: 120, languageCode: "zh", items: [item("b", 130, "q"), item("c", 200, "q")] },
		],
		60,
	);
	expect(aligned.items.map((i) => i.content)).toEqual(["a", "b", "c"]);
	expect(aligned.items[2]?.speaker).toBe(aligned.items[1]?.speaker);
	expect(aligned.items[0]?.speaker).not.toBe(aligned.items[1]?.speaker);
});

it("keeps the model name as reported", () => {
	expect(transcriptResultToEditResult({ language: "zh", model: "qwen3-asr", durationSeconds: 1, words: [] }).speech_model_used).toBe("qwen3-asr");
});
```

- [ ] **Step 2:** `VITEST __tests__/unit/transcription-chunks.test.ts`,预期 FAIL(模块不存在)。
- [ ] **Step 3: 移动代码。** `alignChunks` 保留原签名,内部先用 `timedItems` 转换再调用 `alignTimedChunks`。`aws-transcribe-sync.ts` 继续导出原有名字,让现有测试不用改逻辑。Whisper 路径把 `model` 自己加上 `whisper-` 前缀,保持现有输出。
- [ ] **Step 4:** `VITEST __tests__/unit/transcription-chunks.test.ts __tests__/unit/aws-transcribe.test.ts __tests__/unit/aws-transcribe-sync.test.ts __tests__/unit/whisper.test.ts __tests__/unit/transcript-corrections.test.ts __tests__/unit/transcript-word-fixes.test.ts`,预期全部 PASS。
- [ ] **Step 5:** 提交 `refactor(transcription): share word types and chunk merging`。

### Task 2: 配置规则和响应归一化

**Files:**
- Create: `apps/web/lib/transcription/service-config.ts`、`apps/web/lib/transcription/normalize.ts`
- Modify: `apps/web/package.json`、`bun.lock`(加 `opencc-js` 1.4.2)
- Test: `apps/web/__tests__/unit/transcription-service-config.test.ts`、`transcription-normalize.test.ts`

**Interfaces:**
- Consumes: 任务 1 的 `TranscriptResult`
- Produces(`service-config.ts`):

```ts
export type TranscriptionServiceKind = "openai" | "voice-gateway";
export type TranscriptionServiceConfig = {
	kind: TranscriptionServiceKind;
	baseUrl: string;
	model: string;
	maxUploadMb: number;
	maxChunkMinutes: number | null;
	sendVocabulary: boolean;
};
export function parseServiceConfig(input: unknown):
	| { ok: true; config: TranscriptionServiceConfig }
	| { ok: false; error: string };
export function sameOrigin(a: string, b: string): boolean;
export function configFingerprint(config: TranscriptionServiceConfig, language: string): string;
export function vocabularyPrompt(terms: string[], maxTokens?: number): string;
export function keyHint(key: string): string | null;
```

- Produces(`normalize.ts`):`normalizeServiceResponse(raw: unknown, model: string): TranscriptResult`、`normalizeVoiceGatewayTranscript(raw: unknown): TranscriptResult`、`class NoSpokenAudioError extends Error`(消息含 `no spoken audio`,workflow 靠它转成 `NO_AUDIO`)

- [ ] **Step 1: 写失败的配置测试**
	- `baseUrl` 去掉末尾 `/`;带用户名密码、查询串、`#`、非 http(s) 协议时 `ok: false`。
	- `kind: "voice-gateway"` 时 `model` 只接受 `lambda`、`gpu`;空模型名对 `openai` 无效。
	- `maxUploadMb` 接受 2 到 2000 的整数;`maxChunkMinutes: 2` 被拒绝,`3` 和 `null` 通过。
	- `sameOrigin("https://a.com/v1", "https://a.com/v2")` 为真;换协议、端口或主机为假。
	- 改 `baseUrl`、`model`、切段上限、`sendVocabulary`、`kind` 或语言,指纹都变;相同输入指纹相同。
	- `vocabularyPrompt` 按原顺序拼接,默认不超过 200 token(汉字按 1.5 token、其他按每 3 个字符 1 token 估算),放不下的整个词不发。
	- `keyHint("sk-1234567890ab")` 为 `"90ab"`;11 位的 Key 返回 `null`。
- [ ] **Step 2: 写失败的归一化测试**

```ts
it("puts segment punctuation back on the words", () => {
	const result = normalizeServiceResponse({
		language: "chinese", duration: 2, text: "今天發布。好的。",
		segments: [{ start: 0, end: 1, text: "今天發布。" }, { start: 1, end: 2, text: "好的。" }],
		words: [
			{ word: "今天", start: 0, end: 0.4, speaker: "S1" },
			{ word: "發布", start: 0.4, end: 1, speaker: "S1" },
			{ word: "好的", start: 1, end: 2, speaker: "S2" },
		],
	}, "m");
	expect(result.words.map((w) => w.text)).toEqual(["今天", "发布。", "好的。"]);
	expect(result.words.map((w) => w.speaker)).toEqual(["A", "A", "B"]);
	expect(result.language).toBe("zh");
});

it("estimates word times inside a segment", () => {
	const result = normalizeServiceResponse({
		language: "zh", duration: 4, text: "你好世界", segments: [{ start: 0, end: 4, text: "你好世界" }],
	}, "m");
	expect(result.words.map((w) => [w.text, w.start, w.end])).toEqual([
		["你", 0, 1], ["好", 1, 2], ["世", 2, 3], ["界", 3, 4],
	]);
});
```

	其余用例:
	- 分句文字和逐词对不上时,词和时间原样保留。
	- 无 `words` 和 `segments` 但有文字:抛 `The service returned no timestamps`。
	- 三者都为空:抛 `NoSpokenAudioError`。
	- `words` 全部时间不合法:抛错;部分不合法:只丢那几个。
	- 估算时标点并到前一个字,不单独占时间;英文按空格分词。
	- 语言名 `chinese`、`english`、`zh`、`zh-CN` 都能识别,`xx-unknown` 为 `null`;语言不是中文时不做繁转简。
	- Voice Gateway:`[{ speaker: "SPEAKER_0", start: 15.2, end: 18.7, text: "周五之前。" }]` 的每个词都带 `speaker: "A"`;`speaker` 为空字符串时为 `null`;`transcript: []` 抛 `NoSpokenAudioError`。
- [ ] **Step 3:** 跑两个测试文件,预期 FAIL。
- [ ] **Step 4: 实现。** 标点对齐:把所有分句文字拆成"文字字符"和"标点",逐词消耗文字字符(忽略大小写和空格),词后紧跟的标点追加到该词;某一句对不上就跳过这一句。繁转简用 `opencc-js/t2cn` 的 `t` → `cn`(只转字形)。
- [ ] **Step 5:** 重跑,预期 PASS。提交 `feat(transcription): service config rules and response normalization`。

### Task 3: 受限 HTTP 和 OpenAI 兼容客户端

**Files:**
- Create: `apps/web/lib/transcription/service-http.ts`、`openai-service.ts`
- Test: `apps/web/__tests__/unit/transcription-service-http.test.ts`、`transcription-openai-service.test.ts`(用 `node:http` 起真实本地服务,端口 0)

**Interfaces:**
- Consumes: 任务 2 的 `TranscriptionServiceConfig`、`normalizeServiceResponse`
- Produces:

```ts
export type AddressClass = "public" | "private" | "blocked";
export function classifyAddress(address: string): AddressClass;
export type AddressPolicy = (address: string) => AddressClass;
export class TranscriptionServiceError extends Error {
	readonly retryable: boolean;
	readonly status: number | null;
	readonly retryAfterMs: number | null;
}
export function serviceRequest(params: {
	url: string;
	method: "GET" | "POST" | "PUT";
	headers?: Record<string, string>;
	body?: FormData | Uint8Array | string;
	timeoutMs: number;
	secret?: string | null;
	classify?: AddressPolicy;
}): Promise<{ status: number; headers: Headers; text: string }>;
export function requestTimeoutMs(durationSeconds: number): number;
export function transcribeWithOpenAIService(params: {
	config: TranscriptionServiceConfig;
	apiKey: string | null;
	audio: Uint8Array;
	durationSeconds: number;
	language: string | null;
	prompt: string;
	timeoutMs?: number;
	classify?: AddressPolicy;
}): Promise<TranscriptResult>;
```

`classify` 只给测试用(本地服务在 127.0.0.1),生产代码不传。

- [ ] **Step 1: 写失败的 HTTP 测试**
	- `classifyAddress`:`8.8.8.8` 为 public;`10.0.0.1`、`172.16.0.1`、`192.168.1.1`、`fd12::1` 为 private;`127.0.0.1`、`::1`、`169.254.169.254`、`169.254.170.2`、`fe80::1`、`fd00:ec2::254`、`100.64.0.1`、`0.0.0.0`、`::ffff:127.0.0.1` 为 blocked。
	- 域名有任一 blocked 地址就拒绝;公网和内网混合也拒绝;`http://` 只在全部为 private 时允许。
	- 302 抛不可重试错误,且目标服务没有收到请求。
	- 408、429、500 和连接被重置:`retryable` 为真;400、401、404 为假;`Retry-After: 7` 得到 `retryAfterMs` 7000。
	- 超时抛可重试错误(服务接受连接但不响应,`timeoutMs: 50`)。
	- 服务把收到的 Key 写进错误正文时,错误消息里是 `[redacted]`,正文最多 300 字。
	- 响应超过 100 MB 时中止并抛不可重试错误。
	- `requestTimeoutMs(60)` 为 600000;`requestTimeoutMs(3600)` 为 7200000;`requestTimeoutMs(36000)` 为 14400000。
- [ ] **Step 2: 写失败的客户端测试**
	- 请求路径是 `{baseUrl}/audio/transcriptions`;表单含 `model`、`response_format=verbose_json`、`timestamp_granularities[]` 的 `word` 和 `segment`、文件名 `audio.mp3`。
	- `language` 为 `null` 时没有该字段;`prompt` 为空时没有该字段;没有 Key 时没有 `Authorization` 头。
	- 返回 200 加 HTML:抛不可重试错误 `The service did not return JSON`。
- [ ] **Step 3:** 跑测试,预期 FAIL。
- [ ] **Step 4: 实现。** 用 `node:http`/`node:https` 的 `request`,自定义 `lookup` 先解析并检查全部地址,再把检查过的地址交给连接;主机是 IP 字面量时直接检查。`FormData` 用 `new Response(form)` 取得正文和 `content-type`。
- [ ] **Step 5:** 重跑,预期 PASS。提交 `feat(transcription): OpenAI-compatible client with address checks`。

### Task 4: 音频准备、切段执行和断点续做

**Files:**
- Create: `apps/web/lib/transcription/custom-run.ts`
- Modify: `apps/web/lib/audio-extract.ts`
- Test: `apps/web/__tests__/unit/transcription-custom-run.test.ts`、`audio-extract.test.ts`

**Interfaces:**
- Consumes: `planTranscribeChunks`、`alignTimedChunks`、`cutMp3`、`transcribeWithOpenAIService`
- Produces:

```ts
// audio-extract.ts
export function transcodeForTranscription(inputPath: string): Promise<{ filePath: string; durationSeconds: number }>;
// custom-run.ts
export type ResultStore = {
	read: (name: string) => Promise<string | null>;
	write: (name: string, body: string) => Promise<void>;
	remove: (name: string) => Promise<void>;
};
export function maxChunkSeconds(config: TranscriptionServiceConfig, bytes: number, durationSeconds: number): number;
export function runCustomTranscription(params: {
	config: TranscriptionServiceConfig;
	audioPath: string;
	fingerprint: string;
	store: ResultStore;
	transcribe: (audio: Uint8Array, durationSeconds: number) => Promise<TranscriptResult>;
}): Promise<TranscriptResult>;
```

结果对象名:最终 `custom-<fingerprint>.json`,分段 `custom-<fingerprint>-<index>.json`。调用方的 `store` 负责加 `${userId}/${videoId}/transcription-<purpose>/` 前缀。

- [ ] **Step 1: 写失败的测试**(用 FFmpeg 的 `sine` 生成音频)
	- 分片 MP4 内容、`.mp3` 文件名的输入能转码;输出为 16000 Hz 单声道,2 秒音频的 `durationSeconds` 在 1.9 到 2.2 之间。
	- `maxChunkSeconds`:25 MB 上限、64 kbps、4 小时录音得到约 3112 秒(允许 ±5);设了 `maxChunkMinutes: 10` 时为 600。
	- 未超上限:`transcribe` 只调用一次,收到整个文件。
	- 7 分钟音频、`maxChunkMinutes: 3`:结果时间单调递增,落在 0 到 420 秒内,最大并行数为 3。
	- 第 2 段第一次失败:重跑时已完成的段不再调用 `transcribe`。
	- 已有最终结果时完全不调用 `transcribe`。
	- 成功后分段结果被删除,最终结果保留;本地临时文件被删除。
	- 某一段抛 `NoSpokenAudioError` 时当作空段;全部为空才向外抛。
- [ ] **Step 2:** 跑测试,预期 FAIL。
- [ ] **Step 3: 实现。** 转码参数 `-vn -ac 1 -ar 16000 -b:a 64k -f mp3`,输入限 `-protocol_whitelist file`,不指定输入格式。时长从本地输出文件探测,从不使用视频记录的时长。
- [ ] **Step 4:** 重跑,预期 PASS。提交 `feat(transcription): prepare, split and resume custom transcriptions`。

### Task 5: Voice Gateway 客户端

**Files:**
- Create: `apps/web/lib/transcription/voice-gateway.ts`
- Test: `apps/web/__tests__/unit/transcription-voice-gateway.test.ts`(真实本地 HTTP 服务)

**Interfaces:**
- Consumes: `serviceRequest`、`normalizeVoiceGatewayTranscript`
- Produces:

```ts
export type VoiceGatewayAccess = { baseUrl: string; apiKey: string | null; classify?: AddressPolicy };
export function uploadToVoiceGateway(access: VoiceGatewayAccess, audio: Uint8Array): Promise<string>;
export function submitVoiceGatewayTask(access: VoiceGatewayAccess, taskId: string, options: {
	mode: "lambda" | "gpu"; language: string | null; hotwords: string;
}): Promise<void>;
export type VoiceGatewayState =
	| { state: "init" | "running" | "done" | "missing" }
	| { state: "failed"; reason: string };
export function voiceGatewayState(access: VoiceGatewayAccess, taskId: string): Promise<VoiceGatewayState>;
export function fetchVoiceGatewayResult(access: VoiceGatewayAccess, taskId: string): Promise<TranscriptResult>;
```

- [ ] **Step 1: 写失败的测试**
	- 25 MB 及以下走 `POST /api/audio/upload`,文件类型 `audio/mpeg`,请求头 `X-Mcp-Api-Key`。
	- 超过 25 MB 走 `/api/audio/uploads`:每片 8 MB,最后带正确的 `size` 合并;PUT 到分片地址的请求**没有** `X-Mcp-Api-Key`。
	- 提交正文恰好为 `{ diarization: true, with_llm: false, asr_mode: "lambda", hotwords: "派单、GraphRAG" }`;有语言时多 `language`;热词为空时没有 `hotwords`。
	- `/progress` 的 `queued`、`processing` 为 running,`done` 为 done,`init` 为 init;`error` 时 `reason` 取自详情的 `errorMessage`;`cancelled` 为 failed。
	- 404 加 HTML 正文返回 `{ state: "missing" }`。
	- 结果有说话人,`model` 为 `voice-gateway-lambda`(取自 `asrMode`)。
- [ ] **Step 2:** 跑测试,预期 FAIL。
- [ ] **Step 3: 实现。** 分片地址也经 `serviceRequest`,用同一套地址规则(公网必须 `https`)。
- [ ] **Step 4:** 重跑,预期 PASS。提交 `feat(transcription): Voice Gateway client`。

### Task 6: 配置表和读写

**Files:**
- Modify: `packages/database/schema.ts`
- Create: `apps/web/lib/transcription/service-store.ts`;迁移由 `bun run db:generate` 生成
- Test: `apps/web/__tests__/unit/transcription-service-store.test.ts`

**Interfaces:**
- Consumes: 任务 2 的配置类型、`keyHint`、`sameOrigin`;`encrypt`/`decrypt`
- Produces:

```ts
export type ServiceTestResult = {
	testedAt: string; passed: boolean; wordTimes: boolean; speakers: boolean;
	punctuation: boolean; seconds: number; text: string; error: string | null;
};
export type ServiceView = TranscriptionServiceConfig & {
	active: boolean; hasKey: boolean; keyHint: string | null; lastTest: ServiceTestResult | null;
};
export function serviceViews(orgId: string): Promise<ServiceView[]>;
export function activeService(orgId: string | null): Promise<TranscriptionServiceConfig | null>;
export function readServiceKey(orgId: string, config: TranscriptionServiceConfig): Promise<string | null>;
export type KeyChange = { action: "keep" } | { action: "remove" } | { action: "replace"; key: string };
export function resolveKey(orgId: string, config: TranscriptionServiceConfig, change: KeyChange):
	Promise<{ ok: true; key: string | null } | { ok: false; error: string }>;
export function recordTest(orgId: string, userId: string, config: TranscriptionServiceConfig, key: string | null, result: ServiceTestResult): Promise<void>;
export function saveService(orgId: string, userId: string, config: TranscriptionServiceConfig, change: KeyChange, active: boolean):
	Promise<{ ok: true } | { ok: false; error: string }>;
export function useDeploymentDefault(orgId: string, userId: string): Promise<void>;
export class ServiceChangedError extends Error {}
```

表 `organization_transcription_services`:联合主键 `(organizationId, kind)`,列按设计第四节;`lastTest` 的 JSON 另含 `fingerprint`,它是"配置 + Key"用 `NEXTAUTH_SECRET` 做的 HMAC,`serviceViews` 不返回它。

- [ ] **Step 1: 写失败的测试**
	- `keep` 且 `baseUrl` 换了主机、协议或端口:返回错误 `Enter the API key again for the new address`。只改路径时允许。
	- `saveService(active: true)` 在没有测试、测试失败、测试后改过配置、测试后换过 Key 时都返回 `Test this configuration before turning it on`。
	- 启用一种服务会停用另一种,两个更新在同一事务;`useDeploymentDefault` 停用全部并保留配置。
	- `recordTest`:没有该行时插入未启用的一行;已有该行时只更新 `lastTest`,不改正在使用的地址、模型和 Key。
	- `readServiceKey`:服务已停用,或地址、模型与传入的不同,抛 `ServiceChangedError`。
	- `serviceViews` 的 JSON 里不含 Key 原文、`encryptedApiKey` 和 `fingerprint`。
- [ ] **Step 2:** 跑测试,预期 FAIL。
- [ ] **Step 3:** 改 `schema.ts`,运行 `bun run db:generate`。预期生成 `0078_*.sql`,只含一条 `CREATE TABLE`;有别的改动就停下查原因。
- [ ] **Step 4:** 实现 `service-store.ts`,重跑测试,预期 PASS。
- [ ] **Step 5:** 提交 `feat(database): per-organization transcription services`。

### Task 7: 设置接口和测试按钮的后端

**Files:**
- Create: `apps/web/lib/transcription/service-test.ts`、`apps/web/app/api/organization/transcription-service/route.ts`、`.../transcription-service/test/route.ts`、`apps/web/lib/transcription/test-audio.ts`(内嵌 base64 的测试音频)
- Test: `apps/web/__tests__/unit/transcription-service-route.test.ts`、`transcription-service-test.test.ts`

**Interfaces:**
- Consumes: 任务 3、5 的客户端,任务 6 的读写函数
- Produces:
	- `testService(config, key, options?: { timeoutMs?: number; classify?: AddressPolicy }): Promise<ServiceTestResult>`,默认 50 秒
	- `GET /api/organization/transcription-service` → `{ canEdit, deploymentDefault: "Amazon Transcribe" | "Whisper" | "AssemblyAI" | null, services: ServiceView[] }`
	- `PUT` 正文 `{ use: "default" }` 或 `{ use: "custom", config, key: KeyChange, active: boolean }`
	- `POST .../test` 正文 `{ config, key: KeyChange }` → `ServiceTestResult`

- [ ] **Step 1: 生成测试音频。** 用 Amazon Polly 的一个中文女声和一个英文男声合成约 15 秒对话(中文里夹英文术语),转成 16 kHz 单声道 64 kbps MP3,约 120 KB。文字:"今天先定发布时间,Agent 的部分下周再说。" / "Sounds good. Let's ship it on Friday." / "好的,我来更新文档。"
- [ ] **Step 2: 写失败的测试**
	- 未登录 401;普通成员 GET 可以,`canEdit: false`,PUT 和测试接口 403;跨站请求被拒绝(沿用词汇表接口的检查)。
	- 保存和测试接口都强制"换主机要重新输入 Key"。
	- 测试通过的条件是返回了时间戳;没有说话人仍算通过,`speakers: false`。只有分句时间时 `wordTimes: false`。
	- 服务报错时 `passed: false`,`error` 含 HTTP 状态,不含 Key。
	- Voice Gateway 超时未完成时 `error` 为 `The test did not finish in 50 seconds. If the service was idle, try again.`
	- 任何响应正文都不含 Key。
- [ ] **Step 3:** 跑测试,预期 FAIL;实现;重跑,预期 PASS。
- [ ] **Step 4:** 提交 `feat(web): transcription service settings API`。

### Task 8: 设置页

**Files:**
- Create: `apps/web/app/(org)/dashboard/settings/organization/transcription/TranscriptionService.tsx`
- Modify: 同目录 `page.tsx`、`TranscriptionVocabulary.tsx`
- Test: `apps/web/__tests__/unit/transcription-service-settings.test.tsx`

**Interfaces:**
- Consumes: 任务 7 的三个接口;现有 `SettingsCard`、`SettingsRow`、`SettingsNotice`、`StatusChip`

- [ ] **Step 1: 写失败的测试**
	- 三个选项:部署默认服务名(带 `deployment default`)、`Custom service`、`Voice Gateway`。
	- 选 Voice Gateway 时显示 `Recognition`(`Lambda`、`GPU`),不显示 `Model`、`Max upload`、`Max length`;切换选项不丢另一种的输入。
	- 已存 Key 显示 `Saved · ends in 3f9a` 和 `Replace`、`Remove`;改了主机后变成必填输入框。
	- 配置改动后、测试通过前,`Save` 不可用;选部署默认时不需要测试。
	- 测试结果显示文字、耗时、`Word times`、`Speakers`、`Punctuation`;只有分句时间时显示 `Word positions are estimated, so cuts made from the transcript may be slightly off.`
	- 普通成员看到地址和模型,没有输入框和按钮。
	- 选 Voice Gateway 时显示 `Recordings are also stored in Voice Gateway, for 7 days by default. Deleting a video here does not delete that copy.`
- [ ] **Step 2:** 跑测试,预期 FAIL;实现;重跑,预期 PASS。
- [ ] **Step 3:** 启用自定义服务时,词汇表区块加一句 `Terms are sent to the custom service as a prompt. The status below is for Amazon Transcribe only.`
- [ ] **Step 4:** 提交 `feat(web): choose the transcription service in settings`。

### Task 9: 接入 workflow

**Files:**
- Modify: `apps/web/workflows/transcribe.ts`
- Test: `apps/web/__tests__/unit/transcribe-custom-service.test.ts`、`workflow-sandbox-env.test.ts`(现有,保持通过)

**Interfaces:**
- Consumes: 任务 3 到 6 的函数
- Produces(workflow 内部):

```ts
type SelectedBackend =
	| { backend: "transcribe" | "whisper" | "assemblyai" }
	| { backend: "openai" | "voice-gateway"; config: TranscriptionServiceConfig };
async function selectTranscriptionBackend(orgId: string | null): Promise<SelectedBackend>; // step
async function transcribeWithCustomService(...): Promise<TranscriptionArtifacts>; // step,OpenAI 兼容
async function startVoiceGateway(...): Promise<void>;  // step:上传、存任务 ID、提交
async function checkVoiceGateway(...): Promise<"running" | "failed" | "done">; // step
async function finishVoiceGateway(...): Promise<TranscriptionArtifacts>; // step
```

两个入口共用一个 workflow 级函数 `transcribeWithSelectedService(...)`,`purpose` 为 `"transcript"` 或 `"edit-transcript"`。

- [ ] **Step 1: 写失败的测试**
	- 视频组织启用了服务就用它;没启用则结果与现在相同。
	- 自定义服务失败后,Amazon Transcribe 没有被调用,视频为 `ERROR`。
	- 可重试错误变成 `RetryableError`(带 `retryAfter`),不可重试和 `ServiceChangedError` 变成 `FatalError`。
	- `NoSpokenAudioError` 走 `NO_AUDIO`。
	- `startVoiceGateway` 重跑:已有任务 ID 且状态为 running 或 done 时不上传、不提交;`init` 时只提交;`missing` 时重新上传。
	- Voice Gateway 状态为 `error` 时继续每 15 秒查询,期间变成 done 则成功;满 15 分钟仍是 `error` 才失败。总等待上限 4 小时。
	- 两个入口都覆盖;补词表入口的语言为自动识别,且不做错词修正。
	- 传给各 step 的参数和返回值序列化后不含 Key。
- [ ] **Step 2:** 跑测试,预期 FAIL。
- [ ] **Step 3: 实现。** 等待用 workflow 的 `sleep("15s")`,不在 step 里等。任务 ID 存为 `voice-gateway-<fingerprint>.json`,与任务 4 的结果放在同一前缀下;最终结果也存一份,重试时复用。结果经过 `cleanTranscriptWords`。日志只写视频 ID、服务类型、耗时。
- [ ] **Step 4:** `VITEST __tests__/unit/transcribe-custom-service.test.ts __tests__/unit/workflow-sandbox-env.test.ts`,再跑 `VITEST __tests__/unit` 全部,预期没有新增失败。
- [ ] **Step 5:** 提交 `feat(transcription): use the organization's transcription service`。

### Task 10: 文档、第一次部署和实测

**Files:**
- Modify: `README.md`、`infra-aws/DEPLOY.md`、`design/notes/aws-deployment-runbook.md`

- [ ] **Step 1:** 文档写明:怎么配置两种服务、Voice Gateway 的密钥权限和 7 天留存、没有部署默认服务时不能只靠自定义服务、失败不会回退。改正 README 里"Whisper 作回退"的说法。
- [ ] **Step 2:** `bun run typecheck`、`bun run lint`、`bun run lint:tests` 和 `apps/web` 全部单元测试,预期通过。
- [ ] **Step 3: 部署前先向用户确认**,再按 `infra-aws/DEPLOY.md` 执行 `./infra-aws/scripts/deploy.sh`。预期迁移成功,网站可打开。
- [ ] **Step 4: 不改设置先转一段新录音**,预期仍走 Amazon Transcribe,结果正常。
- [ ] **Step 5: 用真实服务实测**(地址和 Key 由用户在设置页填写,不经聊天传递)。每种可用的服务各测:一段短中文、一段 30 分钟以上、一段无人声。检查字幕、点击跳转、说话人、按文字剪辑、AI 总结。没有凭证的服务记为"未实测",不算通过。
- [ ] **Step 6:** 切回部署默认,再转一段,预期走 Amazon Transcribe。提交 `docs: custom transcription services`。

### Task 11: 移除 Whisper 转录(web 和环境变量)

**前提:** 任务 10 的 Step 4 到 6 已通过。

**Files:**
- Create: `apps/web/lib/media-tasks.ts`、`apps/web/lib/transcription/configured.ts`
- Delete: `apps/web/lib/whisper.ts`、`apps/web/__tests__/unit/whisper.test.ts`(仍适用的用例移到新测试)
- Modify: `apps/web/workflows/{transcribe,visual-timeline,material-processing,artifact-preview,edit-video,process-video,finalize-desktop-recording}.ts`、`apps/web/lib/{transcribe,queue-video-transcription,desktop-segments-finalization,video-qa/timeline}.ts`、`apps/web/actions/videos/get-status.ts`、`apps/web/app/s/[videoId]/page.tsx`、`packages/env/server.ts`、`workflow-sandbox-env.test.ts`
- Test: `apps/web/__tests__/unit/media-tasks.test.ts`

**Interfaces:**
- Produces: `startMediaTask(params: { bucket: string; inputKey: string; outputKey: string; mode: "keyframes" | "render-pages"; environment?: Record<string, string> }): Promise<string>`、`isMediaTaskConfigured(): boolean`、`isTranscriptionConfigured(): boolean`(在 `configured.ts`)
- 环境变量:`MEDIA_TASK_CLUSTER_ARN`、`MEDIA_TASK_DEFINITION_ARN`、`MEDIA_TASK_SUBNET_IDS`、`MEDIA_TASK_SECURITY_GROUP_ID`

- [ ] **Step 1: 写失败的测试**
	- 只配了媒体任务时,`isMediaTaskConfigured()` 为真,`isTranscriptionConfigured()` 为假。
	- `startMediaTask` 发出的容器名是 `whisper`,环境变量含 `TASK_MODE`。
	- `TRANSCRIPTION_BACKEND` 不再接受 `whisper`。
- [ ] **Step 2:** 跑测试,预期 FAIL;实现;把 `isMediaTaskConfigured` 加进 `workflow-sandbox-env.test.ts` 的检查;重跑全部单元测试,预期通过。
- [ ] **Step 3:** `grep -rniE "whisper" apps/web packages/env/server.ts --include=*.ts --include=*.tsx --exclude-dir=node_modules`,预期只剩容器名 `whisper` 和公开 API 的模型名。
- [ ] **Step 4:** 提交 `refactor(web)!: drop Whisper transcription, keep media tasks`。

### Task 12: 容器和基础设施改名

**Files:**
- Rename: `apps/whisper-server` → `apps/media-tasks`;`infra-aws/lib/whisper.ts` → `media-tasks.ts`;`infra-aws/test/whisper.test.ts` → `media-tasks.test.ts`
- Delete: 容器里的 `transcribe.py`、`diarize.py`、`simplified.py` 及 `test_transcribe.py`、`test_diarize.py`、`test_simplified.py`、`test_merge_latin_runs.py`
- Modify: 容器的 `Dockerfile`、`pyproject.toml`、`uv.lock`、`src/main.py`;`infra-aws/lib/{cap-stack,config}.ts`、`infra-aws/scripts/{deploy,build-images}.sh`、`infra-aws/test/compute.test.ts`、`infra-aws/DEPLOY.md`、`README.md`、runbook
- Test: `apps/media-tasks/tests/test_main.py`

- [ ] **Step 1: 写失败的测试**:没有 `TASK_MODE` 或值为 `transcribe` 时,`main()` 以非零状态退出,消息为 `TASK_MODE must be keyframes or render-pages`。
- [ ] **Step 2: 改容器。** `keyframes.py` 用到 `numpy`,现在靠 `faster-whisper` 间接安装,要显式写进 `pyproject.toml`;依赖只留 `boto3`、`numpy`、`pymupdf`,再 `uv lock`。Dockerfile 去掉两段模型下载,保留 `ffmpeg`、LibreOffice 和字体。
- [ ] **Step 3:** 在 `apps/media-tasks` 运行 `uv run --extra dev pytest`,预期通过。构建镜像,在容器里各跑一次 `python -c "import src.keyframes, src.render_pages"`,预期无错误。
- [ ] **Step 4: 改 CDK。** 构造 ID `Whisper`、ECR 仓库、输出名 `WhisperRepositoryUri`、容器名都**不改**。去掉 `WHISPER_MODEL` 和 `whisperModel`。脚本参数改为 `--with-media-tasks`。
- [ ] **Step 5:** 在 `infra-aws` 运行 `bun run test`,再 `bunx cdk diff`。预期只有任务定义和 `cap-web` 环境变量变化,**没有**安全组、ECR 仓库、数据库或存储的替换;有就停下。
- [ ] **Step 6:** 提交 `refactor(infra)!: whisper-server becomes media-tasks`。

### Task 13: 第二次部署和验证

- [ ] **Step 1: 部署前先向用户确认**,再执行 `./infra-aws/scripts/deploy.sh --with-media-tasks`。
- [ ] **Step 2:** 新录一段带画面变化的视频,预期生成画面时间线;媒体任务日志有 `wrote N frames`。
- [ ] **Step 3:** 上传一份 PPT 材料,预期显示页面;生成一个 PPT 文件,预期有预览。日志有 `rendered N of M pages`。
- [ ] **Step 4:** 用部署默认和已配置的自定义服务各转一段,预期正常。
- [ ] **Step 5:** 把两次部署的结果和未实测的项目写进 runbook,提交 `docs: media tasks deployment notes`。
