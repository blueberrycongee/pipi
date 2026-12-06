#!/usr/bin/env node
// Local iOS TestFlight preflight. It checks the exact metadata nsh packages,
// optional provisioning profiles, and an already-built .app without reading or
// printing any private signing material.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_USAGE_KEYS = [
  "NSLocalNetworkUsageDescription",
  "NSPhotoLibraryUsageDescription",
  "NSCameraUsageDescription",
  "NSMicrophoneUsageDescription",
  "NSSpeechRecognitionUsageDescription",
];
export const PAIR_LINK_PATHS = ["/pair", "/pair/*", "/join", "/join/*"];
export const APP_GROUP = "group.dev.pipi.app";
export const PUSH_SERVICE = "app.pipi.push";
export const NSE_BUNDLE_SUFFIX = ".notifications";
const NSH_REQUIRED_APIS = {
  NSPrivacyAccessedAPICategoryFileTimestamp: ["C617.1"],
  NSPrivacyAccessedAPICategorySystemBootTime: ["35F9.1"],
};
const APP_REQUIRED_APIS = {
  NSPrivacyAccessedAPICategoryUserDefaults: ["CA92.1"],
};
const STANDARD_ENTITLEMENT_KEYS = new Set([
  "application-identifier",
  "com.apple.application-identifier",
  "com.apple.developer.team-identifier",
  "keychain-access-groups",
  "get-task-allow",
  "beta-reports-active",
  "aps-environment",
  "com.apple.security.application-groups",
  "com.apple.developer.associated-domains",
  "com.apple.developer.default-data-protection",
]);
const PRIVATE_KEY = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[A-Za-z0-9+/=\r\n]{80,}-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const STATIC_NSH_EXTRA_IMPORT = /^\s*import(?:\s+[^'"]+?\s+from)?\s+["']nsh-extra["']/m;

const usage = () => `Usage: node scripts/ios-testflight-preflight.mjs [options]

  --root DIR                  project root (default: current directory)
  --stage DIR                 materialize a packaging staging tree there
  --nse-build DIR             built .appex directory linked as ios/build in --stage
  --link-host HOST            Universal Links host to add for /pair and /join
  --allow-custom-scheme-only  explicitly allow no Universal Links host
  --profile FILE              provisioning profile; repeat for app + extension
  --unsigned                  validate/package without signing requirements
  --app PATH                  additionally inspect a built .app bundle
  --sign IDENTITY             optional identity to look up in the keychain
  --skip-identity-check       validate arguments but do not query keychain
  --allow-development-profiles
                              allow device-listed profiles (not TestFlight)
  --no-signature-check        with --app, skip codesign verification
  --json                      print machine-readable findings
`;

function fail(ctx, code, message) {
  ctx.errors.push({ code, message });
}

function warn(ctx, code, message) {
  ctx.warnings.push({ code, message });
}

function pass(ctx, code, message) {
  ctx.checks.push({ code, message });
}

function readJson(file, ctx, code = "json") {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    fail(ctx, code, `${path.basename(file)} is not readable JSON: ${error.message}`);
    return undefined;
  }
}

function decodeXml(value) {
  return value.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (entity, name) => {
    const lower = name.toLowerCase();
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "amp") return "&";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    return String.fromCodePoint(lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10));
  });
}

// provisioning profiles contain dates/data that plutil's JSON conversion cannot
// represent, so keep a small parser for Apple's XML plist subset.
function parsePlistXml(input, label) {
  const xml = String(input);
  const tokens = /<plist[^>]*>|<\/plist>|<(key|string|integer|real|date|data)>([\s\S]*?)<\/\1>|<(dict|array)\s*>|<\/(dict|array)\s*>|<(true|false)\s*\/>/g;
  const stack = [{ type: "root", value: undefined, pendingKey: undefined }];
  const add = (value) => {
    const top = stack.at(-1);
    if (top.type === "array") top.value.push(value);
    else if (top.type === "dict") {
      if (top.pendingKey === undefined) throw new Error(`${label}: plist dictionary value without a key`);
      top.value[top.pendingKey] = value;
      top.pendingKey = undefined;
    } else top.value = value;
  };
  for (const match of xml.matchAll(tokens)) {
    const [token, scalar, scalarValue, open, close, bool] = match;
    if (token.startsWith("<plist")) {
      if (stack.length !== 1) throw new Error(`${label}: nested plist document`);
      continue;
    }
    if (open) {
      stack.push({ type: open, value: open === "dict" ? {} : [], pendingKey: undefined });
      continue;
    }
    if (close) {
      const top = stack.pop();
      if (!top || top.type !== close) throw new Error(`${label}: malformed plist XML`);
      add(top.value);
      continue;
    }
    if (bool !== undefined) {
      add(bool === "true");
      continue;
    }
    if (!scalar) continue;
    const text = decodeXml(scalarValue ?? "");
    if (scalar === "key") {
      const top = stack.at(-1);
      if (top.type !== "dict") throw new Error(`${label}: plist key outside a dictionary`);
      top.pendingKey = text;
    }
    else if (scalar === "integer") add(Number.parseInt(text, 10));
    else if (scalar === "real") add(Number.parseFloat(text));
    else add(text);
  }
  if (stack.length !== 1 || stack[0].value === undefined) throw new Error(`${label}: malformed plist XML`);
  return stack[0].value;
}

