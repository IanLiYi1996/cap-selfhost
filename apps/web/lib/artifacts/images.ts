/** Images a document embeds: keyframes, material pages and run_python
 * output, looked up by the refs the Q&A tools hand the model. */

export type ResolvedImage = {
	data: Uint8Array;
	mediaType: "image/jpeg" | "image/png";
	width: number;
	height: number;
};

export type ImageSource = {
	load(ref: string): Promise<ResolvedImage | null>;
	/** Where the image comes from on the share page, for formats that link
	 * instead of embedding. */
	href(ref: string): string | null;
};

export const noImages: ImageSource = {
	load: async () => null,
	href: () => null,
};

/** Width and height from a PNG or JPEG header; null for anything else. */
export function imageSize(data: Uint8Array): {
	width: number;
	height: number;
	mediaType: ResolvedImage["mediaType"];
} | null {
	if (
		data.length > 24 &&
		data[0] === 0x89 &&
		data[1] === 0x50 &&
		data[2] === 0x4e &&
		data[3] === 0x47
	) {
		const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
		return {
			width: view.getUint32(16),
			height: view.getUint32(20),
			mediaType: "image/png",
		};
	}
	if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
		let offset = 2;
		while (offset + 9 < data.length) {
			if (data[offset] !== 0xff) {
				offset += 1;
				continue;
			}
			const marker = data[offset + 1] ?? 0;
			const length = ((data[offset + 2] ?? 0) << 8) | (data[offset + 3] ?? 0);
			// SOF0-SOF15 carry the frame size, except DHT (C4), JPG (C8), DAC (CC).
			if (
				marker >= 0xc0 &&
				marker <= 0xcf &&
				marker !== 0xc4 &&
				marker !== 0xc8 &&
				marker !== 0xcc
			) {
				return {
					height: ((data[offset + 5] ?? 0) << 8) | (data[offset + 6] ?? 0),
					width: ((data[offset + 7] ?? 0) << 8) | (data[offset + 8] ?? 0),
					mediaType: "image/jpeg",
				};
			}
			if (length < 2) return null;
			offset += 2 + length;
		}
	}
	return null;
}

export function toResolvedImage(data: Uint8Array): ResolvedImage | null {
	const size = imageSize(data);
	return size && size.width > 0 && size.height > 0 ? { data, ...size } : null;
}

/** The largest box of the given aspect ratio that fits in w x h. */
export function fitInside(
	image: { width: number; height: number },
	w: number,
	h: number,
): { w: number; h: number } {
	const scale = Math.min(w / image.width, h / image.height);
	return { w: image.width * scale, h: image.height * scale };
}
