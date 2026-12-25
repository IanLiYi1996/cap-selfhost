import { audioUploadExtension } from "@/lib/audio-upload-types";

type MediaFileLike = Pick<File, "name" | "type">;

export const isSupportedVideoFile = (file: MediaFileLike) =>
	file.type.startsWith("video/") ||
	/\.(mov|mp4|avi|mkv|webm|m4v)$/i.test(file.name);

export const getSupportedImageContentType = (file: MediaFileLike) => {
	if (file.type === "image/png") return "image/png";
	if (file.type === "image/jpeg") return "image/jpeg";
	if (/\.png$/i.test(file.name)) return "image/png";
	if (/\.jpe?g$/i.test(file.name)) return "image/jpeg";
	return null;
};

/** Audio becomes a Cap over a black picture (see lib/audio-only-upload.ts). */
export const getSupportedAudioExtension = (file: MediaFileLike) =>
	file.type.startsWith("video/")
		? null
		: audioUploadExtension(file.name, file.type);

export const isSupportedMediaFile = (file: MediaFileLike) =>
	getSupportedImageContentType(file) !== null ||
	isSupportedVideoFile(file) ||
	getSupportedAudioExtension(file) !== null;