function plutilJson(input, label) {
  const result = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    input,
    encoding: "utf8",
  });
  if (result.status === 0) return JSON.parse(result.stdout || "{}");
  try {
    return parsePlistXml(input, label);
  } catch (error) {
    throw new Error(`${label}: ${result.stderr.trim() || "plutil could not parse it"}; ${error.message}`);
  }
}

function readPlist(file, ctx, code) {
  try {
    return plutilJson(fs.readFileSync(file), path.basename(file));
  } catch (error) {
    fail(ctx, code, error.message);
    return undefined;
  }
}

function commandText(command, args, { input } = {}) {
  const result = spawnSync(command, args, { input, encoding: "utf8" });
  return { ...result, text: `${result.stdout || ""}\n${result.stderr || ""}` };
}

function executableArm64(file) {
  const result = commandText("file", ["-b", file]);
  return result.status === 0 && /Mach-O 64-bit .*arm64/.test(result.text);
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else if (entry.isFile()) out.push(file);
  }
  return out;
}

function isDomain(host) {
  if (!host || host.length > 253 || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const raw = host.startsWith("*.") ? host.slice(2) : host;
  return raw.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) && raw.includes(".");
}

function validUsageText(value) {
  return typeof value === "string" && value.trim().length >= 20 && !/your_|todo|tbd|placeholder|<[^>]+>/i.test(value);
}

function pathsCover(patterns, wanted) {
  if (!patterns) return true;
  return wanted.every((wantedPath) => patterns.some((pattern) => {
    if (pattern === wantedPath) return true;
    if (pattern === "*") return true;
    return pattern.endsWith("*") && wantedPath.startsWith(pattern.slice(0, -1));
  }));
}

function normalizeLinks(manifest, ctx) {
  const value = manifest.links;
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    fail(ctx, "links", "nsh.json links must be an array of { host, paths } entries");
    return [];
  }
  const links = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail(ctx, "links", `nsh.json link ${JSON.stringify(entry)} is not an object`);
      continue;
    }
    const extra = Object.keys(entry).filter((key) => !["host", "paths"].includes(key));
    const host = typeof entry.host === "string" ? entry.host.trim().toLowerCase() : "";
    if (extra.length || !isDomain(host) || /<|your_|example\.com$/.test(host)) {
      fail(ctx, "links", `nsh.json link ${JSON.stringify(entry)} is not a deployable domain-only Universal Links entry`);
      continue;
    }
    let paths;
    if (entry.paths !== undefined) {
      if (!Array.isArray(entry.paths) || !entry.paths.every((item) => typeof item === "string" && /^\/[^?#]*$/.test(item))) {
        fail(ctx, "links", `nsh.json link ${host} has invalid paths; use absolute paths with optional trailing *`);
        continue;
      }
      paths = entry.paths;
    }
    if (!pathsCover(paths, PAIR_LINK_PATHS)) {
      fail(ctx, "links", `nsh.json link ${host} must claim ${PAIR_LINK_PATHS.join(", ")} for pairing links`);
      continue;
    }
    if (!links.some((link) => link.host === host)) links.push(paths ? { host, paths } : { host });
  }
  return links;
}

function mergeLinkHosts(manifest, hosts) {
  if (!hosts.length) return manifest;
  const next = structuredClone(manifest);
  const links = Array.isArray(next.links) ? next.links : [];
  for (const host of hosts) {
    const normalized = host.trim().toLowerCase();
    const existing = links.find((entry) => entry && typeof entry === "object" && String(entry.host).trim().toLowerCase() === normalized);
    if (existing) {
      if (Array.isArray(existing.paths)) existing.paths = [...new Set([...existing.paths, ...PAIR_LINK_PATHS])];
    } else {
      links.push({ host: normalized, paths: [...PAIR_LINK_PATHS] });
    }
  }
  next.links = links;
  return next;
}

function linkHostsFromArgs(values) {
  return values.flatMap((value) => String(value).split(",")).map((value) => value.trim()).filter(Boolean);
}

export function materializeStage(root, stage, { linkHosts = [], nseBuild } = {}) {
  const source = path.resolve(root);
  const target = path.resolve(stage);
  const nse = path.resolve(nseBuild || path.join(path.dirname(target), "nse-build"));
  const within = (outer, inner) => {
    const relative = path.relative(outer, inner);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const skip = new Set([".git", ".nsh", "nsh.json", "nsh.lock"]);
  const copyDirectory = (real, staged, exclude = () => false) => {
    if (within(real, target) && real !== target) {
      fs.mkdirSync(staged, { recursive: true });
      for (const item of fs.readdirSync(real)) {
        if (!exclude(path.join(real, item))) copyAny(path.join(real, item), path.join(staged, item));
      }
      return;
    }
    fs.cpSync(real, staged, {
      recursive: true,
      dereference: true,
      filter: (item) => !exclude(item) && path.resolve(item) !== target,
    });
  };
  const copyAny = (real, staged) => {
    if (path.resolve(real) === target) return;
    if (fs.statSync(real).isDirectory()) copyDirectory(real, staged);
    else fs.copyFileSync(real, staged);
  };
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const real = path.join(source, entry.name);
    const staged = path.join(target, entry.name);
    if (entry.name === "ios" && entry.isDirectory()) {
      copyDirectory(real, staged, (item) => path.basename(item) === "build");
      fs.mkdirSync(nse, { recursive: true });
      fs.cpSync(nse, path.join(staged, "build"), { recursive: true, dereference: true });
      continue;
    }
    copyAny(real, staged);
  }
  const manifest = mergeLinkHosts(JSON.parse(fs.readFileSync(path.join(source, "nsh.json"), "utf8")), linkHosts);
  fs.writeFileSync(path.join(target, "nsh.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const lock = path.join(source, "nsh.lock");
  if (fs.existsSync(lock)) fs.copyFileSync(lock, path.join(target, "nsh.lock"));
  return target;
}

function privacyCategories(entries) {
  const out = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== "object") continue;
    const category = entry.NSPrivacyAccessedAPIType;
    const reasons = Array.isArray(entry.NSPrivacyAccessedAPITypeReasons) ? entry.NSPrivacyAccessedAPITypeReasons.filter((item) => typeof item === "string") : [];
    if (typeof category !== "string" || !reasons.length) continue;
    out.set(category, [...new Set([...(out.get(category) || []), ...reasons])]);
  }
  return out;
}

