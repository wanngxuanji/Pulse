import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../scripts/verify-red-green.mjs",
);

interface JunitCase {
  id: string;
  classname: string;
  name: string;
  status: "passed" | "failure" | "error" | "skipped";
  message?: string;
}

interface JunitSummary {
  total: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  cases: JunitCase[];
}

interface EvalResult {
  ok: boolean;
  mode: string;
  reason: string;
  summary?: JunitSummary;
}

interface PairEvalResult {
  ok: boolean;
  mode: "pair";
  reason: string;
  red: EvalResult;
  green: EvalResult;
  missingFromGreen: string[];
}

interface VerifyRedGreenModule {
  parseJunitXml: (xmlText: string) => JunitSummary;
  evaluateRed: (summary: JunitSummary) => EvalResult;
  evaluateGreen: (summary: JunitSummary, opts?: { allowSkipped?: boolean }) => EvalResult;
  evaluateRedGreenPair: (
    redSummary: JunitSummary,
    greenSummary: JunitSummary,
    opts?: { allowSkipped?: boolean },
  ) => PairEvalResult;
  main: (argv?: string[]) => number;
}

async function loadVerifier(): Promise<VerifyRedGreenModule> {
  return (await import(pathToFileURL(SCRIPT_PATH).href)) as VerifyRedGreenModule;
}

function runVerifierCli(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const execErr = err as {
      status?: number | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    return {
      status: execErr.status ?? 1,
      stdout:
        typeof execErr.stdout === "string"
          ? execErr.stdout
          : (execErr.stdout?.toString("utf8") ?? ""),
      stderr:
        typeof execErr.stderr === "string"
          ? execErr.stderr
          : (execErr.stderr?.toString("utf8") ?? ""),
    };
  }
}

const VITEST_MIXED_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="5" failures="1" errors="1" time="0.215">
  <testsuite name="tests/input-triage.test.ts" tests="5" failures="1" errors="1" skipped="1" time="0.200">
    <!-- Commented out fake failure: <testcase name="ignored"><failure/></testcase> -->
    <testcase classname="tests/input-triage.test.ts" name="decodeStrictUtf8 &gt; passes &amp; decodes &quot;UTF-8&quot;" time="0.002"/>
    <testcase classname="tests/input-triage.test.ts" name="decodeStrictUtf8 &gt; logs XML safely" time="0.001">
      <system-out><![CDATA[log line with <failure>not a real failure</failure>]]></system-out>
    </testcase>
    <testcase classname='tests/input-triage.test.ts' name='parseBoundedJsonPlan &gt; rejects &gt; 2 MiB' time='0.003'>
      <failure message="expected 1 to be 2 &amp; &lt;ok&gt;" type="AssertionError"><![CDATA[AssertionError: expected 1 to be 2]]></failure>
    </testcase>
    <testcase classname="tests/input-triage.test.ts" name="crash &gt; throws import error" time="0.001">
      <failure message="secondary failure"/>
      <error message="SyntaxError: unexpected token &apos;export&apos;" type="SyntaxError">stack trace</error>
    </testcase>
    <testcase name="standalone skipped test" time="0">
      <skipped/>
    </testcase>
  </testsuite>
</testsuites>`;

const RED_ASSERTION_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="1" errors="0" time="0.05">
  <testsuite name="tests/sample.test.ts" tests="2" failures="1" errors="0" time="0.05">
    <testcase classname="tests/sample.test.ts" name="existing behavior" time="0.01"/>
    <testcase classname="tests/sample.test.ts" name="new feature &gt; enforces cap" time="0.02">
      <failure message="expected function to throw">AssertionError</failure>
    </testcase>
  </testsuite>
</testsuites>`;

const GREEN_ALL_PASS_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="0" errors="0" time="0.05">
  <testsuite name="tests/sample.test.ts" tests="2" failures="0" errors="0" time="0.05">
    <testcase classname="tests/sample.test.ts" name="existing behavior" time="0.01"/>
    <testcase classname="tests/sample.test.ts" name="new feature &gt; enforces cap" time="0.02"/>
  </testsuite>
</testsuites>`;

const GREEN_DELETED_TEST_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="1" failures="0" errors="0" time="0.03">
  <testsuite name="tests/sample.test.ts" tests="1" failures="0" errors="0" time="0.03">
    <testcase classname="tests/sample.test.ts" name="existing behavior" time="0.01"/>
  </testsuite>
</testsuites>`;

const GREEN_WITH_SKIPPED_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="0" errors="0" time="0.04">
  <testsuite name="tests/sample.test.ts" tests="2" failures="0" errors="0" skipped="1" time="0.04">
    <testcase classname="tests/sample.test.ts" name="existing behavior" time="0.01"/>
    <testcase classname="tests/sample.test.ts" name="optional test" time="0">
      <skipped>not applicable on this OS</skipped>
    </testcase>
  </testsuite>
