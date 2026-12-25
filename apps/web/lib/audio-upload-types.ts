/** Audio files accepted as uploads; see lib/audio-only-upload.ts. */

export const AUDIO_UPLOAD_EXTENSIONS = [
	"mp3",
	"m4a",
	"aac",
	"wav",
	"ogg",
	"opus",
	"flac",
] as const;

export type AudioUploadExtension = (typeof AUDIO_UPLOAD_EXTENSIONS)[number];

const AUDIO_KEY = new RegExp(`\\.(${AUDIO_UPLOAD_EXTENSIONS.join("|")})$`, "i");

/** Audio uploads are told apart by their key, so no bytes are read to tell. */
export const isAudioUploadKey = (key: string) => AUDIO_KEY.test(key);

export const wrappedAudioKey = (key: string) => key.replace(AUDIO_KEY, ".mp4");

const CONTENT_TYPES: Record<AudioUploadExtension, string> = {
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	wav: "audio/wav",
	ogg: "audio/ogg",
	opus: "audio/ogg",
	flac: "audio/flac",
};

export const audioContentType = (extension: AudioUploadExtension) =>
	CONTENT_TYPES[extension];

export function audioUploadExtension(
	fileName: string,
	contentType: string,
): AudioUploadExtension | null {
	const fromName = fileName.split(".").at(-1)?.toLowerCase();
	const known = AUDIO_UPLOAD_EXTENSIONS.find((ext) => ext === fromName);
	if (known) return known;
	const byType: Record<string, AudioUploadExtension> = {
		"audio/mpeg": "mp3",
		"audio/mp4": "m4a",
		"audio/x-m4a": "m4a",
		"audio/aac": "aac",
		"audio/wav": "wav",
		"audio/x-wav": "wav",
		"audio/ogg": "ogg",
		"audio/opus": "opus",
		"audio/flac": "flac",
	};
	return byType[contentType.split(";")[0]?.trim().toLowerCase() ?? ""] ?? null;
}

/** The second file of a two-file audio upload, mixed with the first. */
export const secondAudioKey = (
	rawFileKey: string,
	extension: AudioUploadExtension,
) =>
	rawFileKey.replace(/raw-upload\.[^./]+$/, `raw-upload-second.${extension}`);