function expectedPrivacy(manifest, ctx) {
  const ios = manifest.ios || {};
  const declared = ios.privacyManifest || {};
  for (const key of Object.keys(declared)) {
    if (!["NSPrivacyTracking", "NSPrivacyTrackingDomains", "NSPrivacyCollectedDataTypes", "NSPrivacyAccessedAPITypes"].includes(key)) {
      fail(ctx, "privacy", `ios.privacyManifest has unknown key ${key}`);
    }
  }
  const categories = privacyCategories(declared.NSPrivacyAccessedAPITypes);
  for (const [category, reasons] of Object.entries(NSH_REQUIRED_APIS)) categories.set(category, [...new Set([...(categories.get(category) || []), ...reasons])]);
  for (const [category, reasons] of Object.entries(APP_REQUIRED_APIS)) {
    if (!categories.has(category)) fail(ctx, "privacy", `ios.privacyManifest misses ${category} (${reasons.join(", ")})`);
  }
  if (declared.NSPrivacyTracking !== false) fail(ctx, "privacy", "ios.privacyManifest NSPrivacyTracking must be false for this build");
  if (JSON.stringify(declared.NSPrivacyTrackingDomains || []) !== "[]") fail(ctx, "privacy", "NSPrivacyTrackingDomains must be empty when tracking is off");
  if (!Array.isArray(declared.NSPrivacyCollectedDataTypes)) fail(ctx, "privacy", "NSPrivacyCollectedDataTypes must be an array");
  return categories;
}

function comparePrivacyFile(root, expected, ctx) {
  const file = path.join(root, "ios/PrivacyInfo.xcprivacy");
  if (!fs.existsSync(file)) {
    fail(ctx, "privacy", "ios/PrivacyInfo.xcprivacy is missing");
    return;
  }
  const actual = readPlist(file, ctx, "privacy");
  if (!actual) return;
  if (actual.NSPrivacyTracking !== false) fail(ctx, "privacy", "PrivacyInfo.xcprivacy must declare NSPrivacyTracking=false");
  if (JSON.stringify(actual.NSPrivacyTrackingDomains || []) !== "[]") fail(ctx, "privacy", "PrivacyInfo.xcprivacy must leave NSPrivacyTrackingDomains empty");
  const actualCategories = privacyCategories(actual.NSPrivacyAccessedAPITypes);
  for (const [category, reasons] of expected) {
    const actualReasons = actualCategories.get(category) || [];
    if (!reasons.every((reason) => actualReasons.includes(reason))) {
      fail(ctx, "privacy", `PrivacyInfo.xcprivacy misses ${category} reasons ${reasons.join(", ")}`);
    }
    actualCategories.delete(category);
  }
  for (const category of actualCategories.keys()) {
    fail(ctx, "privacy", `PrivacyInfo.xcprivacy declares unused required-reason category ${category}`);
  }
  pass(ctx, "privacy", "PrivacyInfo.xcprivacy matches the effective required-reason API set");
}

function profilePatternMatches(pattern, bundleId) {
  const appPattern = String(pattern || "").split(".").slice(1).join(".");
  if (!appPattern) return false;
  if (appPattern.endsWith("*")) return bundleId.startsWith(appPattern.slice(0, -1));
  return appPattern === bundleId;
}

function chooseProfile(profiles, bundleId, label, ctx) {
  const matching = profiles.filter((profile) => profilePatternMatches(profile.applicationIdentifier, bundleId));
  if (!matching.length) {
    fail(ctx, "profiles", `no provisioning profile covers ${bundleId} (${label})`);
    return undefined;
  }
  const closeness = (profile) => {
    const pattern = profile.applicationIdentifier.split(".").slice(1).join(".");
    return [pattern.endsWith("*") ? 0 : 1, pattern.length];
  };
  matching.sort((a, b) => {
    const ac = closeness(a);
    const bc = closeness(b);
    return bc[0] - ac[0] || bc[1] - ac[1];
  });
  const best = closeness(matching[0]);
  const tied = matching.filter((profile) => {
    const value = closeness(profile);
    return value[0] === best[0] && value[1] === best[1];
  });
  if (tied.length > 1) {
    fail(ctx, "profiles", `multiple provisioning profiles equally cover ${bundleId}`);
    return undefined;
  }
  return matching[0];
}

