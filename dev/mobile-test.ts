import { test } from "nsh/test";
import { env } from "../lib/env";

const mode = env("PIPI_MOBILE_TEST");
export const computerTest = mode === "native" || mode === "headless" ? test : test.skip;
export const nativeComputerTest = mode === "native" ? test : test.skip;
export const headlessComputerTest = mode === "headless" ? test : test.skip;
