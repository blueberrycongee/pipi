import assert from "node:assert/strict";
import test from "node:test";
import { dedupeErrorEchoContent, normalizeErrorEchoText, stripDuplicateErrorEcho } from "./error-echo.mjs";

const err = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const normalizedErr = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass verbose: true in the second argument to fetch()";

test("error echo normalization removes markdown emphasis, error prefixes and backticks", () => {
  assert.equal(normalizeErrorEchoText(err), normalizedErr);
  assert.equal(normalizeErrorEchoText(`**[Error] ${err}**`), normalizedErr);
  assert.equal(normalizeErrorEchoText(`__Error: ${err}__`), normalizedErr);
  assert.equal(normalizeErrorEchoText(`⚠️ *${err}*`), normalizedErr);
  assert.equal(normalizeErrorEchoText(`  [error]   ${err}\n`), normalizedErr);
});

test("a whole duplicated error echo strips empty", () => {
  assert.equal(stripDuplicateErrorEcho(`**[Error] ${err}**`, err), "");
  assert.equal(stripDuplicateErrorEcho(`⚠ Error: ${err}`, err), "");
});

test("a duplicated trailing error line or paragraph strips without touching earlier prose", () => {
  assert.equal(stripDuplicateErrorEcho(`I checked the network first.\n\n**[Error] ${err}**`, err), "I checked the network first.");
  assert.equal(stripDuplicateErrorEcho(`I checked the network first.\n[Error] ${err}`, err), "I checked the network first.");
});

test("inline mentions and differing prose are never stripped", () => {
  const inline = `The run failed with **[Error] ${err}** before answering.`;
  assert.equal(stripDuplicateErrorEcho(inline, err), inline);
  const different = "The socket closed before the model answered.";
  assert.equal(stripDuplicateErrorEcho(different, err), different);
});

test("a multiline error echo strips as one trailing paragraph", () => {
  const multiline = "first line\nsecond line";
  assert.equal(stripDuplicateErrorEcho(`real answer\n\n**[Error] ${multiline}**`, multiline), "real answer");
});

test("content dedupe rewrites only the trailing text block and drops it when empty", () => {
  const empty = dedupeErrorEchoContent([{ type: "text", text: `**[Error] ${err}**` }], err);
  assert.deepEqual(empty.content, []);
  assert.deepEqual(empty.corrections, [{ index: 0, text: "" }]);

  const partial = dedupeErrorEchoContent([{ type: "text", text: `real answer\n\n**[Error] ${err}**` }], err);
  assert.deepEqual(partial.content, [{ type: "text", text: "real answer" }]);
  assert.deepEqual(partial.corrections, [{ index: 0, text: "real answer" }]);

  const unchanged = dedupeErrorEchoContent([{ type: "text", text: "real answer" }], err);
  assert.deepEqual(unchanged.content, [{ type: "text", text: "real answer" }]);
  assert.deepEqual(unchanged.corrections, []);
});