</testsuites>`;

describe("verify-red-green.mjs library exports", () => {
  it("parses Vitest JUnit XML distinguishing passed, failure, error (precedence), skipped, CDATA, entities, and self-closing tags", async () => {
    const { parseJunitXml } = await loadVerifier();
    const summary = parseJunitXml(VITEST_MIXED_XML);

    expect(summary.total).toBe(5);
    expect(summary.passed).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.errored).toBe(1);
    expect(summary.skipped).toBe(1);

    expect(summary.cases[0]).toEqual({
      id: 'tests/input-triage.test.ts::decodeStrictUtf8 > passes & decodes "UTF-8"',
      classname: "tests/input-triage.test.ts",
      name: 'decodeStrictUtf8 > passes & decodes "UTF-8"',
      status: "passed",
    });
    expect(summary.cases[1]?.status).toBe("passed");
    expect(summary.cases[2]).toMatchObject({
      id: "tests/input-triage.test.ts::parseBoundedJsonPlan > rejects > 2 MiB",
      status: "failure",
      message: "expected 1 to be 2 & <ok>",
    });
    expect(summary.cases[3]).toMatchObject({
      id: "tests/input-triage.test.ts::crash > throws import error",
      status: "error",
      message: "SyntaxError: unexpected token 'export'",
    });
    expect(summary.cases[4]).toEqual({
      id: "standalone skipped test",
      classname: "",
      name: "standalone skipped test",
      status: "skipped",
    });
  });

  it("throws a clear error on empty, non-JUnit, or malformed XML", async () => {
    const { parseJunitXml } = await loadVerifier();
    expect(() => parseJunitXml("")).toThrow(/empty/i);
    expect(() => parseJunitXml("   ")).toThrow(/empty/i);
    expect(() => parseJunitXml("<report><item/></report>")).toThrow(/junit|testsuite|testcase/i);
    expect(() => parseJunitXml("<testsuites><testsuite><testcase name='x'>")).toThrow(
      /malformed|unclosed/i,
    );
  });

  it("evaluateRed passes only on assertion failure with 0 errors and fails on errors, all-passed, or zero tests", async () => {
    const { parseJunitXml, evaluateRed } = await loadVerifier();

    const validRed = evaluateRed(parseJunitXml(RED_ASSERTION_XML));
    expect(validRed.ok).toBe(true);

    const erroredRed = evaluateRed(parseJunitXml(VITEST_MIXED_XML));
    expect(erroredRed.ok).toBe(false);
    expect(erroredRed.reason).toMatch(/error/i);

    const allPassedRed = evaluateRed(parseJunitXml(GREEN_ALL_PASS_XML));
    expect(allPassedRed.ok).toBe(false);
    expect(allPassedRed.reason).toMatch(/fail/i);

    const emptySuite = evaluateRed(parseJunitXml(`<testsuite name="empty" tests="0"/>`));
    expect(emptySuite.ok).toBe(false);
    expect(emptySuite.reason).toMatch(/zero/i);
  });

  it("evaluateGreen rejects failure, error, and skipped by default, and allows skipped only with allowSkipped: true", async () => {
    const { parseJunitXml, evaluateGreen } = await loadVerifier();

    expect(evaluateGreen(parseJunitXml(GREEN_ALL_PASS_XML)).ok).toBe(true);
    expect(evaluateGreen(parseJunitXml(RED_ASSERTION_XML)).ok).toBe(false);
    expect(evaluateGreen(parseJunitXml(VITEST_MIXED_XML)).ok).toBe(false);

    const skippedSummary = parseJunitXml(GREEN_WITH_SKIPPED_XML);
    expect(evaluateGreen(skippedSummary).ok).toBe(false);
    expect(evaluateGreen(skippedSummary, { allowSkipped: true }).ok).toBe(true);
  });

  it("evaluateRedGreenPair verifies all RED failing tests pass in GREEN and catches deleted or skipped RED tests", async () => {
    const { parseJunitXml, evaluateRedGreenPair } = await loadVerifier();

    const redSummary = parseJunitXml(RED_ASSERTION_XML);
    const greenSummary = parseJunitXml(GREEN_ALL_PASS_XML);
    const deletedGreenSummary = parseJunitXml(GREEN_DELETED_TEST_XML);

    const okPair = evaluateRedGreenPair(redSummary, greenSummary);
    expect(okPair.ok).toBe(true);
    expect(okPair.missingFromGreen).toEqual([]);

    const cheatedPair = evaluateRedGreenPair(redSummary, deletedGreenSummary);
    expect(cheatedPair.ok).toBe(false);
    expect(cheatedPair.missingFromGreen).toEqual([
      "tests/sample.test.ts::new feature > enforces cap",
    ]);

    // Skipping a RED-failing test in GREEN must still fail pair check even with allowSkipped: true
    const skippedRedTestGreen = parseJunitXml(`<?xml version="1.0" encoding="UTF-8" ?>
      <testsuites tests="2" failures="0" errors="0">
        <testsuite name="tests/sample.test.ts" tests="2" failures="0" errors="0" skipped="1">
          <testcase classname="tests/sample.test.ts" name="existing behavior" time="0.01"/>
          <testcase classname="tests/sample.test.ts" name="new feature &gt; enforces cap" time="0">
            <skipped/>
          </testcase>
        </testsuite>
      </testsuites>`);
    const skippedPair = evaluateRedGreenPair(redSummary, skippedRedTestGreen, {
      allowSkipped: true,
    });
    expect(skippedPair.ok).toBe(false);
    expect(skippedPair.missingFromGreen).toEqual([
      "tests/sample.test.ts::new feature > enforces cap",
    ]);
  });
});

describe("verify-red-green.mjs CLI subprocess", () => {
  let tempDir: string;
  let redPath: string;
  let erroredPath: string;
  let greenPath: string;
  let deletedGreenPath: string;
  let skippedGreenPath: string;
  let malformedPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "pulse-verify-rg-"));
    redPath = path.join(tempDir, "red.xml");
    erroredPath = path.join(tempDir, "errored.xml");
    greenPath = path.join(tempDir, "green.xml");
    deletedGreenPath = path.join(tempDir, "green-deleted.xml");
    skippedGreenPath = path.join(tempDir, "green-skipped.xml");
    malformedPath = path.join(tempDir, "malformed.xml");

    await writeFile(redPath, RED_ASSERTION_XML, "utf8");
    await writeFile(erroredPath, VITEST_MIXED_XML, "utf8");
    await writeFile(greenPath, GREEN_ALL_PASS_XML, "utf8");
    await writeFile(deletedGreenPath, GREEN_DELETED_TEST_XML, "utf8");
    await writeFile(skippedGreenPath, GREEN_WITH_SKIPPED_XML, "utf8");
    await writeFile(malformedPath, "<not-junit/>", "utf8");
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns exit code 0 on valid red, green, and pair checks with --json output", () => {
    const redRes = runVerifierCli(["--mode", "red", redPath, "--json"]);
    expect(redRes.status).toBe(0);
    expect(JSON.parse(redRes.stdout)).toMatchObject({ ok: true, mode: "red" });

    const greenRes = runVerifierCli(["--mode", "green", greenPath, "--json"]);
    expect(greenRes.status).toBe(0);
    expect(JSON.parse(greenRes.stdout)).toMatchObject({ ok: true, mode: "green" });

    const skippedOkRes = runVerifierCli([
      "--mode",
      "green",
      skippedGreenPath,
      "--allow-skipped",
      "--json",
    ]);
    expect(skippedOkRes.status).toBe(0);
    expect(JSON.parse(skippedOkRes.stdout)).toMatchObject({ ok: true, mode: "green" });

    const pairRes = runVerifierCli([
      "--mode",
      "pair",
      "--red",
      redPath,
      "--green",
      greenPath,
      "--json",
    ]);
    expect(pairRes.status).toBe(0);
    expect(JSON.parse(pairRes.stdout)).toMatchObject({
      ok: true,
      mode: "pair",
      missingFromGreen: [],
    });
  });

  it("returns exit code 1 when red/green/pair checks fail", () => {
    const badRed = runVerifierCli(["--mode", "red", erroredPath, "--json"]);
    expect(badRed.status).toBe(1);
    expect(JSON.parse(badRed.stdout)).toMatchObject({ ok: false, mode: "red" });

    const skippedFail = runVerifierCli(["--mode", "green", skippedGreenPath, "--json"]);
    expect(skippedFail.status).toBe(1);
    expect(JSON.parse(skippedFail.stdout)).toMatchObject({ ok: false, mode: "green" });

    const deletedPair = runVerifierCli([
      "--mode",
      "pair",
      "--red",
      redPath,
      "--green",
      deletedGreenPath,
      "--json",
    ]);
    expect(deletedPair.status).toBe(1);
    expect(JSON.parse(deletedPair.stdout)).toMatchObject({
      ok: false,
      mode: "pair",
      missingFromGreen: ["tests/sample.test.ts::new feature > enforces cap"],
    });
  });

  it("returns exit code 2 on CLI argument errors, missing files, or malformed XML", () => {
    expect(runVerifierCli([]).status).toBe(2);
    expect(runVerifierCli(["--mode", "bogus", redPath]).status).toBe(2);
    expect(runVerifierCli(["--mode", "red", path.join(tempDir, "does-not-exist.xml")]).status).toBe(
      2,
    );
    expect(runVerifierCli(["--mode", "red", malformedPath]).status).toBe(2);
  });
});
