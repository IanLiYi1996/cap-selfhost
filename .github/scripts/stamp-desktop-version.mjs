// Sets the desktop app's version (apps/desktop-gpui/Cargo.toml and the
// files kept in step with it) for the self-hosted desktop build.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+([-+][\w.]+)?$/.test(version ?? "")) {
	console.error(`Not a version: ${version}`);
	process.exit(1);
}
const manifest = "apps/desktop-gpui/Cargo.toml";
const toml = fs.readFileSync(manifest, "utf8");
if (!/^version = ".*"$/m.test(toml)) {
	console.error(`No package version line in ${manifest}`);
	process.exit(1);
}
fs.writeFileSync(
	manifest,
	toml.replace(/^version = ".*"$/m, `version = "${version}"`),
);
execFileSync(process.execPath, ["scripts/sync-desktop-versions.mjs"], {
	stdio: "inherit",
});
console.log(`Stamped ${manifest} with ${version}`);
