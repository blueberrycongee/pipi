import { expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import { titleWords } from "./doc-wire";
import { PENDING_LINK_URL } from "./mend";
import {
  classifyMediaKind,
  collectTranscriptImages,
  composeFileMessage,
  extensionLabel,
  extractBlockMedia,
  extractMarkdownImages,
  extractMarkdownMediaPaths,
  extractPresentedMedia,
  extractToolResultMedia,
  fileUriToPath,
  findMediaImageIndex,
  formatBytes,
  formatMediaDuration,
  isPresentFilesTool,
  isRichPasteFile,
  mediaImageSrc,
  mediaItemFromProtocolBlock,
  normalizeMcpToolName,
  resolveMediaTarget,
  splitFileMessage,
} from "./media";

test("classifies images, video, audio, documents, archives, and generic files", () => {
  expect(classifyMediaKind("shot.png")).toBe("image");
  expect(classifyMediaKind("photo.HEIC")).toBe("image");
  expect(classifyMediaKind("vector.svg")).toBe("document");
  expect(classifyMediaKind("clip.mp4")).toBe("video");
  expect(classifyMediaKind("demo.mov")).toBe("video");
  expect(classifyMediaKind("voice.mp3")).toBe("audio");
  expect(classifyMediaKind("note.wav")).toBe("audio");
  expect(classifyMediaKind("report.pdf")).toBe("document");
  expect(classifyMediaKind("bundle.zip")).toBe("archive");
  expect(classifyMediaKind("src/App.tsx")).toBe("file");
  expect(classifyMediaKind(undefined, "audio/mpeg")).toBe("audio");
  expect(classifyMediaKind(undefined, "image/svg+xml")).toBe("document");

  expect(extensionLabel("report.pdf")).toBe("PDF");
  expect(extensionLabel(undefined, "audio/mpeg")).toBe("MP3");
  expect(isRichPasteFile("/tmp/demo.mp4")).toBe(true);
  expect(isRichPasteFile("/tmp/report.pdf")).toBe(true);
  expect(isRichPasteFile("/tmp/AGENTS.md")).toBe(false);
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatMediaDuration(125)).toBe("2:05");
});

test("resolves relative, tilde, file://, data:, and https:// media targets safely", () => {
  expect(resolveMediaTarget("", "/work")).toBeUndefined();
  expect(resolveMediaTarget(PENDING_LINK_URL, "/work")).toBeUndefined();
  expect(resolveMediaTarget("#section", "/work")).toBeUndefined();
  expect(resolveMediaTarget("javascript:alert(1)", "/work")).toBeUndefined();

  const rel = resolveMediaTarget("./out/../shots/ui.png", "/Users/pip/proj");
  expect(rel).toMatchObject({ kind: "image", path: "/Users/pip/proj/shots/ui.png", src: "/Users/pip/proj/shots/ui.png", title: "ui.png" });

  const tilde = resolveMediaTarget("~/Movies/demo.mp4", "/Users/pip/proj", "/Users/pip");
  expect(tilde).toMatchObject({ kind: "video", path: "/Users/pip/Movies/demo.mp4", src: "/Users/pip/Movies/demo.mp4", title: "demo.mp4" });

  const fileUrl = resolveMediaTarget("file:///Users/pip/My%20Video.mov", "/work");
  expect(fileUrl).toMatchObject({ kind: "video", path: "/Users/pip/My Video.mov", title: "My Video.mov" });

  const dataUrl = resolveMediaTarget("data:image/png;base64,iVBORw0KGgo=");
  expect(dataUrl).toMatchObject({ kind: "image", mimeType: "image/png", data: "iVBORw0KGgo=" });
  expect(dataUrl?.src).toBeUndefined();

  const remote = resolveMediaTarget("https://example.com/assets/demo.mp4?token=1");
  expect(remote).toMatchObject({ kind: "video", remoteUrl: "https://example.com/assets/demo.mp4?token=1", title: "demo.mp4" });
  expect(remote?.path).toBeUndefined();

  const remoteFragment = resolveMediaTarget("https://example.com/assets/demo.mp4?token=1#player");
  expect(remoteFragment?.remoteUrl).toBe("https://example.com/assets/demo.mp4?token=1");
});

