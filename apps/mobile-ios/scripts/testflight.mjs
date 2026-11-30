#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [command, ...args] = process.argv.slice(2);
const KEY_ID = process.env.APPSTORE_KEY_ID;
const ISSUER_ID = process.env.APPSTORE_ISSUER_ID;
const BUNDLE_ID = process.env.CAP_BUNDLE_ID ?? "com.capselfhost.app";
const GROUP_NAME = process.env.TESTFLIGHT_GROUP ?? "Test";
const POLL_MS = 30_000;

function die(message) {
	console.error(`ERROR: ${message}`);
	process.exit(1);
}

if (!KEY_ID || !ISSUER_ID) die("Set APPSTORE_KEY_ID and APPSTORE_ISSUER_ID");
const keyPath =
	process.env.APPSTORE_KEY_PATH ??
	path.join(
		os.homedir(),
		".appstoreconnect/private_keys",
		`AuthKey_${KEY_ID}.p8`,
	);
if (!fs.existsSync(keyPath)) die(`Missing App Store Connect key: ${keyPath}`);
const privateKey = fs.readFileSync(keyPath);

function token() {
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const now = Math.floor(Date.now() / 1000);
	const unsigned = `${encode({ alg: "ES256", kid: KEY_ID, typ: "JWT" })}.${encode({ iss: ISSUER_ID, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" })}`;
	const signature = crypto.sign("sha256", Buffer.from(unsigned), {
		key: privateKey,
		dsaEncoding: "ieee-p1363",
	});
	return `${unsigned}.${signature.toString("base64url")}`;
}

async function api(method, urlPath, body) {
	const response = await fetch(
		`https://api.appstoreconnect.apple.com${urlPath}`,
		{
			method,
			headers: {
				Authorization: `Bearer ${token()}`,
				"Content-Type": "application/json",
			},
			body: body && JSON.stringify(body),
		},
	);
	if (response.status === 204) return null;
	const json = await response.json().catch(() => null);
	if (!response.ok)
		die(
			`${method} ${urlPath} -> ${response.status} ${JSON.stringify(json?.errors ?? json)}`,
		);
	return json;
}

