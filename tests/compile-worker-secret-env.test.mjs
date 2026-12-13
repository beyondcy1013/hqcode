import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { workerTestEnvironment } from "./compile-worker-test-env.mjs";

const repoDir = resolve(new URL("..", import.meta.url).pathname);
const workerScript = join(
  repoDir,
  "docs/codex/skills/webclx-rebuild/scripts/compile-worker.sh",
);
const fixtureRoot = mkdtempSync(join(tmpdir(), "webclx-compile-secret-env-"));
const projectDir = join(fixtureRoot, "project");
const queueDir = join(fixtureRoot, "queue");
const privateEnvDir = join(queueDir, ".private-env");
const observedEnvironment = join(fixtureRoot, "observed-environment.txt");

mkdirSync(projectDir, { recursive: true });
mkdirSync(join(queueDir, "requests"), { recursive: true });
mkdirSync(privateEnvDir, { recursive: true, mode: 0o700 });
chmodSync(privateEnvDir, 0o700);

const command = [
  "bash",
  "-lc",
  `printf '%s|%s|%s\\n' "$TOOLCHAIN_MARKER" "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" >> ${JSON.stringify(observedEnvironment)}`,
];

// 1) Two private-env requests with identical public env but distinct secret fingerprints
//    must both run, export their own secret values, keep secrets out of specs.jsonl,
//    and clean up .private-env/*.env.json when the run finishes.
for (const [requestId, keyId, secretVal, fp] of [
  ["secret-a", "DUMMY_VAL_KEY_A", "DUMMY_VAL_SECRET_1", "fp-a"],
  ["secret-b", "DUMMY_VAL_KEY_B", "DUMMY_VAL_SECRET_2", "fp-b"],
]) {
  writeFileSync(
    join(privateEnvDir, `${requestId}.env.json`),
    JSON.stringify([
      { key: "AWS_ACCESS_KEY_ID", value: keyId },
      { key: "AWS_SECRET_ACCESS_KEY", value: secretVal },
    ]),
    { mode: 0o600 },
  );
  writeFileSync(
    join(queueDir, `requests/${requestId}.json`),
    JSON.stringify({
      request_id: requestId,
      request_kind: "compile",
      project: "secret-env-fixture",
      project_dir: projectDir,
      project_path: "secret-env-fixture",
      command,
      compile_environment: [{ key: "TOOLCHAIN_MARKER", value: "pub-shared" }],
      compile_environment_secret_keys: [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
      ],
      compile_environment_secret_fingerprint: fp,
    }),
  );
}

// 2) Legacy inline request fallback: secret values still present in request JSON
//    are exported to the command, yet stripped from specs.jsonl.
writeFileSync(
  join(queueDir, "requests/secret-legacy.json"),
  JSON.stringify({
    request_id: "secret-legacy",
    request_kind: "compile",
    project: "secret-env-fixture",
    project_dir: projectDir,
    project_path: "secret-env-fixture",
    command,
    compile_environment: [
      { key: "TOOLCHAIN_MARKER", value: "pub-legacy" },
      { key: "AWS_ACCESS_KEY_ID", value: "DUMMY_VAL_KEY_LEG" },
      { key: "AWS_SECRET_ACCESS_KEY", value: "DUMMY_VAL_SECRET_LEG" },
    ],
  }),
);

const result = spawnSync(
  "bash",
  [
    workerScript,
    "--queue-dir",
    queueDir,
    "--repo-dir",
    repoDir,
    "--work-dir",
    join(fixtureRoot, "worker-cache"),
    "--command-timeout",
    "10",
  ],
  { encoding: "utf8", env: workerTestEnvironment() },
);

try {
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(observedEnvironment, "utf8")
    .trim()
    .split("\n")
    .sort();
  assert.deepEqual(lines, [
    "pub-legacy|DUMMY_VAL_KEY_LEG|DUMMY_VAL_SECRET_LEG",
    "pub-shared|DUMMY_VAL_KEY_A|DUMMY_VAL_SECRET_1",
    "pub-shared|DUMMY_VAL_KEY_B|DUMMY_VAL_SECRET_2",
  ]);

  assert.equal(existsSync(join(privateEnvDir, "secret-a.env.json")), false);
  assert.equal(existsSync(join(privateEnvDir, "secret-b.env.json")), false);

  const runDirs = readdirSync(join(queueDir, "runs"));
  const specs = runDirs.flatMap((runName) => {
    const raw = readFileSync(join(queueDir, "runs", runName, "specs.jsonl"), "utf8");
    for (const leaked of [
      "DUMMY_VAL_KEY_A",
      "DUMMY_VAL_SECRET_1",
      "DUMMY_VAL_KEY_B",
      "DUMMY_VAL_SECRET_2",
      "DUMMY_VAL_KEY_LEG",
      "DUMMY_VAL_SECRET_LEG",
    ]) {
      assert.equal(
        raw.includes(leaked),
        false,
        `specs.jsonl leaked secret value ${leaked}`,
      );
    }
    return raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  });

  assert.equal(specs.length, 3, "distinct secret fingerprints must not dedupe");
  for (const spec of specs) {
    assert.deepEqual(
      spec.compile_environment_secret_keys,
      ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    );
    assert.equal(spec.compile_environment.length, 1);
    assert.equal(spec.compile_environment[0].key, "TOOLCHAIN_MARKER");
  }
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
}

console.log("compile worker secret environment redaction tests passed");