test("file URIs become local paths across POSIX, Windows drives, localhost, and UNC shares", () => {
  expect(fileUriToPath("file:///Users/pip/My%20Video.mov")).toBe("/Users/pip/My Video.mov");
  expect(fileUriToPath("file:///C:/Users/A/My%20File.png")).toBe("C:/Users/A/My File.png");
  expect(fileUriToPath("file:///c:/Users/A/a.png")).toBe("C:/Users/A/a.png");
  expect(fileUriToPath("file://localhost/C:/Users/A/a.png")).toBe("C:/Users/A/a.png");
  expect(fileUriToPath("file://localhost/Users/pip/a%20b.png")).toBe("/Users/pip/a b.png");
  expect(fileUriToPath("file://server/share/dir/design%20%232.png")).toBe("//server/share/dir/design #2.png");
  // URI fragments are stripped before decoding; an encoded %23 is the file's own '#'.
  expect(fileUriToPath("file:///C:/dir/shot%20%231.png#fragment")).toBe("C:/dir/shot #1.png");
  expect(fileUriToPath("file:///C:/dir/shot.png#fragment")).toBe("C:/dir/shot.png");
  expect(fileUriToPath("file:///C:/dir/shot.png?x=1")).toBe("C:/dir/shot.png");
  expect(fileUriToPath("file:///bad/%ZZ.png")).toBeUndefined();
  expect(fileUriToPath("/Users/pip/a.png")).toBeUndefined();
});

test("local paths keep '#' as a file-name character and UNC roots survive normalization", () => {
  const hash = resolveMediaTarget("design #2.png", "/repo");
  expect(hash).toMatchObject({ kind: "image", path: "/repo/design #2.png", title: "design #2.png" });

  const winHash = resolveMediaTarget("C:\\dir\\shot #1.png", "/repo");
  expect(winHash).toMatchObject({ kind: "image", path: "C:/dir/shot #1.png", title: "shot #1.png" });

  const uncSlash = resolveMediaTarget("//server/share/dir/shot.png", "/repo");
  expect(uncSlash?.path).toBe("//server/share/dir/shot.png");
  const uncBack = resolveMediaTarget("\\\\server\\share\\dir\\shot #1.png", "/repo");
  expect(uncBack).toMatchObject({ kind: "image", path: "//server/share/dir/shot #1.png", title: "shot #1.png" });

  const uncUri = resolveMediaTarget("file://server/share/dir/pic%20%233.png", "/repo");
  expect(uncUri).toMatchObject({ kind: "image", path: "//server/share/dir/pic #3.png" });
});

test("serializes and parses trailing attachment blocks without touching mid-sentence text", () => {
  const files = [
    { path: "/tmp/demo.mp4", name: "demo.mp4", kind: "video" as const, mimeType: "video/mp4", size: 2048 },
    { path: '/tmp/say "hi".pdf', name: 'say "hi".pdf', kind: "document" as const, mimeType: "application/pdf", size: 512 },
  ];
  const wire = composeFileMessage("Review this clip", files);
  expect(splitFileMessage(wire)).toEqual({ said: "Review this clip", files });
  expect(titleWords(wire)).toBe("Review this clip");

  const filesOnly = composeFileMessage("", files);
  expect(splitFileMessage(filesOnly)).toEqual({ said: "", files });
  expect(titleWords(filesOnly)).toBe("demo.mp4");

  const mentioned = 'Mentioning <attachment path="/tmp/x.png" kind="image" /> inline only';
  expect(splitFileMessage(mentioned)).toEqual({ said: mentioned, files: [] });
});

