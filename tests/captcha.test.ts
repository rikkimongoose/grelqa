import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hash } from "@node-rs/argon2";
import { users } from "../src/db/schema";
import { openDatabase } from "../src/db/connection";
import { smartCaptchaConfig, trustedClientIp } from "../src/auth/captcha-settings";
import { verifySmartCaptcha } from "../src/auth/captcha";
import { authConfig } from "../src/auth/settings";

const config = {
  enabled: true, siteKey: "public-key", secretKey: "server-secret", allowedHosts: ["grelqa.test"],
  forgotThreshold: 1, resendThreshold: 1, clientIpHeader: "", validationUrl: "https://smartcaptcha.cloud.yandex.ru/validate",
};
const response = (value: unknown, status = 200) => new Response(typeof value === "string" ? value : JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const mock = (value: unknown, status = 200) => (async () => response(value, status)) as typeof fetch;

test("SmartCaptcha fail-closed проверяет ответ, host и формат запроса", async () => {
  assert.deepEqual(await verifySmartCaptcha("", config, undefined, mock({ status: "ok", host: "grelqa.test" })), { ok: false, kind: "required" });
  let sent = "";
  const success = await verifySmartCaptcha("single-use-token", config, "203.0.113.8", (async (_url, init) => {
    assert.equal(init?.method, "POST");
    assert.equal((init?.headers as Record<string, string>)["Content-Type"], "application/x-www-form-urlencoded");
    sent = String(init?.body);
    return response({ status: "ok", message: "", host: "GRELQA.TEST" });
  }) as typeof fetch);
  assert.deepEqual(success, { ok: true });
  assert.equal(new URLSearchParams(sent).get("secret"), "server-secret");
  assert.equal(new URLSearchParams(sent).get("token"), "single-use-token");
  assert.equal(new URLSearchParams(sent).get("ip"), "203.0.113.8");
  for (const value of [
    { status: "failed", message: "" },
    { status: "failed", message: "Invalid or expired Token." },
    { status: "ok", host: "" },
    { status: "ok", host: "attacker.test" },
  ]) assert.deepEqual(await verifySmartCaptcha("token", config, undefined, mock(value)), { ok: false, kind: "rejected" });
  assert.deepEqual(await verifySmartCaptcha("token", config, undefined, mock({ unexpected: true })), { ok: false, kind: "unavailable" });
  assert.deepEqual(await verifySmartCaptcha("token", config, undefined, mock("not-json")), { ok: false, kind: "unavailable" });
  assert.deepEqual(await verifySmartCaptcha("token", config, undefined, mock({ status: "ok", host: "grelqa.test" }, 502)), { ok: false, kind: "unavailable" });
  assert.deepEqual(await verifySmartCaptcha("token", config, undefined, (async () => { throw new Error("network"); }) as typeof fetch), { ok: false, kind: "unavailable" });
  assert.deepEqual(await verifySmartCaptcha("token", config, undefined, (async () => { throw new DOMException("timeout", "TimeoutError"); }) as typeof fetch), { ok: false, kind: "unavailable" });
  assert.deepEqual(await verifySmartCaptcha("token", { ...config, allowedHosts: ["localhost"] }, undefined, mock({ status: "ok", host: "localhost.evil.example" })), { ok: false, kind: "rejected" });
});

test("настройки обязательны в production, а IP берётся только из явно доверенного одиночного заголовка", () => {
  const original = { ...process.env };
  try {
    Object.assign(process.env, { NODE_ENV: "production" });
    delete process.env.SMARTCAPTCHA_ENABLED; delete process.env.NEXT_PUBLIC_SMARTCAPTCHA_SITE_KEY;
    delete process.env.SMARTCAPTCHA_SECRET_KEY; delete process.env.SMARTCAPTCHA_ALLOWED_HOSTS;
    assert.throws(() => smartCaptchaConfig(), /явно задайте SMARTCAPTCHA_ENABLED/);
    process.env.SMARTCAPTCHA_ENABLED = "true";
    assert.throws(() => smartCaptchaConfig(), /нужны/);
    Object.assign(process.env, {
      SMARTCAPTCHA_ENABLED: "true", NEXT_PUBLIC_SMARTCAPTCHA_SITE_KEY: "public", SMARTCAPTCHA_SECRET_KEY: "secret", SMARTCAPTCHA_ALLOWED_HOSTS: "grelqa.test",
      SESSION_SECRET: "captcha-settings-test-secret-at-least-thirty-two-characters", APP_URL: "https://grelqa.test", MAIL_MODE: "smtp",
      MAIL_FROM: "test@grelqa.test", SMTP_HOST: "127.0.0.1", SMTP_PORT: "9",
    });
    assert.equal(smartCaptchaConfig().enabled, true);
    for (const name of ["NEXT_PUBLIC_SMARTCAPTCHA_SITE_KEY", "SMARTCAPTCHA_SECRET_KEY", "SMARTCAPTCHA_ALLOWED_HOSTS"]) {
      const saved = process.env[name]; delete process.env[name]; assert.throws(() => smartCaptchaConfig(), /нужны/, `${name} обязателен`); process.env[name] = saved;
    }
    for (const invalid of ["https://grelqa.test", "*.grelqa.test", "grelqa.test/path", "user@grelqa.test", "grelqa.test invalid"]) {
      process.env.SMARTCAPTCHA_ALLOWED_HOSTS = invalid;
      assert.throws(() => smartCaptchaConfig(), /SMARTCAPTCHA_ALLOWED_HOSTS/, `${invalid} не является точным host`);
    }
    process.env.SMARTCAPTCHA_ALLOWED_HOSTS = "other.test";
    assert.throws(() => authConfig(), /host из APP_URL/, "домен APP_URL должен быть разрешён явно");
    process.env.SMARTCAPTCHA_ALLOWED_HOSTS = "grelqa.test,localhost";
    assert.deepEqual(authConfig().captcha.allowedHosts, ["grelqa.test", "localhost"], "localhost разрешается только явным значением");
    const request = new Request("https://grelqa.test", { headers: { "x-real-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.1, 198.51.100.2" } });
    assert.equal(trustedClientIp(request, ""), undefined);
    assert.equal(trustedClientIp(request, "x-real-ip"), "203.0.113.9");
    assert.equal(trustedClientIp(request, "x-forwarded-for"), undefined);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  }
});

test("прямой запрос не обходит капчу и успешная проверка не отменяет жёсткий лимит", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "grelqa-captcha-test-"));
  const originalEnv = { ...process.env };
  let connection: Awaited<ReturnType<typeof openDatabase>> | undefined;
  let server: ReturnType<typeof spawn> | undefined;
  const validationRequests: string[] = [];
  const validationServer = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8"); request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      validationRequests.push(body);
      const token = new URLSearchParams(body).get("token") || "";
      if (token === "http-500") { response.writeHead(500); response.end("failure"); return; }
      if (token === "invalid-json") { response.writeHead(200, { "Content-Type": "application/json" }); response.end("not-json"); return; }
      if (token === "timeout") { setTimeout(() => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify({ status: "ok", host: "grelqa.test" })); }, 6_000); return; }
      const result = token === "missing-host" ? { status: "ok", message: "" }
        : token === "evil-host" ? { status: "ok", message: "", host: "localhost.evil.example" }
        : token.startsWith("valid-") ? { status: "ok", message: "", host: "grelqa.test" }
        : { status: "failed", message: "Invalid or expired Token." };
      response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(result));
    });
  });
  try {
    validationServer.listen(0, "127.0.0.1"); await once(validationServer, "listening");
    const validationAddress = validationServer.address();
    assert.ok(validationAddress && typeof validationAddress === "object");
    const env = { ...process.env, NODE_ENV: "development" as const, DATABASE_URL: `file:${path.join(directory, "captcha.db")}`,
      SESSION_SECRET: "captcha-test-secret-with-at-least-thirty-two-characters", APP_URL: "https://grelqa.test",
      MAIL_MODE: "local", MAIL_DIRECTORY: path.join(directory, "mail"), SMARTCAPTCHA_ENABLED: "true",
      NEXT_PUBLIC_SMARTCAPTCHA_SITE_KEY: "public", SMARTCAPTCHA_SECRET_KEY: "acceptance-only-secret-value", SMARTCAPTCHA_ALLOWED_HOSTS: "grelqa.test",
      SMARTCAPTCHA_FORGOT_THRESHOLD: "1", SMARTCAPTCHA_RESEND_THRESHOLD: "1",
      SMARTCAPTCHA_TEST_VALIDATION_URL: `http://127.0.0.1:${validationAddress.port}/validate` };
    execFileSync(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], { env, stdio: "pipe" });
    connection = await openDatabase(env.DATABASE_URL);
    const existingPassword = "existing user password 123";
    await connection.db.insert(users).values({ id: "existing", email: "existing@example.test", passwordHash: await hash(existingPassword), createdAt: new Date() });
    server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", "0"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const base = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Сервер не запустился: ${output}`)), 30_000);
      const collect = (chunk: Buffer) => {
        output += chunk.toString();
        const url = output.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+)/)?.[1];
        if (url && output.includes("Ready")) { clearTimeout(timer); resolve(url); }
      };
      server!.stdout!.on("data", collect); server!.stderr!.on("data", collect);
      server!.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Сервер завершился: ${code} ${output}`)); });
    });
    const post = async (action: string, data: unknown) => {
      try { return await fetch(`${base}/api/account/${action}`, { method: "POST", headers: { Origin: env.APP_URL, "Content-Type": "application/json" }, body: JSON.stringify(data) }); }
      catch (error) { throw new Error(`HTTP test failed: ${String(error)}\n${output}`); }
    };
    const password = "a sufficiently long password";
    let result = await post("register", { email: "new@example.test", password, repeatPassword: password });
    assert.equal(result.status, 428); assert.equal((await result.json()).code, "captcha_required");
    result = await post("register", { email: "empty@example.test", password, repeatPassword: password, captchaToken: "" });
    assert.equal(result.status, 428); assert.equal((await result.json()).code, "captcha_required");
    result = await post("register", { email: "flags@example.test", password, repeatPassword: password, captchaPassed: true, captcha_required: false, SMARTCAPTCHA_ENABLED: false });
    assert.equal(result.status, 428); assert.equal((await result.json()).code, "captcha_required");
    result = await post("register", { email: "other@example.test", password, repeatPassword: password, captchaToken: "expired" });
    assert.equal(result.status, 400); assert.equal((await result.json()).code, "captcha_failed");
    for (const [token, status, code] of [
      ["missing-host", 400, "captcha_failed"], ["evil-host", 400, "captcha_failed"],
      ["http-500", 503, "captcha_unavailable"], ["invalid-json", 503, "captcha_unavailable"],
      ["timeout", 503, "captcha_unavailable"],
    ] as const) {
      result = await post("register", { email: `${token}@example.test`, password, repeatPassword: password, captchaToken: token });
      assert.equal(result.status, status); const payload = await result.json(); assert.equal(payload.code, code); assert.match(payload.message, /провер|недоступен/i);
      assert.doesNotMatch(JSON.stringify(payload), /acceptance-only-secret-value|SMARTCAPTCHA_SECRET_KEY/);
    }
    assert.equal((await connection.db.select().from(users)).length, 1, "при отказе аккаунт не создаётся");
    await assert.rejects(() => readdir(path.join(directory, "mail")), /ENOENT/, "при отказе письмо не создаётся даже локально");

    const statuses = [];
    for (let index = 0; index < 4; index++) statuses.push((await post("register", { email: "existing@example.test", password, repeatPassword: password, captchaToken: `valid-${index}` })).status);
    assert.deepEqual(statuses, [409, 409, 409, 429]);
    assert.ok(validationRequests.every((body) => new URLSearchParams(body).get("secret") === "acceptance-only-secret-value"));

    const waitForMailCount = async (expected: number) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try { const files = await readdir(path.join(directory, "mail")); if (files.length >= expected) return files; } catch {}
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail(`Не дождались ${expected} локальных тестовых писем.`);
    };
    const knownFirst = await post("forgot", { email: "existing@example.test" });
    const unknownFirst = await post("forgot", { email: "unknown@example.test" });
    assert.equal(knownFirst.status, unknownFirst.status); assert.deepEqual(await knownFirst.json(), await unknownFirst.json());
    await waitForMailCount(1);
    const knownChallenge = await post("forgot", { email: "existing@example.test" });
    const unknownChallenge = await post("forgot", { email: "unknown@example.test" });
    assert.equal(knownChallenge.status, 428); assert.equal(unknownChallenge.status, 428); assert.deepEqual(await knownChallenge.json(), await unknownChallenge.json());
    assert.equal((await post("forgot", { email: "existing@example.test", captchaToken: "expired" })).status, 400);
    assert.equal((await post("forgot", { email: "existing@example.test" })).status, 428, "после отказа капча остаётся обязательной");
    assert.equal((await post("forgot", { email: "existing@example.test", captchaToken: "valid-forgot-2" })).status, 200, "корректный повтор после отказа не исчерпан challenge-запросом");
    await waitForMailCount(2);
    assert.equal((await post("forgot", { email: "existing@example.test", captchaToken: "valid-forgot-3" })).status, 200);
    await waitForMailCount(3);
    const beforeHardForgot = validationRequests.length;
    assert.equal((await post("forgot", { email: "existing@example.test", captchaToken: "valid-forgot-4" })).status, 200, "восстановление сохраняет нераскрывающий ответ при hard limit");
    assert.equal(validationRequests.length, beforeHardForgot, "жёсткий лимит проверяется до внешнего сервиса");
    assert.equal((await readdir(path.join(directory, "mail"))).length, 3);

    const login = await post("login", { email: "existing@example.test", password: existingPassword });
    assert.equal(login.status, 200); const cookie = (login.headers.get("set-cookie") || "").split(";")[0]; assert.ok(cookie);
    const resend = (data: unknown) => fetch(`${base}/api/account/resend`, { method: "POST", headers: { Origin: env.APP_URL, "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(data) });
    assert.equal((await resend({})).status, 200); await waitForMailCount(4);
    assert.equal((await resend({})).status, 428);
    assert.equal((await resend({ captchaToken: "expired" })).status, 400);
    assert.equal((await resend({})).status, 428, "после отказа повторная отправка всё ещё требует капчу");
    assert.equal((await resend({ captchaToken: "valid-resend-2" })).status, 200); await waitForMailCount(5);
    assert.equal((await resend({ captchaToken: "valid-resend-3" })).status, 200); await waitForMailCount(6);
    const beforeHardResend = validationRequests.length;
    assert.equal((await resend({ captchaToken: "valid-resend-4" })).status, 429);
    assert.equal(validationRequests.length, beforeHardResend, "почтовый hard limit проверяется до SmartCaptcha");
    assert.equal((await readdir(path.join(directory, "mail"))).length, 6);

    const registerPage = await fetch(base + "/register");
    assert.match(registerPage.headers.get("content-security-policy") || "", /smartcaptcha\.cloud\.yandex\.ru/);
    assert.doesNotMatch(await registerPage.text(), /SMARTCAPTCHA_SECRET_KEY|server-secret/);
    const clientSources = (await Promise.all([readFile("src/components/auth-form.tsx", "utf8"), readFile("src/components/smart-captcha-field.tsx", "utf8")])).join("\n");
    assert.doesNotMatch(clientSources, /SMARTCAPTCHA_SECRET_KEY|server-secret/);
    assert.doesNotMatch(output, /acceptance-only-secret-value|SMARTCAPTCHA_SECRET_KEY/);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) { const exited = once(server, "exit"); server.kill("SIGTERM"); await exited; }
    await new Promise<void>((resolve) => validationServer.close(() => resolve()));
    connection?.client.close();
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await rm(directory, { recursive: true, force: true });
  }
});
