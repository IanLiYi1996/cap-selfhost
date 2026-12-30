import {
	DeleteObjectCommand,
	GetObjectCommand,
	NoSuchKey,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { serverEnv } from "@cap/env";

/** Short-lived files in the deployment's own bucket, shared with its tasks. */
export type VoiceFiles = {
	read: (key: string) => Promise<string | null>;
	write: (
		key: string,
		body: string | Uint8Array,
		contentType?: string,
	) => Promise<unknown>;
	remove: (key: string) => Promise<unknown>;
};

export function voiceFiles(): VoiceFiles {
	const { CAP_AWS_REGION: region, CAP_AWS_BUCKET: Bucket } = serverEnv();
	const client = new S3Client({ region });
	return {
		read: async (Key) => {
			try {
				const object = await client.send(new GetObjectCommand({ Bucket, Key }));
				return (await object.Body?.transformToString()) ?? null;
			} catch (error) {
				if (error instanceof NoSuchKey) return null;
				throw error;
			}
		},
		write: (Key, Body, ContentType = "application/json") =>
			client.send(new PutObjectCommand({ Bucket, Key, Body, ContentType })),
		remove: (Key) => client.send(new DeleteObjectCommand({ Bucket, Key })),
	};
}