test("extracts pure and mixed media from parsed Markdown blocks", () => {
  const pureImg = TextView.parse("![Preview](./shot.png)", { streaming: false }).blocks[0];
  const imgRes = extractBlockMedia(pureImg, "/repo", "/Users/pip");
  expect(imgRes.mode).toBe("pure");
  expect(imgRes.items[0]).toMatchObject({ kind: "image", path: "/repo/shot.png", title: "Preview" });

  const multiVideo = TextView.parse("![Clip](demo.mp4)\n![Voice](audio.mp3)", { streaming: false }).blocks[0];
  const multiRes = extractBlockMedia(multiVideo, "/repo");
  expect(multiRes.mode).toBe("pure");
  expect(multiRes.items.map((i) => i.kind)).toEqual(["video", "audio"]);

  const pdfLink = TextView.parse("[Design PDF](docs/spec.pdf)", { streaming: false }).blocks[0];
  const pdfRes = extractBlockMedia(pdfLink, "/repo");
  expect(pdfRes.mode).toBe("pure");
  expect(pdfRes.items[0]).toMatchObject({ kind: "document", path: "/repo/docs/spec.pdf", title: "Design PDF" });

  const codeLink = TextView.parse("[App.tsx](src/App.tsx)", { streaming: false }).blocks[0];
  expect(extractBlockMedia(codeLink, "/repo").mode).toBe("none");

  const mixed = TextView.parse("Here is the demo: ![Demo](demo.mp4) and [audio](voice.wav).", { streaming: false }).blocks[0];
  const mixedRes = extractBlockMedia(mixed, "/repo");
  expect(mixedRes.mode).toBe("mixed");
  expect(mixedRes.items.map((i) => i.kind)).toEqual(["video", "audio"]);
  expect(mixedRes.strippedBlock?.content.some((n) => n.type === "image")).toBe(false);

  const pending = TextView.parse(`![Streaming](${PENDING_LINK_URL})`, { streaming: true }).blocks[0];
  expect(extractBlockMedia(pending, "/repo").mode).toBe("none");

  const used = extractMarkdownMediaPaths("Look at ![a](shot.png) and [b](./demo.mp4)", "/repo");
  expect(used.has("/repo/shot.png")).toBe(true);
  expect(used.has("/repo/demo.mp4")).toBe(true);
});

test("extracts presented files and tool-returned images/resources", () => {
  const presented = extractPresentedMedia(
    {
      id: "call_1",
      name: "mcp__pipi__present_files",
      args: { files: [{ path: "out/video.mp4" }] },
      output: "",
      details: {
        pipiMedia: true,
        title: "Artifacts",
        items: [{ path: "/repo/out/video.mp4", kind: "video", title: "Final render", size: 4096 }],
      },
    },
    "/repo",
  );
  expect(presented?.title).toBe("Artifacts");
  expect(presented?.items[0]).toMatchObject({ kind: "video", path: "/repo/out/video.mp4", title: "Final render", size: 4096 });

  const toolItems = extractToolResultMedia(
    {
      id: "call_2",
      name: "screenshot",
      args: {},
      output: "captured",
      imageBlocks: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      resources: [{ type: "resource", uri: "file:///tmp/trace.mp4", name: "trace.mp4", mimeType: "video/mp4" }],
    },
    "/repo",
  );
  expect(toolItems.map((i) => i.kind)).toEqual(["image", "video"]);
  expect(toolItems[0].data).toBe("AAAA");
  expect(toolItems[0].src).toBeUndefined();
  expect(mediaImageSrc(toolItems[0])).toBe("data:image/png;base64,AAAA");
  expect(toolItems[1].path).toBe("/tmp/trace.mp4");
  expect(toolItems[1].data).toBeUndefined();
});

