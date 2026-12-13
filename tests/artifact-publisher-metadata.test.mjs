import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const publisher = fileURLToPath(new URL(
  "../.codex/skills/webclx-artifact-publisher/scripts/publish-artifact.sh",
  import.meta.url,
));
const globalPublisher = "/home/root/.codex/skills/webclx-artifact-publisher/scripts/publish-artifact.sh";
const globalVerifyAndPublish =
  "/home/root/.codex/skills/webclx-compile-and-deploy/scripts/verify-and-publish-android-apk.sh";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

test("publish-artifact.sh sends and verifies version_code, arch, and minimum_supported_version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "webclx-apk-meta-"));
  const apkPath = join(dir, "lyyNote-0.1.99.apk");
  const tokenPath = join(dir, "token");
  const apkBytes = Buffer.from("fake-apk-payload");
  const sha256 = createHash("sha256").update(apkBytes).digest("hex");
  writeFileSync(apkPath, apkBytes);
  writeFileSync(tokenPath, `${"0123456789abcdef".repeat(4)}\n`);

  let receivedPayload = null;
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/artifacts/publish") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        receivedPayload = JSON.parse(raw);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "123",
          project: receivedPayload.project,
          name: receivedPayload.name,
          sha256,
          size: apkBytes.length,
          download_url: `/api/artifacts/download/123/${receivedPayload.name}`,
          version_code: receivedPayload.version_code,
          arch: receivedPayload.arch,
          minimum_supported_version: receivedPayload.minimum_supported_version,
        }));
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/artifacts/update/android/lyyNote") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        version: "0.1.99",
        version_code: 1097,
        minimum_supported_version: "0.1.0",
        arch: "arm64",
        release_notes: "中文说明",
        file: "lyyNote-0.1.99.apk",
        sha256,
        size: apkBytes.length,
        download_url: "/api/artifacts/download/123/lyyNote-0.1.99.apk",
      }));
      return;
    }
    res.writeHead(404).end();
  });

  const baseUrl = await listen(server);
  try {
    const result = await new Promise((resolve) => {
      const child = spawn("bash", [
        publisher,
        "--base-url", baseUrl,
        "--project", "lyyNote",
        "--path", apkPath,
        "--version", "0.1.99",
        "--version-code", "1097",
        "--arch", "arm64",
        "--min-version", "0.1.0",
        "--note", "中文说明",
      ], {
        env: { ...process.env, WEBCLX_LOCAL_TOKEN_FILE: tokenPath },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(receivedPayload.version_code, 1097);
    assert.equal(receivedPayload.arch, "arm64");
    assert.equal(receivedPayload.minimum_supported_version, "0.1.0");
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockSdk(dir, nativeCodeLine) {
  const toolsDir = join(dir, "sdk", "build-tools", "35.0.0");
  mkdirSync(toolsDir, { recursive: true });
  const aapt = join(toolsDir, "aapt");
  const apksigner = join(toolsDir, "apksigner");
  writeFileSync(
    aapt,
    `#!/usr/bin/env bash
echo "package: name='com.lyynote.app' versionCode='1097' versionName='0.1.99' compileSdkVersion='35'"
echo "sdkVersion:'24'"
${nativeCodeLine ? `echo "${nativeCodeLine}"` : ""}
`,
  );
  writeFileSync(
    apksigner,
    `#!/usr/bin/env bash
echo "Verifies"
echo "Verified using v1 scheme (JAR signing): true"
echo "Verified using v2 scheme (APK Signature Scheme v2): true"
`,
  );
  chmodSync(aapt, 0o755);
  chmodSync(apksigner, 0o755);
  return join(dir, "sdk");
}

function runCommand(cmd, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("global verify-and-publish-android-apk.sh forwards real version_code, normalized arm64 arch, and min-version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "webclx-global-verify-"));
  const sdkDir = createMockSdk(dir, "native-code: 'arm64-v8a'");
  const apkPath = join(dir, "lyyNote.apk");
  const tokenPath = join(dir, "token");
  const apkBytes = Buffer.from("global-apk-fixture");
  const sha256 = createHash("sha256").update(apkBytes).digest("hex");
  writeFileSync(apkPath, apkBytes);
  writeFileSync(tokenPath, `${"0123456789abcdef".repeat(4)}\n`);

  const requests = [];
  let manifestOverride = null;
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/artifacts/publish") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw);
        requests.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "901",
          project: body.project,
          name: body.name,
          sha256,
          size: apkBytes.length,
          download_url: `/api/artifacts/download/901/${body.name}`,
          version_code: body.version_code,
          arch: body.arch,
          minimum_supported_version: body.minimum_supported_version,
        }));
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/artifacts/update/android/lyyNote") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(manifestOverride ?? {
        version: "0.1.99",
        version_code: 1097,
        minimum_supported_version: "0.1.0",
        arch: "arm64",
        release_notes: "修复回收站校验与局域网更新探测",
        file: "lyyNote-0.1.99.apk",
        sha256,
        size: apkBytes.length,
        download_url: "/api/artifacts/download/901/lyyNote-0.1.99.apk",
      }));
      return;
    }
    res.writeHead(404).end();
  });

  const baseUrl = await listen(server);
  try {
    const ok = await runCommand("bash", [
      globalVerifyAndPublish,
      "--artifact", apkPath,
      "--project", "lyyNote",
      "--min-version", "0.1.0",
      "--note", "修复回收站校验与局域网更新探测",
      "--base-url", baseUrl,
    ], {
      ANDROID_HOME: sdkDir,
      WEBCLX_LOCAL_TOKEN_FILE: tokenPath,
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].version_code, 1097);
    assert.equal(requests[0].arch, "arm64");
    assert.equal(requests[0].minimum_supported_version, "0.1.0");
    assert.equal(requests[0].note, "修复回收站校验与局域网更新探测");

    // Multi-ABI native-code must normalize to universal
    const multiSdkDir = createMockSdk(join(dir, "multi"), "native-code: 'armeabi-v7a' 'arm64-v8a'");
    manifestOverride = {
      version: "0.1.99",
      version_code: 1097,
      minimum_supported_version: "0.1.0",
      arch: "universal",
      file: "lyyNote-0.1.99.apk",
      sha256,
      size: apkBytes.length,
      download_url: "/api/artifacts/download/901/lyyNote-0.1.99.apk",
    };
    const multiOk = await runCommand("bash", [
      globalVerifyAndPublish,
      "--artifact", apkPath,
      "--project", "lyyNote",
      "--min-version", "0.1.0",
      "--base-url", baseUrl,
    ], {
      ANDROID_HOME: multiSdkDir,
      WEBCLX_LOCAL_TOKEN_FILE: tokenPath,
    });
    assert.equal(multiOk.status, 0, multiOk.stderr);
    assert.equal(requests[1].arch, "universal");

    // Manifest mismatch must fail verification
    manifestOverride = {
      version: "0.1.99",
      version_code: 1099,
      minimum_supported_version: "1.7.16",
      arch: "universal",
      file: "lyyNote-0.1.99.apk",
      sha256,
      size: apkBytes.length,
      download_url: "/api/artifacts/download/901/lyyNote-0.1.99.apk",
    };
    const mismatch = await runCommand("bash", [
      globalVerifyAndPublish,
      "--artifact", apkPath,
      "--project", "lyyNote",
      "--min-version", "0.1.0",
      "--base-url", baseUrl,
    ], {
      ANDROID_HOME: sdkDir,
      WEBCLX_LOCAL_TOKEN_FILE: tokenPath,
    });
    assert.notEqual(mismatch.status, 0, "mismatched manifest metadata must fail");
    assert.match(mismatch.stderr, /version_code/);

    // Release-notes-only mismatch must fail on both global and repo publish-artifact.sh
    manifestOverride = {
      version: "0.1.99",
      version_code: 1097,
      minimum_supported_version: "0.1.0",
      arch: "arm64",
      release_notes: "Android 0.1.99 release",
      file: "lyyNote-0.1.99.apk",
      sha256,
      size: apkBytes.length,
      download_url: "/api/artifacts/download/901/lyyNote-0.1.99.apk",
    };
    for (const scriptPath of [globalPublisher, publisher]) {
      const noteMismatch = await runCommand("bash", [
        scriptPath,
        "--base-url", baseUrl,
        "--project", "lyyNote",
        "--path", apkPath,
        "--version", "0.1.99",
        "--version-code", "1097",
        "--arch", "arm64",
        "--min-version", "0.1.0",
        "--note", "期望中文说明",
      ], {
        WEBCLX_LOCAL_TOKEN_FILE: tokenPath,
      });
      assert.notEqual(noteMismatch.status, 0, `${scriptPath} must reject mismatched release_notes`);
      assert.match(noteMismatch.stderr, /release_notes/);
    }

    // Invalid --version-code 0 must be rejected before HTTP calls
    const invalidCode = await runCommand("bash", [
      globalPublisher,
      "--base-url", baseUrl,
      "--project", "lyyNote",
      "--path", apkPath,
      "--version", "0.1.99",
      "--version-code", "0",
    ], {
      WEBCLX_LOCAL_TOKEN_FILE: tokenPath,
    });
    assert.notEqual(invalidCode.status, 0, "--version-code 0 must be rejected");
    assert.match(invalidCode.stderr, /positive integer/);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