async function allPages(urlPath) {
	const data = [];
	let next = urlPath;
	while (next) {
		const page = await api("GET", next);
		data.push(...page.data);
		const link = page.links?.next ? new URL(page.links.next) : null;
		next = link ? `${link.pathname}${link.search}` : null;
	}
	return data;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findApp() {
	const apps = await api(
		"GET",
		`/v1/apps?filter[bundleId]=${BUNDLE_ID}&fields[apps]=name,bundleId`,
	);
	const app = apps.data.find((a) => a.attributes.bundleId === BUNDLE_ID);
	if (!app)
		die(
			`No App Store Connect app for ${BUNDLE_ID}. Create it at https://appstoreconnect.apple.com/apps first.`,
		);
	return app;
}

async function nextBuild() {
	const app = await findApp();
	const builds = await allPages(
		`/v1/builds?filter[app]=${app.id}&limit=200&fields[builds]=version`,
	);
	const latest = Math.max(
		0,
		...builds.map((b) => Number(b.attributes.version)),
	);
	if (!Number.isSafeInteger(latest))
		die("App Store Connect returned a non-numeric build number");
	console.log(latest + 1);
}

async function setWhatsNew(buildId, whatsNew) {
	const existing = await api(
		"GET",
		`/v1/builds/${buildId}/betaBuildLocalizations?fields[betaBuildLocalizations]=locale`,
	);
	const localization = existing.data.find(
		(l) => l.attributes.locale === "en-US",
	);
	if (localization) {
		await api("PATCH", `/v1/betaBuildLocalizations/${localization.id}`, {
			data: {
				type: "betaBuildLocalizations",
				id: localization.id,
				attributes: { whatsNew },
			},
		});
	} else {
		await api("POST", "/v1/betaBuildLocalizations", {
			data: {
				type: "betaBuildLocalizations",
				attributes: { locale: "en-US", whatsNew },
				relationships: { build: { data: { type: "builds", id: buildId } } },
			},
		});
	}
	console.log(`==> What to Test: ${whatsNew}`);
}

async function ensureGroup(appId) {
	const groups = await allPages(`/v1/apps/${appId}/betaGroups?limit=200`);
	const existing = groups.find(
		(g) => g.attributes.isInternalGroup && g.attributes.name === GROUP_NAME,
	);
	if (existing) return existing;
	const created = await api("POST", "/v1/betaGroups", {
		data: {
			type: "betaGroups",
			attributes: {
				name: GROUP_NAME,
				isInternalGroup: true,
				hasAccessToAllBuilds: false,
			},
			relationships: { app: { data: { type: "apps", id: appId } } },
		},
	});
	console.log(`==> Created internal TestFlight group "${GROUP_NAME}"`);
	return created.data;
}

async function distribute(version, marketingVersion) {
	if (!/^\d+$/.test(version ?? "")) die("Usage: distribute <build> [version]");
	const app = await findApp();
	const started = Date.now();
	let build;
	for (;;) {
		const builds = await api(
			"GET",
			`/v1/builds?filter[app]=${app.id}&filter[version]=${version}&include=preReleaseVersion&fields[builds]=version,processingState,preReleaseVersion&fields[preReleaseVersions]=version`,
		);
		const versions = new Map(
			(builds.included ?? []).map((v) => [v.id, v.attributes.version]),
		);
		build = builds.data.find(
			(b) =>
				!marketingVersion ||
				versions.get(b.relationships?.preReleaseVersion?.data?.id) ===
					marketingVersion,
		);
		const state = build?.attributes.processingState ?? "NOT_FOUND";
		console.log(
			`    ${new Date().toISOString().slice(11, 19)} build ${version}: ${state}`,
		);
		if (state === "VALID") break;
		if (build && state !== "PROCESSING") die(`Build ${version} is ${state}`);
		if (Date.now() - started > 45 * 60_000)
			die(`Timed out waiting for build ${version} to process`);
		await wait(POLL_MS);
	}

	const detail = await api("GET", `/v1/builds/${build.id}/buildBetaDetail`);
	if (
		detail.data.attributes.internalBuildState === "MISSING_EXPORT_COMPLIANCE"
	) {
		await api("PATCH", `/v1/builds/${build.id}`, {
			data: {
				type: "builds",
				id: build.id,
				attributes: { usesNonExemptEncryption: false },
			},
		});
		console.log("==> Answered export compliance: no non-exempt encryption");
	}

	if (process.env.WHATS_NEW) await setWhatsNew(build.id, process.env.WHATS_NEW);

	const group = await ensureGroup(app.id);
	const groupBuilds = await allPages(
		`/v1/betaGroups/${group.id}/builds?limit=200&fields[builds]=version`,
	);
	if (!groupBuilds.some((b) => b.id === build.id)) {
		await api("POST", `/v1/builds/${build.id}/relationships/betaGroups`, {
			data: [{ type: "betaGroups", id: group.id }],
		});
	}

	let internalState;
	for (let attempt = 0; attempt < 12; attempt++) {
		const beta = await api("GET", `/v1/builds/${build.id}/buildBetaDetail`);
		internalState = beta.data.attributes.internalBuildState;
		if (internalState === "IN_BETA_TESTING") break;
		await wait(5_000);
	}
	if (internalState !== "IN_BETA_TESTING")
		die(`Internal TestFlight state is ${internalState}`);
	console.log(
		`==> ${app.attributes.name} build ${version} is VALID and IN_BETA_TESTING for "${GROUP_NAME}"`,
	);
}

const SIGNED_TARGETS = [
	{
		target: "Cap",
		bundleId: BUNDLE_ID,
		capabilities: ["APP_GROUPS", "PUSH_NOTIFICATIONS"],
	},
	{
		target: "CapBroadcast",
		bundleId: `${BUNDLE_ID}.broadcast`,
		capabilities: ["APP_GROUPS"],
	},
	{ target: "CapWidgets", bundleId: `${BUNDLE_ID}.widgets`, capabilities: [] },
];

async function createCertificate(directory) {
	if (!directory) die("Usage: certificate <output directory>");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const keyFile = path.join(directory, "distribution.key");
	const csrFile = path.join(directory, "distribution.csr");
	const certFile = path.join(directory, "distribution.pem");
	const p12File = path.join(directory, "distribution.p12");
	if (fs.existsSync(p12File)) die(`${p12File} already exists`);
	execFileSync("openssl", ["genrsa", "-out", keyFile, "2048"], {
		stdio: "ignore",
	});
	fs.chmodSync(keyFile, 0o600);
	execFileSync("openssl", [
		"req",
		"-new",
		"-key",
		keyFile,
		"-out",
		csrFile,
		"-subj",
		"/CN=CapSelf CI/C=US",
	]);
	const created = await api("POST", "/v1/certificates", {
		data: {
			type: "certificates",
			attributes: {
				certificateType: "DISTRIBUTION",
				csrContent: fs.readFileSync(csrFile, "utf8"),
			},
		},
	});
	const der = Buffer.from(created.data.attributes.certificateContent, "base64");
	const pem = `-----BEGIN CERTIFICATE-----\n${der
		.toString("base64")
		.match(/.{1,64}/g)
		.join("\n")}\n-----END CERTIFICATE-----\n`;
	fs.writeFileSync(certFile, pem);
	const password = crypto.randomBytes(18).toString("base64url");
	execFileSync("openssl", [
		"pkcs12",
		"-export",
		"-legacy",
		"-inkey",
		keyFile,
		"-in",
		certFile,
		"-out",
		p12File,
		"-name",
		created.data.attributes.name ?? "Apple Distribution",
		"-passout",
		`pass:${password}`,
	]);
	fs.chmodSync(p12File, 0o600);
	fs.writeFileSync(path.join(directory, "password.txt"), password, {
		mode: 0o600,
	});
	console.log(
		`==> Certificate ${created.data.id} (${created.data.attributes.name}), expires ${created.data.attributes.expirationDate}`,
	);
	console.log(`    ${p12File}`);
}

async function createProfiles(directory) {
	const certificateId = process.env.CAP_DIST_CERT_ID;
	if (!certificateId || !directory)
		die("Usage: CAP_DIST_CERT_ID=<id> profiles <output directory>");
	fs.mkdirSync(directory, { recursive: true });
	const settings = [];
	for (const { target, bundleId, capabilities } of SIGNED_TARGETS) {
		const ids = await api(
			"GET",
			`/v1/bundleIds?filter[identifier]=${bundleId}&filter[platform]=IOS&fields[bundleIds]=identifier`,
		);
		const record = ids.data.find((b) => b.attributes.identifier === bundleId);
		if (!record) die(`Bundle ID ${bundleId} is not registered`);
		const enabled = await api(
			"GET",
			`/v1/bundleIds/${record.id}/bundleIdCapabilities`,
		);
		const types = new Set(enabled.data.map((c) => c.attributes.capabilityType));
		const missing = capabilities.filter((c) => !types.has(c));
		if (missing.length)
			die(
				`${bundleId} is missing ${missing.join(", ")}. Enable it at https://developer.apple.com/account/resources/identifiers/list (App Groups must include group.${BUNDLE_ID}).`,
			);

		const name = `CapSelf AppStore ${target}`;
		const existing = await api(
			"GET",
			`/v1/profiles?filter[name]=${encodeURIComponent(name)}&fields[profiles]=name`,
		);
		for (const profile of existing.data)
			await api("DELETE", `/v1/profiles/${profile.id}`);
		const created = await api("POST", "/v1/profiles", {
			data: {
				type: "profiles",
				attributes: { name, profileType: "IOS_APP_STORE" },
				relationships: {
					bundleId: { data: { type: "bundleIds", id: record.id } },
					certificates: { data: [{ type: "certificates", id: certificateId }] },
				},
			},
		});
		const file = path.join(
			directory,
			`${created.data.attributes.uuid}.mobileprovision`,
		);
		fs.writeFileSync(
			file,
			Buffer.from(created.data.attributes.profileContent, "base64"),
		);
		console.error(`==> ${name}: ${created.data.attributes.uuid}`);
		settings.push({ target, bundleId, uuid: created.data.attributes.uuid });
	}
	fs.writeFileSync(
		path.join(directory, "profiles.json"),
		JSON.stringify(settings, null, "\t"),
	);
}

if (command === "next-build") await nextBuild();
else if (command === "distribute") await distribute(args[0], args[1]);
else if (command === "certificate") await createCertificate(args[0]);
else if (command === "profiles") await createProfiles(args[0]);
else
	die(
		"Usage: testflight.mjs next-build | distribute <build> [version] | certificate <dir> | profiles <dir>",
	);