test("recognizes present_files and pipi MCP tool names across all harness formats without false positives", () => {
  expect(normalizeMcpToolName("Run mcp_pipi_present_files")).toBe("present_files");
  expect(normalizeMcpToolName("Running mcp_pipi_present_files")).toBe("present_files");
  expect(normalizeMcpToolName("mcp_pipi_sessions_list")).toBe("sessions_list");
  expect(normalizeMcpToolName("Run mcp_pipi_workspaces_list")).toBe("workspaces_list");
  expect(normalizeMcpToolName("pipi:present_files")).toBe("present_files");
  expect(normalizeMcpToolName("mcp/pipi/session_start")).toBe("session_start");
  expect(normalizeMcpToolName("Run git status")).toBe("run_git_status");

  for (const name of [
    "present_files",
    "Present files",
    "Run present_files",
    "Running present_files",
    "mcp__pipi__present_files",
    "Run mcp__pipi__present_files",
    "mcp_pipi_present_files",
    "Run mcp_pipi_present_files",
    "Running mcp_pipi_present_files",
    "pipi:present_files",
    "pipi/present_files",
    "pipi.present_files",
    "pipi__present_files",
    "pipi_present_files",
    "mcp:pipi:present_files",
    "mcp/pipi/present_files",
    "mcp_custom_present_files",
    "custom-server:present_files",
  ]) {
    expect(isPresentFilesTool(name)).toBe(true);
  }

  for (const name of [
    "read_file",
    "present_files_helper",
    "represent_files",
    "rg -n present_files lib/",
    "File lib/present_files.ts",
    "Run ./present_files",
    "Run scripts/present_files",
  ]) {
    expect(isPresentFilesTool(name)).toBe(false);
  }
});

test("extractPresentedMedia handles Antigravity ACP args fallback and renamed pipiMedia payloads", () => {
  // Antigravity ACP: empty toolResult content/details, full file list in args, title prefixed with "Run mcp_pipi_".
  const agy = extractPresentedMedia(
    {
      id: "call_agy",
      name: "Run mcp_pipi_present_files",
      args: {
        title: "Before & After",
        files: [
          { path: "/repo/.nsh/shots/before.png", title: "Before", caption: "Old layout" },
          { path: ".nsh/shots/after.png", title: "After" },
        ],
      },
      output: "",
    },
    "/repo",
  );
  expect(agy?.title).toBe("Before & After");
  expect(agy?.items).toHaveLength(2);
  expect(agy?.items[0]).toMatchObject({ kind: "image", path: "/repo/.nsh/shots/before.png", title: "Before", caption: "Old layout" });
  expect(agy?.items[1]).toMatchObject({ kind: "image", path: "/repo/.nsh/shots/after.png", title: "After" });

  // Arbitrary ACP display title (e.g. toolSummary) still surfaces when pipiMedia sentinel is present in details or output.
  const byDetails = extractPresentedMedia(
    {
      id: "call_custom_details",
      name: "Present before and after previews",
      args: {},
      output: "",
      details: { pipiMedia: true, title: "Previews", items: [{ path: "/repo/a.png", kind: "image" }] },
    },
    "/repo",
  );
  expect(byDetails?.title).toBe("Previews");
  expect(byDetails?.items[0]?.path).toBe("/repo/a.png");

  const byOutput = extractPresentedMedia(
    {
      id: "call_custom_output",
      name: "Show screenshots",
      args: {},
      output: JSON.stringify({ pipiMedia: true, items: [{ path: "/repo/b.png", kind: "image" }] }),
    },
    "/repo",
  );
  expect(byOutput?.items[0]?.path).toBe("/repo/b.png");

  // Unrelated tool with a `files` argument and no pipiMedia sentinel is never misclassified as presented media.
  expect(
    extractPresentedMedia(
      {
        id: "call_other",
        name: "lint_files",
        args: { files: [{ path: "/repo/a.png" }] },
        output: "",
      },
      "/repo",
    ),
  ).toBeUndefined();
});