function cover(allowed, wanted) {
  if (allowed === wanted) return true;
  if (typeof allowed === "string" && typeof wanted === "string") {
    if (allowed === wanted) return true;
    if (!allowed.includes("*")) return false;
    const regex = new RegExp(`^${allowed.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return regex.test(wanted);
  }
  if (Array.isArray(allowed)) return Array.isArray(wanted) ? wanted.every((item) => allowed.some((candidate) => cover(candidate, item))) : allowed.some((candidate) => cover(candidate, wanted));
  if (allowed && wanted && typeof allowed === "object" && typeof wanted === "object") {
    return Object.entries(wanted).every(([key, value]) => cover(allowed[key], value));
  }
  return typeof allowed === "boolean" && allowed && wanted === false;
}

function decodeProfile(file, ctx) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) {
    fail(ctx, "profiles", `provisioning profile does not exist: ${file}`);
    return undefined;
  }
  try {
    const payload = resolved.endsWith(".mobileprovision")
      ? commandText("security", ["cms", "-D", "-i", resolved]).stdout
      : fs.readFileSync(resolved);
    const profile = plutilJson(payload, path.basename(resolved));
    const entitlements = profile.Entitlements && typeof profile.Entitlements === "object" ? profile.Entitlements : undefined;
    if (!entitlements) throw new Error(`${path.basename(resolved)} has no Entitlements dictionary`);
    const appId = entitlements["application-identifier"] || entitlements["com.apple.application-identifier"] || "";
    return {
      path: resolved,
      plist: profile,
      entitlements,
      applicationIdentifier: String(appId),
      teamId: String(appId).split(".")[0],
      platforms: Array.isArray(profile.Platform) ? profile.Platform : [],
      store: !profile.ProvisionedDevices && profile.ProvisionsAllDevices !== true,
      expiresAt: profile.ExpirationDate ? Date.parse(profile.ExpirationDate) : undefined,
      name: profile.Name || path.basename(resolved),
    };
  } catch (error) {
    fail(ctx, "profiles", `${path.basename(resolved)} is not a readable provisioning profile: ${error.message}`);
    return undefined;
  }
}

function validateProfileEntitlements(profile, bundleId, role, requirements, ctx) {
  const entitlements = profile.entitlements;
  for (const key of Object.keys(entitlements)) {
    if (!STANDARD_ENTITLEMENT_KEYS.has(key)) {
      fail(ctx, "profiles", `${profile.name} grants unexpected ${key}; the iOS package would inherit it`);
    }
  }
  if (entitlements["get-task-allow"] === true) fail(ctx, "profiles", `${profile.name} is a development profile (get-task-allow)`);
  if (!profile.platforms.includes("iOS")) fail(ctx, "profiles", `${profile.name} is not an iOS provisioning profile`);
  if (!profile.store && !requirements.allowDevelopmentProfiles) fail(ctx, "profiles", `${profile.name} provisions devices; TestFlight needs an App Store distribution profile`);
  if (profile.expiresAt !== undefined && profile.expiresAt <= requirements.now) fail(ctx, "profiles", `${profile.name} is expired`);
  const appGroup = entitlements["com.apple.security.application-groups"];
  if (!cover(appGroup, requirements.appGroup)) fail(ctx, "profiles", `${profile.name} does not grant App Group ${requirements.appGroup}`);
  if (role === "app") {
    if (entitlements["aps-environment"] !== "production") fail(ctx, "profiles", `${profile.name} must grant aps-environment=production for TestFlight push`);
    for (const domain of requirements.associatedDomains) {
      if (!cover(entitlements["com.apple.developer.associated-domains"], domain)) fail(ctx, "profiles", `${profile.name} does not grant associated domain ${domain}`);
    }
  } else if (entitlements["aps-environment"] || entitlements["com.apple.developer.associated-domains"]) {
    fail(ctx, "profiles", `${profile.name} grants app-only capabilities to the notification extension`);
  }
  if (!profilePatternMatches(profile.applicationIdentifier, bundleId)) fail(ctx, "profiles", `${profile.name} is for ${profile.applicationIdentifier}, not ${bundleId}`);
}

function validateProfiles(profileFiles, manifest, links, ctx, options) {
  if (options.unsigned) return;
  if (!profileFiles.length) {
    fail(ctx, "profiles", "TestFlight packaging needs provisioning profiles; pass --profile or PIPI_IOS_APP_PROFILE/PIPI_IOS_NSE_PROFILE");
    return;
  }
  const profiles = profileFiles.map((file) => decodeProfile(file, ctx)).filter(Boolean);
  if (!profiles.length) return;
  const appId = manifest.id;
  const extensionId = `${appId}${NSE_BUNDLE_SUFFIX}`;
  const appProfile = chooseProfile(profiles, appId, "app", ctx);
  const extensionProfile = chooseProfile(profiles, extensionId, "NotificationServiceExtension", ctx);
  if (appProfile && extensionProfile && appProfile.teamId !== extensionProfile.teamId) {
    fail(ctx, "profiles", "app and notification extension profiles belong to different Apple teams");
  }
  const associatedDomains = associatedDomainRequirements(manifest, links);
  const requirements = { appGroup: appGroup(manifest), associatedDomains, allowDevelopmentProfiles: options.allowDevelopmentProfiles, now: options.now || Date.now() };
  if (appProfile) validateProfileEntitlements(appProfile, appId, "app", requirements, ctx);
  if (extensionProfile) validateProfileEntitlements(extensionProfile, extensionId, "extension", requirements, ctx);
  if (appProfile && extensionProfile) pass(ctx, "profiles", "App Store provisioning profiles cover app + notification extension");
}

function appGroup(manifest) {
  const groups = manifest.ios?.entitlements?.["com.apple.security.application-groups"];
  return Array.isArray(groups) && groups[0] || APP_GROUP;
}

function associatedDomainRequirements(manifest, links) {
  const configured = manifest.ios?.entitlements?.["com.apple.developer.associated-domains"];
  const domains = new Set(Array.isArray(configured) ? configured.filter((item) => typeof item === "string") : []);
  for (const link of links) domains.add(`applinks:${link.host}`);
  return [...domains];
}

function checkUsageDescriptions(manifest, ctx) {
  const info = manifest.ios?.infoPlist || {};
  for (const key of REQUIRED_USAGE_KEYS) {
    if (!validUsageText(info[key])) fail(ctx, "usage", `ios.infoPlist.${key} is missing or not user-readable`);
  }
  const bonjour = info.NSBonjourServices;
  if (!Array.isArray(bonjour) || !bonjour.length || !bonjour.every((item) => typeof item === "string" && /^_[a-z0-9-]+\._(?:tcp|udp)$/i.test(item))) {
    fail(ctx, "usage", "ios.infoPlist.NSBonjourServices must name the Bonjour service types");
  }
  const ats = info.NSAppTransportSecurity || {};
  if (ats.NSAllowsArbitraryLoads === true || ats.NSAllowsArbitraryLoadsInWebContent === true) fail(ctx, "usage", "NSAppTransportSecurity must not allow arbitrary loads");
  const strings = manifest.ios?.infoPlistStrings || {};
  for (const [locale, values] of Object.entries(strings)) {
    if (!values || typeof values !== "object") {
      fail(ctx, "usage", `ios.infoPlistStrings.${locale} is not an object`);
      continue;
    }
    for (const key of REQUIRED_USAGE_KEYS) {
      if (!validUsageText(values[key])) fail(ctx, "usage", `ios.infoPlistStrings.${locale}.${key} is missing or not user-readable`);
    }
  }
  pass(ctx, "usage", "usage descriptions and ATS are present and user-readable");
}

function checkSourceHygiene(root, ctx) {
  const scanRoots = ["remote", "mobile", "ios", "scripts"].map((name) => path.join(root, name));
  for (const dir of scanRoots) {
    for (const file of walk(dir).filter((name) => /\.(?:ts|tsx|mjs|swift|plist|xcprivacy|sh)$/.test(name))) {
      const source = fs.readFileSync(file, "utf8");
      const relative = path.relative(root, file);
      if (PRIVATE_KEY.test(source)) fail(ctx, "secrets", `${relative} contains private key material`);
      if (["remote", "mobile"].includes(relative.split(path.sep)[0]) && STATIC_NSH_EXTRA_IMPORT.test(source)) {
        fail(ctx, "nsh-extra", `${relative} statically imports optional nsh-extra`);
      }
    }
  }
  for (const file of ["scripts/build-ios-nse.sh", "ios/NotificationServiceExtension/NotificationService.swift", "ios/KeychainBridge.swift", "remote/keychain.ts", "sidecar/mobile-beta.mjs", "sidecar/pipi-daemon.mjs", "cloud/shared.mjs", "scripts/package-mac.sh"]) {
    if (!fs.existsSync(path.join(root, file))) fail(ctx, "sources", `${file} is missing`);
  }
  const nseScript = fs.existsSync(path.join(root, "scripts/build-ios-nse.sh")) ? fs.readFileSync(path.join(root, "scripts/build-ios-nse.sh"), "utf8") : "";
  if (!nseScript.includes("CFBundleIdentifier</key><string>dev.pipi.app.notifications</string>")) fail(ctx, "nse", "build-ios-nse.sh does not preserve dev.pipi.app.notifications");
  if (!nseScript.includes(APP_GROUP) || !nseScript.includes("arm64-apple-ios15.0")) fail(ctx, "nse", "build-ios-nse.sh lost the shared group or arm64 iPhone target");
  for (const file of ["ios/NotificationServiceExtension/NotificationService.swift", "ios/KeychainBridge.swift", "remote/keychain.ts"]) {
    const target = path.join(root, file);
    if (!fs.existsSync(target)) continue;
    const source = fs.readFileSync(target, "utf8");
    if (!source.includes(APP_GROUP) || !source.includes(PUSH_SERVICE)) fail(ctx, "keychain", `${file} no longer shares ${APP_GROUP} / ${PUSH_SERVICE}`);
  }
  const beta = fs.existsSync(path.join(root, "sidecar/mobile-beta.mjs")) ? fs.readFileSync(path.join(root, "sidecar/mobile-beta.mjs"), "utf8") : "";
  if (!beta.includes("PIPI_MOBILE_BETA") || !beta.includes("enabled: false")) fail(ctx, "mobile-beta", "Mobile Beta flag must remain fail-closed by default");
  const daemon = fs.existsSync(path.join(root, "sidecar/pipi-daemon.mjs")) ? fs.readFileSync(path.join(root, "sidecar/pipi-daemon.mjs"), "utf8") : "";
  if (!daemon.includes("Mobile Beta is disabled") || !daemon.includes("devices_list")) fail(ctx, "mobile-beta", "daemon Mobile Beta gate evidence is missing");
  const packageMac = fs.existsSync(path.join(root, "scripts/package-mac.sh")) ? fs.readFileSync(path.join(root, "scripts/package-mac.sh"), "utf8") : "";
  if (/\bios\/|\.appex\b/.test(packageMac)) fail(ctx, "desktop", "desktop macOS packaging carries iOS extension artifacts");
  const shared = fs.existsSync(path.join(root, "cloud/shared.mjs")) ? fs.readFileSync(path.join(root, "cloud/shared.mjs"), "utf8") : "";
  if (!shared.includes("appleAppSiteAssociation") || !shared.includes('"/pair/*"') || !shared.includes('"/join/*"')) fail(ctx, "links", "cloud AASA document no longer serves /pair and /join");
  const mobileTemplate = fs.existsSync(path.join(root, "ios/InfoPlist.mobile.template.plist")) ? fs.readFileSync(path.join(root, "ios/InfoPlist.mobile.template.plist"), "utf8") : "";
  if (/YOUR_RELAY_DOMAIN|com\.apple\.developer\.associated-domains/.test(mobileTemplate)) fail(ctx, "links", "mobile Info.plist template must not carry placeholder associated domains");
  pass(ctx, "sources", "NSE, shared keychain, fail-closed Mobile Beta, and optional nsh-extra boundaries are intact");
}

function verifyIdentity(identity, ctx) {
  const result = commandText("security", ["find-identity", "-v", "-p", "codesigning"]);
  if (result.status !== 0 || !result.text.toLowerCase().includes(String(identity).toLowerCase())) {
    fail(ctx, "signing", `codesigning identity not found in the login keychain: ${identity}`);
  }
}

function bundlePlist(app, name, ctx, code) {
  const file = path.join(app, name);
  if (!fs.existsSync(file)) {
    fail(ctx, code, `${name} is missing from ${path.basename(app)}`);
    return undefined;
  }
  return readPlist(file, ctx, code);
}

function signedEntitlements(bundle, ctx, code) {
  const result = commandText("codesign", ["-d", "--entitlements", "-", bundle]);
  if (result.status !== 0) {
    fail(ctx, code, `cannot read entitlements for ${bundle}: ${result.text.trim()}`);
    return undefined;
  }
  const xml = result.text.slice(result.text.indexOf("<plist"));
  try {
    return plutilJson(xml, `${path.basename(bundle)} entitlements`);
  } catch (error) {
    fail(ctx, code, error.message);
    return undefined;
  }
}

function checkBundleEntitlements(entitlements, bundleId, role, requirements, ctx) {
  if (!entitlements) return;
  for (const key of Object.keys(entitlements)) {
    if (!STANDARD_ENTITLEMENT_KEYS.has(key)) fail(ctx, "bundle", `${bundleId} carries unexpected entitlement ${key}`);
  }
  if (entitlements["get-task-allow"] === true) fail(ctx, "bundle", `${bundleId} is development-signed`);
  if (!cover(entitlements["com.apple.security.application-groups"], requirements.appGroup)) fail(ctx, "bundle", `${bundleId} lacks App Group ${requirements.appGroup}`);
  if (role === "app") {
    if (entitlements["aps-environment"] !== "production") fail(ctx, "bundle", "app is not signed with aps-environment=production");
    const granted = entitlements["com.apple.developer.associated-domains"];
    for (const domain of requirements.associatedDomains) if (!cover(granted, domain)) fail(ctx, "bundle", `app lacks associated domain ${domain}`);
    for (const domain of Array.isArray(granted) ? granted : []) {
      if (typeof domain === "string" && domain.startsWith("applinks:") && !requirements.associatedDomains.includes(domain)) fail(ctx, "bundle", `app claims unconfigured domain ${domain}`);
    }
  } else if (entitlements["aps-environment"] || entitlements["com.apple.developer.associated-domains"]) {
    fail(ctx, "bundle", "notification extension carries app-only entitlements");
  }
  const appIdentifier = entitlements["application-identifier"] || entitlements["com.apple.application-identifier"];
  if (typeof appIdentifier !== "string" || !appIdentifier.endsWith(`.${bundleId}`)) fail(ctx, "bundle", `${bundleId} has application-identifier ${appIdentifier}`);
}

function inspectAppBundle(app, manifest, links, expectedPrivacyCategories, ctx, options) {
  if (!fs.existsSync(app) || !fs.statSync(app).isDirectory()) {
    fail(ctx, "bundle", `built app bundle does not exist: ${app}`);
    return;
  }
  const info = bundlePlist(app, "Info.plist", ctx, "bundle");
  if (!info) return;
  if (info.CFBundleIdentifier !== manifest.id) fail(ctx, "bundle", `bundle id is ${info.CFBundleIdentifier}, expected ${manifest.id}`);
  if (info.CFBundleShortVersionString !== manifest.version) fail(ctx, "bundle", `bundle version is ${info.CFBundleShortVersionString}, expected ${manifest.version}`);
  if (String(info.CFBundleVersion) !== String(manifest.build)) fail(ctx, "bundle", `bundle build is ${info.CFBundleVersion}, expected ${manifest.build}`);
  for (const key of REQUIRED_USAGE_KEYS) if (!validUsageText(info[key])) fail(ctx, "bundle", `packaged Info.plist ${key} is missing or unreadable`);
  if (!Array.isArray(info.UIBackgroundModes) || !info.UIBackgroundModes.includes("remote-notification")) fail(ctx, "bundle", "packaged app lacks remote-notification background mode");
  for (const locale of Object.keys(manifest.ios?.infoPlistStrings || {})) {
    const strings = readPlist(path.join(app, `${locale}.lproj`, "InfoPlist.strings"), ctx, "bundle");
    if (!strings) continue;
    for (const key of REQUIRED_USAGE_KEYS) if (!validUsageText(strings[key])) fail(ctx, "bundle", `packaged ${locale}.lproj/InfoPlist.strings misses ${key}`);
  }
  const privacy = bundlePlist(app, "PrivacyInfo.xcprivacy", ctx, "bundle");
  if (privacy) {
    const categories = privacyCategories(privacy.NSPrivacyAccessedAPITypes);
    for (const [category, reasons] of expectedPrivacyCategories) {
      const actual = categories.get(category) || [];
      if (!reasons.every((reason) => actual.includes(reason))) fail(ctx, "bundle", `packaged PrivacyInfo misses ${category}`);
      categories.delete(category);
    }
    for (const category of categories.keys()) fail(ctx, "bundle", `packaged PrivacyInfo declares unused category ${category}`);
  }
  const extensionId = `${manifest.id}${NSE_BUNDLE_SUFFIX}`;
  const appex = path.join(app, "PlugIns", "NotificationServiceExtension.appex");
  const appexInfo = bundlePlist(appex, "Info.plist", ctx, "bundle");
  if (appexInfo && appexInfo.CFBundleIdentifier !== extensionId) fail(ctx, "bundle", `notification extension id is ${appexInfo.CFBundleIdentifier}, expected ${extensionId}`);
  const executable = path.join(app, path.basename(app, ".app"));
  if (!executableArm64(executable)) fail(ctx, "bundle", "app executable is not a device arm64 Mach-O");
  if (!executableArm64(path.join(appex, "NotificationService"))) fail(ctx, "bundle", "notification extension is not a device arm64 Mach-O");
  const requirements = { appGroup: appGroup(manifest), associatedDomains: associatedDomainRequirements(manifest, links) };
  if (!options.unsigned && options.signatureCheck !== false) {
    const verify = commandText("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
    if (verify.status !== 0) fail(ctx, "bundle", `codesign --verify failed: ${verify.text.trim()}`);
    checkBundleEntitlements(signedEntitlements(app, ctx, "bundle"), manifest.id, "app", requirements, ctx);
    checkBundleEntitlements(signedEntitlements(appex, ctx, "bundle"), extensionId, "extension", requirements, ctx);
    for (const [bundle, expected, role] of [[app, manifest.id, "app"], [appex, extensionId, "extension"]]) {
      const profilePath = path.join(bundle, "embedded.mobileprovision");
      if (!fs.existsSync(profilePath)) fail(ctx, "bundle", `${path.basename(bundle)} lacks embedded.mobileprovision`);
      else {
        const profile = decodeProfile(profilePath, ctx);
        if (profile && !profilePatternMatches(profile.applicationIdentifier, expected)) fail(ctx, "bundle", `embedded profile is for ${profile.applicationIdentifier}, not ${expected}`);
        if (profile) validateProfileEntitlements(profile, expected, role, {
          appGroup: requirements.appGroup,
          associatedDomains: requirements.associatedDomains,
          allowDevelopmentProfiles: options.allowDevelopmentProfiles,
          now: options.now || Date.now(),
        }, ctx);
      }
    }
  }
  pass(ctx, "bundle", "packaged .app metadata, privacy manifest, extension, and signing shape are consistent");
}

export function runPreflight(options = {}) {
  const ctx = { errors: [], warnings: [], checks: [] };
  const sourceRoot = path.resolve(options.root || process.cwd());
  const linkHosts = linkHostsFromArgs(options.linkHosts || []);
  const root = options.stage ? materializeStage(sourceRoot, options.stage, { linkHosts, nseBuild: options.nseBuild }) : sourceRoot;
  const loadedManifest = readJson(path.join(root, "nsh.json"), ctx, "manifest");
  const packageJson = readJson(path.join(root, "package.json"), ctx, "manifest");
  const manifest = loadedManifest && mergeLinkHosts(loadedManifest, linkHosts);
  if (!manifest || !packageJson) return { ok: false, root, errors: ctx.errors, warnings: ctx.warnings, checks: ctx.checks };
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(manifest.id || "")) fail(ctx, "manifest", "nsh.json id is not a reverse-DNS bundle identifier");
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version || "")) fail(ctx, "manifest", "nsh.json version is not semantic versioning");
  if (!Number.isInteger(manifest.build) || manifest.build <= 0) fail(ctx, "manifest", "nsh.json build must be a positive integer");
  if (packageJson.version !== manifest.version) fail(ctx, "manifest", `package.json version ${packageJson.version} does not match nsh.json ${manifest.version}`);
  if (options.expectedVersion && options.expectedVersion !== manifest.version) fail(ctx, "manifest", `version is ${manifest.version}, expected ${options.expectedVersion}`);
  if (options.expectedBuild !== undefined && Number(options.expectedBuild) !== manifest.build) fail(ctx, "manifest", `build is ${manifest.build}, expected ${options.expectedBuild}`);
  const capabilities = manifest.capabilities || {};
  if (capabilities.notifications !== true) fail(ctx, "capabilities", "notifications capability must be enabled for encrypted push");
  if (capabilities.speech !== true) fail(ctx, "capabilities", "speech capability must be enabled for dictation");
  const extra = manifest.dependencies?.["nsh-extra"];
  const features = Array.isArray(extra?.features) ? [...extra.features].sort() : [];
  if (!extra || JSON.stringify(features) !== JSON.stringify(["push", "speech"])) fail(ctx, "nsh-extra", "nsh-extra must remain optional with exactly the push and speech features");
  const ios = manifest.ios || {};
  const groups = ios.entitlements?.["com.apple.security.application-groups"];
  if (!Array.isArray(groups) || !groups.includes(APP_GROUP)) fail(ctx, "entitlements", `ios.entitlements must request ${APP_GROUP}`);
  if (ios.entitlements?.["aps-environment"] && ios.entitlements["aps-environment"] !== "production") fail(ctx, "entitlements", "ios.entitlements aps-environment must be production for TestFlight");
  const extension = Array.isArray(ios.extensions) && ios.extensions[0];
  if (!extension || extension.path !== "ios/build/NotificationServiceExtension.appex" || extension.simulatorPath !== "ios/build/NotificationServiceExtension.simulator.appex") fail(ctx, "nse", "ios.extensions must name the built NotificationServiceExtension paths");
  if (!Array.isArray(extension?.entitlements?.["com.apple.security.application-groups"]) || !extension.entitlements["com.apple.security.application-groups"].includes(APP_GROUP)) fail(ctx, "nse", `notification extension must request ${APP_GROUP}`);
  const links = normalizeLinks(manifest, ctx);
  const domains = associatedDomainRequirements(manifest, links);
  for (const domain of domains) {
    if (!/^applinks:[a-z0-9*.-]+$/i.test(domain) || domain.includes("<") || domain.includes("YOUR_")) fail(ctx, "links", `associated domain ${domain} is not deployable`);
  }
  if (!links.length && !options.allowNoLinks) {
    fail(ctx, "links", "no Universal Links host configured; pass --link-host (or PIPI_IOS_LINK_HOSTS) or --allow-custom-scheme-only");
  } else if (!links.length) {
    warn(ctx, "links", "Universal Links are intentionally off; HTTPS pair links fall back to pipi:// handling");
  }
  checkUsageDescriptions(manifest, ctx);
  const expectedPrivacyCategories = expectedPrivacy(manifest, ctx);
  comparePrivacyFile(root, expectedPrivacyCategories, ctx);
  checkSourceHygiene(root, ctx);
  if (options.sign && !options.skipIdentityCheck) verifyIdentity(options.sign, ctx);
  validateProfiles(options.profiles || [], manifest, links, ctx, options);
  if (options.app) inspectAppBundle(path.resolve(options.app), manifest, links, expectedPrivacyCategories, ctx, options);
  pass(ctx, "manifest", `${manifest.id} ${manifest.version} (${manifest.build})`);
  return { ok: ctx.errors.length === 0, root, errors: ctx.errors, warnings: ctx.warnings, checks: ctx.checks, manifest: { id: manifest.id, version: manifest.version, build: manifest.build }, links };
}

function parseArgs(argv) {
  const options = { profiles: [], linkHosts: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    switch (arg) {
      case "--root": options.root = value(); break;
      case "--stage": options.stage = value(); break;
      case "--nse-build": options.nseBuild = value(); break;
      case "--link-host": options.linkHosts.push(value()); break;
      case "--allow-custom-scheme-only": options.allowNoLinks = true; break;
      case "--profile": options.profiles.push(value()); break;
      case "--unsigned": options.unsigned = true; break;
      case "--app": options.app = value(); break;
      case "--sign": options.sign = value(); break;
      case "--skip-identity-check": options.skipIdentityCheck = true; break;
      case "--allow-development-profiles": options.allowDevelopmentProfiles = true; break;
      case "--no-signature-check": options.signatureCheck = false; break;
      case "--expected-version": options.expectedVersion = value(); break;
      case "--expected-build": options.expectedBuild = value(); break;
      case "--json": options.json = true; break;
      case "-h":
      case "--help": options.help = true; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      process.exit(0);
    }
    const result = runPreflight(options);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const check of result.checks) console.log(`ok ${check.code}: ${check.message}`);
      for (const warning of result.warnings) console.warn(`warn ${warning.code}: ${warning.message}`);
      for (const error of result.errors) console.error(`error ${error.code}: ${error.message}`);
      console.log(result.ok ? `preflight: ok (${result.manifest.id} ${result.manifest.version}, build ${result.manifest.build})` : "preflight: failed");
    }
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(`preflight: ${error.message}`);
    process.exit(2);
  }
}
