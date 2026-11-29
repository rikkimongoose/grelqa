import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { openDatabase } from "../src/db/connection";
import { users } from "../src/db/schema";

const fakeCaptchaScript = `(() => {
  let nextId = 0; let lastId = 0; const listeners = new Map();
  const emit = (id, event, value) => { for (const fn of listeners.get(id)?.get(event) || []) fn(value); };
  window.smartCaptcha = {
    render(container) {
      const id = ++nextId; lastId = id; listeners.set(id, new Map());
      const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Пройти тестовую капчу';
      button.addEventListener('click', () => emit(id, 'success', window.__testCaptchaToken || 'browser-rejected'));
      container.appendChild(button); return id;
    },
    destroy(id) { listeners.delete(id); }, reset() {}, execute() {}, executePromise: async () => '', showError() {}, getResponse: () => '', setTheme() {},
    subscribe(id, event, fn) { const events = listeners.get(id); if (!events.has(event)) events.set(event, []); events.get(event).push(fn); return () => {}; }
  };
  window.__expireTestCaptcha = () => emit(lastId, 'token-expired');
  window.__onSmartCaptchaReady();
})();`;

test("SmartCaptcha в браузере: отказ, истечение, повтор без reload, сохранение полей и один submit", { timeout: 180_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "grelqa-captcha-browser-"));
  const portHolder = createNetServer(); portHolder.listen(0, "127.0.0.1"); await once(portHolder, "listening");
  const port = (portHolder.address() as { port: number }).port; await new Promise<void>((resolve) => portHolder.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const validationTokens: string[] = [];
  const validator = createHttpServer((request, response) => {
    let body = ""; request.setEncoding("utf8"); request.on("data", (chunk) => { body += chunk; }); request.on("end", () => {
      const token = new URLSearchParams(body).get("token") || ""; validationTokens.push(token);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(token === "browser-valid" ? { status: "ok", message: "", host: `127.0.0.1:${port}` } : { status: "failed", message: "Invalid or expired Token." }));
    });
  });
  let server: ReturnType<typeof spawn> | undefined; let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const connection = await openDatabase(`file:${path.join(directory, "browser.db")}`);
  let output = "";
  try {
    validator.listen(0, "127.0.0.1"); await once(validator, "listening"); const address = validator.address(); assert.ok(address && typeof address === "object");
    const env = { ...process.env, NODE_ENV: "development" as const, DATABASE_URL: `file:${path.join(directory, "browser.db")}`, APP_URL: base,
      SESSION_SECRET: "captcha-browser-session-secret-at-least-thirty-two", MAIL_MODE: "local", MAIL_DIRECTORY: path.join(directory, "mail"),
      SMARTCAPTCHA_ENABLED: "true", NEXT_PUBLIC_SMARTCAPTCHA_SITE_KEY: "browser-public-key", SMARTCAPTCHA_SECRET_KEY: "browser-only-secret-value",
      SMARTCAPTCHA_ALLOWED_HOSTS: `127.0.0.1:${port}`, SMARTCAPTCHA_TEST_VALIDATION_URL: `http://127.0.0.1:${address.port}/validate` };
    execFileSync(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], { env, stdio: "pipe" });
    server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], { env, stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(output)), 45_000); const collect = (chunk: Buffer) => { output += chunk; if (output.includes("Ready")) { clearTimeout(timer); resolve(); } };
      server!.stdout!.on("data", collect); server!.stderr!.on("data", collect); server!.once("error", reject); server!.once("exit", () => { clearTimeout(timer); reject(new Error(output)); });
    });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage(); page.setDefaultTimeout(15_000);
    await page.route("https://smartcaptcha.cloud.yandex.ru/captcha.js**", (route) => route.fulfill({ status: 200, contentType: "application/javascript", body: fakeCaptchaScript }));
    await page.goto(base + "/register");
    const email = page.getByLabel("Email", { exact: true }); const password = page.getByLabel("Пароль", { exact: true }); const repeated = page.getByLabel("Повторите пароль", { exact: true });
    await email.fill("browser-captcha@example.test"); await password.fill("browser captcha password 123"); await repeated.fill("browser captcha password 123");
    await page.getByRole("button", { name: "Пройти тестовую капчу" }).click(); await page.getByRole("button", { name: "Зарегистрироваться" }).click();
    await page.getByText(/Проверка не пройдена/).waitFor();
    assert.equal(await email.inputValue(), "browser-captcha@example.test"); assert.equal(await password.inputValue(), "browser captcha password 123");
    assert.equal((await connection.db.select().from(users)).length, 0); await assert.rejects(() => readdir(path.join(directory, "mail")), /ENOENT/);

    await page.evaluate(() => { (window as typeof window & { __testCaptchaToken?: string }).__testCaptchaToken = "browser-expiring"; });
    const captchaBeforeExpiry = page.getByRole("button", { name: "Пройти тестовую капчу" }); await captchaBeforeExpiry.click();
    await page.evaluate(() => (window as typeof window & { __expireTestCaptcha?: () => void }).__expireTestCaptcha?.());
    await page.getByText(/Срок проверки истёк/).waitFor(); assert.equal(await page.getByRole("button", { name: "Зарегистрироваться" }).isDisabled(), true);
    assert.equal(await email.inputValue(), "browser-captcha@example.test");

    await page.evaluate(() => { (window as typeof window & { __testCaptchaToken?: string }).__testCaptchaToken = "browser-valid"; });
    await page.getByRole("button", { name: "Пройти тестовую капчу" }).waitFor(); await page.waitForTimeout(50);
    await page.getByRole("button", { name: "Пройти тестовую капчу" }).click();
    assert.equal(await page.getByRole("button", { name: "Зарегистрироваться" }).isEnabled(), true);
    await page.locator("form.auth-form").evaluate((form: HTMLFormElement) => { form.requestSubmit(); form.requestSubmit(); });
    try { await page.waitForURL(base + "/registration-status"); }
    catch (error) {
      const pageText = await page.locator("main").innerText({ timeout: 500 }).catch(() => "<page unavailable>");
      throw new Error(`${String(error)}; tokens=${JSON.stringify(validationTokens)}; page=${pageText.slice(0, 1000)}; server=${output.slice(-2000)}`);
    }
    assert.deepEqual(validationTokens, ["browser-rejected", "browser-valid"], "два синхронных submit не создали второй запрос");
    assert.equal((await connection.db.select().from(users)).length, 1); assert.equal((await readdir(path.join(directory, "mail"))).length, 1);
    assert.doesNotMatch(output, /browser-only-secret-value|SMARTCAPTCHA_SECRET_KEY/);
  } finally {
    await browser?.close(); if (server && server.exitCode === null && server.signalCode === null) { const exit = once(server, "exit"); server.kill("SIGTERM"); await exit; }
    await new Promise<void>((resolve) => validator.close(() => resolve())); connection.client.close(); await rm(directory, { recursive: true, force: true });
  }
});