test("extractMarkdownImages ignores code blocks/spans and remote URLs while keeping local embeds in order", () => {
  const md = [
    "Here is the first shot ![Light](./shots/light.png) and inline `![Fake](./ignored.png)`.",
    "",
    "```markdown",
    "![CodeExample](./code.png)",
    "```",
    "",
    '![Remote](https://example.com/remote.png) ![Dark](<./shots/dark mode.png> "Dark Mode")',
  ].join("\n");
  const imgs = extractMarkdownImages(md, "/repo");
  expect(imgs.map((i) => ({ path: i.path, title: i.title }))).toEqual([
    { path: "/repo/shots/light.png", title: "Light" },
    { path: "/repo/shots/dark mode.png", title: "Dark Mode" },
  ]);
});

test("collectTranscriptImages gathers stream images in chronological order and deduplicates turn echoes", () => {
  const rows = [
    {
      kind: "user" as const,
      id: "u1",
      text: composeFileMessage("Check these", [{ path: "/repo/att.png", name: "att.png", kind: "image" as const }]),
      images: 1,
      imageBlocks: [{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" }],
    },
    {
      kind: "tool" as const,
      id: "t_read",
      name: "read_file",
      args: { path: "/repo/hidden-read.png" },
      status: "done" as const,
      output: "",
      images: 1,
      imageBlocks: [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }],
    },
    {
      kind: "media" as const,
      id: "m1",
      title: "Previews",
      items: [
        { id: "m1:0", kind: "image" as const, title: "Light", path: "/repo/light.png", src: "/repo/light.png" },
        { id: "m1:1", kind: "image" as const, title: "Dark", path: "/repo/dark.png", src: "/repo/dark.png" },
      ],
    },
    {
      kind: "tool" as const,
      id: "t_present",
      name: "present_files",
      args: { files: [{ path: "/repo/light.png", title: "Light Echo" }] },
      status: "done" as const,
      output: "",
      images: 0,
    },
    {
      kind: "text" as const,
      id: "a1",
      text: "Compare ![Summary](/repo/summary.png) and ![Missing](/repo/missing.png)",
      streaming: false,
      final: true,
    },
  ];

  const stream = collectTranscriptImages(rows, {
    cwd: "/repo",
    isMissingPath: (p) => p === "/repo/missing.png",
  });
  expect(stream.map((i) => i.title)).toEqual(["Image", "att.png", "Summary", "Light", "Dark"]);
  expect(stream[0].data).toBe("iVBORw0KGgo=");
  expect(stream[0].src).toBeUndefined();
  expect(mediaImageSrc(stream[0])).toBe("data:image/png;base64,iVBORw0KGgo=");
  for (const local of stream.slice(1)) {
    expect(local.path).toBeDefined();
    expect(local.data).toBeUndefined();
  }
  expect(findMediaImageIndex(stream, { id: "any", kind: "image", title: "Dark", path: "/repo/dark.png" })).toBe(4);
});
test("protocol inline media keeps one base64 payload and concatenates its display URI lazily", () => {
  const image = mediaItemFromProtocolBlock({ type: "image", data: "QUJD", mimeType: "image/png" }, "m1", "/repo");
  expect(image).toMatchObject({ kind: "image", data: "QUJD", mimeType: "image/png" });
  expect(image?.src).toBeUndefined();
  expect(mediaImageSrc(image!)).toBe("data:image/png;base64,QUJD");
  expect(mediaImageSrc(image!)).toBe(mediaImageSrc(image!));

  const audio = mediaItemFromProtocolBlock({ type: "audio", data: "QUJD", mimeType: "audio/mpeg" }, "m2", "/repo");
  expect(audio?.data).toBe("QUJD");
  expect(audio?.src).toBeUndefined();

  const resource = mediaItemFromProtocolBlock(
    { type: "resource", uri: "file:///repo/shot.png", data: "QUJD", mimeType: "image/png" },
    "m3",
    "/repo",
  );
  expect(resource?.path).toBe("/repo/shot.png");
  expect(resource?.data).toBeUndefined();
  expect(resource?.src).toBe("/repo/shot.png");
});
