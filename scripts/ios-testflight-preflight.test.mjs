import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";
import { APP_GROUP, PAIR_LINK_PATHS, runPreflight } from "./ios-testflight-preflight.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEAM_ID = "ABCDE12345";

function makeFixture(t) {
  const root = tempDir("pipi-ios-preflight-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["nsh.json", "package.json"]) fs.copyFileSync(path.join(REPO, name), path.join(root, name));
  fs.cpSync(path.join(REPO, "ios"), path.join(root, "ios"), {
    recursive: true,
    filter: (source) => path.basename(source) !== "build",
  });
  for (const dir of ["scripts", "remote", "mobile", "sidecar", "cloud"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const file of [
    "scripts/build-ios-nse.sh",
    "scripts/package-mac.sh",
    "remote/keychain.ts",
    "sidecar/mobile-beta.mjs",
    "sidecar/pipi-daemon.mjs",
    "cloud/shared.mjs",
  ]) fs.copyFileSync(path.join(REPO, file), path.join(root, file));
  return root;
}

function readNsh(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "nsh.json"), "utf8"));
}

function writeNsh(root, manifest) {
  fs.writeFileSync(path.join(root, "nsh.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function writeProfile(root, name, { appId, group = APP_GROUP, aps = true, devices = false } = {}) {
  const entitlements = `<dict>
    <key>application-identifier</key><string>${TEAM_ID}.${appId}</string>
    <key>keychain-access-groups</key><array><string>${TEAM_ID}.${appId}</string></array>
    <key>get-task-allow</key><false/>
    <key>com.apple.developer.team-identifier</key><string>${TEAM_ID}</string>
    ${aps ? "<key>aps-environment</key><string>production</string>" : ""}
    <key>com.apple.security.application-groups</key><array><string>${group}</string></array>
  </dict>`;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>AppIDName</key><string>${appId}</string>
  <key>Name</key><string>${name}</string>
  <key>UUID</key><string>11111111-2222-3333-4444-555555555555</string>
  <key>TeamIdentifier</key><array><string>${TEAM_ID}</string></array>
  <key>Platform</key><array><string>iOS</string></array>
  <key>CreationDate</key><date>2026-01-01T00:00:00Z</date>
  <key>ExpirationDate</key><date>2030-01-01T00:00:00Z</date>
  ${devices ? "<key>ProvisionedDevices</key><array><string>00008030-001234567890002E</string></array>" : ""}
  <key>Entitlements</key>${entitlements}
</dict></plist>`;
  const file = path.join(root, `${name}.plist`);
  fs.writeFileSync(file, plist);
  return file;
}

function errors(result, code) {
  return result.errors.filter((error) => error.code === code).map((error) => error.message).join("\n");
}

test("unsigned fixture passes the iOS TestFlight preflight", (t) => {
  const root = makeFixture(t);
  const manifest = readNsh(root);
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, true, errors(result, "links"));
  assert.deepEqual(result.manifest, { id: manifest.id, version: manifest.version, build: manifest.build });
});

test("missing PrivacyInfo.xcprivacy fails", (t) => {
  const root = makeFixture(t);
  fs.rmSync(path.join(root, "ios/PrivacyInfo.xcprivacy"));
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "privacy"), /PrivacyInfo\.xcprivacy is missing/);
});

test("missing microphone usage description fails", (t) => {
  const root = makeFixture(t);
  const manifest = readNsh(root);
  delete manifest.ios.infoPlist.NSMicrophoneUsageDescription;
  writeNsh(root, manifest);
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "usage"), /NSMicrophoneUsageDescription/);
});

test("wrong app-group entitlement fails", (t) => {
  const root = makeFixture(t);
  const manifest = readNsh(root);
  manifest.ios.entitlements["com.apple.security.application-groups"] = ["group.dev.pipi.other"];
  writeNsh(root, manifest);
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "entitlements"), /group\.dev\.pipi\.app/);
});

test("package.json and nsh.json version mismatch fails", (t) => {
  const root = makeFixture(t);
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  packageJson.version = "0.0.0";
  fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "manifest"), /does not match nsh\.json/);
});

test("an unexpected required-reason API category fails", (t) => {
  const root = makeFixture(t);
  const file = path.join(root, "ios/PrivacyInfo.xcprivacy");
  const source = fs.readFileSync(file, "utf8").replace("</array>\n</dict>", `    <dict>
      <key>NSPrivacyAccessedAPIType</key>
      <string>NSPrivacyAccessedAPICategoryDiskSpace</string>
      <key>NSPrivacyAccessedAPITypeReasons</key>
      <array><string>E174.1</string></array>
    </dict>
  </array>
</dict>`);
  fs.writeFileSync(file, source);
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "privacy"), /unused required-reason category NSPrivacyAccessedAPICategoryDiskSpace/);
});

test("Universal Links are fail-closed unless explicitly disabled or configured", (t) => {
  const root = makeFixture(t);
  const missing = runPreflight({ root, unsigned: true });
  assert.equal(missing.ok, false);
  assert.match(errors(missing, "links"), /--link-host/);
  const configured = runPreflight({ root, unsigned: true, linkHosts: ["pair.pipi.dev"] });
  assert.equal(configured.ok, true, errors(configured, "links"));
  assert.deepEqual(configured.links, [{ host: "pair.pipi.dev", paths: PAIR_LINK_PATHS }]);
});

test("a placeholder Universal Links domain fails", (t) => {
  const root = makeFixture(t);
  const result = runPreflight({ root, unsigned: true, linkHosts: ["<YOUR_RELAY_DOMAIN>"] });
  assert.equal(result.ok, false);
  assert.match(errors(result, "links"), /deployable domain-only/);
});

test("a static optional nsh-extra import fails", (t) => {
  const root = makeFixture(t);
  fs.writeFileSync(path.join(root, "remote/push.ts"), 'import { Push } from "nsh-extra";\nexport { Push };\n');
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "nsh-extra"), /statically imports optional nsh-extra/);
});

test("a placeholder associated-domain template fails", (t) => {
  const root = makeFixture(t);
  fs.writeFileSync(path.join(root, "ios/InfoPlist.mobile.template.plist"), '<string>applinks:&lt;YOUR_RELAY_DOMAIN&gt;</string>\n');
  const result = runPreflight({ root, unsigned: true, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "links"), /must not carry placeholder associated domains/);
});

test("fixture App Store provisioning profiles cover app and notification extension", (t) => {
  const root = makeFixture(t);
  const profiles = [
    writeProfile(root, "pipi-appstore", { appId: "dev.pipi.app" }),
    writeProfile(root, "pipi-nse-appstore", { appId: "dev.pipi.app.notifications", aps: false }),
  ];
  const result = runPreflight({ root, profiles, allowNoLinks: true });
  assert.equal(result.ok, true, errors(result, "profiles"));
});

test("a provisioning profile with the wrong app group fails", (t) => {
  const root = makeFixture(t);
  const profiles = [
    writeProfile(root, "pipi-appstore", { appId: "dev.pipi.app", group: "group.dev.pipi.other" }),
    writeProfile(root, "pipi-nse-appstore", { appId: "dev.pipi.app.notifications", aps: false }),
  ];
  const result = runPreflight({ root, profiles, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "profiles"), /does not grant App Group group\.dev\.pipi\.app/);
});

test("a device-provisioned development profile fails TestFlight checks", (t) => {
  const root = makeFixture(t);
  const profiles = [
    writeProfile(root, "pipi-development", { appId: "dev.pipi.app", devices: true }),
    writeProfile(root, "pipi-nse-appstore", { appId: "dev.pipi.app.notifications", aps: false }),
  ];
  const result = runPreflight({ root, profiles, allowNoLinks: true });
  assert.equal(result.ok, false);
  assert.match(errors(result, "profiles"), /provisions devices; TestFlight needs an App Store/);
});

test("staging injects Universal Links and keeps ios/build derived", (t) => {
  const root = makeFixture(t);
  const stage = path.join(root, "stage", "app");
  const nseBuild = path.join(root, "stage", "nse-build");
  const result = runPreflight({ root, stage, nseBuild, unsigned: true, linkHosts: ["pair.pipi.dev"] });
  assert.equal(result.ok, true, result.errors.map((error) => error.message).join("\n"));
  const staged = JSON.parse(fs.readFileSync(path.join(stage, "nsh.json"), "utf8"));
  assert.deepEqual(staged.links, [{ host: "pair.pipi.dev", paths: PAIR_LINK_PATHS }]);
  assert.equal(fs.lstatSync(path.join(stage, "ios", "build")).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(stage, "ios", "NotificationServiceExtension")), true);
});
