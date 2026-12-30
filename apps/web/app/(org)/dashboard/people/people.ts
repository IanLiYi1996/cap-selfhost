import type {
	PendingSuggestion,
	Person as StoredPerson,
} from "@/lib/speakers/store";

/** As they arrive: dates are text. */
type Sent<T> = {
	[K in keyof T]: T[K] extends Date
		? string
		: T[K] extends Date | null
			? string | null
			: T[K] extends (infer Item)[]
				? Item extends object
					? Sent<Item>[]
					: T[K]
				: T[K];
};

export type Person = Sent<StoredPerson>;
export type Pending = Sent<PendingSuggestion>;

export async function send<T>(
	url: string,
	method = "GET",
	body?: unknown,
): Promise<T> {
	const response = await fetch(url, {
		...(method === "GET" ? {} : { method }),
		...(body === undefined
			? {}
			: { body: body instanceof FormData ? body : JSON.stringify(body) }),
	});
	const answer = await response.json().catch(() => null);
	if (!response.ok) throw new Error(answer?.error ?? "Something went wrong.");
	return answer;
}

export const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : "Something went wrong.";

export const formatDate = (iso: string) =>
	new Date(iso).toLocaleDateString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
	});

export const count = (amount: number, thing: string) =>
	`${amount} ${thing}${amount === 1 ? "" : "s"}`;
