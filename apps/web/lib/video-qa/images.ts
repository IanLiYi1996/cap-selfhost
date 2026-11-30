import type { ImageSource } from "@/lib/artifacts/images";
import { loadStoredImage } from "@/lib/artifacts/storage-images";
import { knowledgeHref } from "@/lib/knowledge/results";
import {
	findMaterial,
	type LoadedMaterial,
} from "@/lib/video-materials/context";
import type { Bucket } from "@/lib/video-materials/storage";
import type { FramesIndex } from "./artifacts";

/**
 * Images one recording's Q&A can put in a file: frame@<seconds> is the
 * stored frame nearest that time, material:<file name>#<page> a material's
 * page image.
 */
export function parseRecordingImageRef(
	ref: string,
):
	| { kind: "frame"; seconds: number }
	| { kind: "material"; material: string; page: number }
	| null {
	const frame = ref.match(/^frame@(\d+(?:\.\d+)?)$/);
	if (frame?.[1]) return { kind: "frame", seconds: Number(frame[1]) };
	const material = ref.match(/^material:(.+)#(\d+)$/);
	if (material?.[1] && material[2]) {
		return {
			kind: "material",
			material: material[1],
			page: Number(material[2]),
		};
	}
	return null;
}

export function nearestFrame(frames: FramesIndex | null, seconds: number) {
	let best: FramesIndex["frames"][number] | null = null;
	for (const frame of frames?.frames ?? []) {
		if (!best || Math.abs(frame.t - seconds) < Math.abs(best.t - seconds)) {
			best = frame;
		}
	}
	return best;
}

export function recordingImageSource(options: {
	bucket: Bucket;
	videoId: string;
	framesIndex: FramesIndex | null;
	materials: readonly LoadedMaterial[];
	baseUrl: string;
}): ImageSource {
	const base = options.baseUrl.replace(/\/+$/, "");
	const locate = (ref: string) => {
		const parsed = parseRecordingImageRef(ref);
		if (parsed?.kind === "frame") {
			const frame = nearestFrame(options.framesIndex, parsed.seconds);
			return frame
				? {
						key: frame.key,
						href: knowledgeHref({
							videoId: options.videoId,
							start: frame.t,
							materialId: null,
							page: null,
						}),
					}
				: null;
		}
		if (parsed?.kind === "material") {
			const material = findMaterial(options.materials, parsed.material);
			const page = material?.pages.find((p) => p.n === parsed.page);
			return material && page?.imageKey
				? {
						key: page.imageKey,
						href: knowledgeHref({
							videoId: options.videoId,
							start: null,
							materialId: material.id,
							page: page.n,
						}),
					}
				: null;
		}
		return null;
	};
	return {
		load: async (ref) => {
			const found = locate(ref);
			return found ? loadStoredImage(options.bucket, found.key) : null;
		},
		href: (ref) => {
			const found = locate(ref);
			return found ? `${base}${found.href}` : null;
		},
	};
}
