import { describe, expect, test } from "bun:test";
import { defaultX264Preset } from "../../lib/media-video";

describe("defaultX264Preset", () => {
	test("uses medium unless the environment names a known preset", () => {
		expect(defaultX264Preset({})).toBe("medium");
		expect(defaultX264Preset({ MEDIA_SERVER_X264_PRESET: " VeryFast " })).toBe(
			"veryfast",
		);
		expect(defaultX264Preset({ MEDIA_SERVER_X264_PRESET: "placebo; rm" })).toBe(
			"medium",
		);
	});
});
