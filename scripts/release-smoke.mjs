import { _electron as electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const argument = (flag, fallback) => {
  const index = process.argv.indexOf(flag);
  return index < 0 ? fallback : process.argv[index + 1];
};
const executable = path.resolve(argument("--executable", path.join(root, "release/win-unpacked/Frame.exe")));
const requestedProfile = argument("--profile", null);
const live = process.argv.includes("--live");
const reuse = process.argv.includes("--reuse");
if (reuse && !requestedProfile) throw new Error("--reuse requires a named --profile.");
if (live && (requestedProfile || reuse)) throw new Error("Live checks require a fresh temporary profile.");
const profilesRoot = path.join(root, "release", "test-profiles");
const tempRoot = await realpath(os.tmpdir());
const profile = path.resolve(requestedProfile || await mkdtemp(path.join(tempRoot, "frame-release-")));
const reportFile = path.resolve(argument("--report", path.join(root, "release/release-validation.json")));
const report = { checkedAt: new Date().toISOString(), executable, mode: live ? "live network" : "offline fixtures", checks: {}, limitations: [] };
if (requestedProfile) {
  assert.equal(path.dirname(profile).toLowerCase(), profilesRoot.toLowerCase(), "Use a named profile directly inside release/test-profiles.");
  await mkdir(profilesRoot, { recursive: true });
  assert.equal((await realpath(profilesRoot)).toLowerCase(), profilesRoot.toLowerCase());
  if (!reuse) await mkdir(profile);
  assert.equal((await realpath(profile)).toLowerCase(), profile.toLowerCase());
}
await mkdir(path.dirname(reportFile), { recursive: true });
const source = path.join(profile, "Release fixture.webm");
const original = await readFile(path.join(root, "tests/fixtures/playback.webm"));
const digest = data => createHash("sha256").update(data).digest("hex");
if (!reuse) await writeFile(source, original);
const keyFile = path.join(profile, "youtube/api-key.enc");
async function copyEncryptedCredential() {
  const existingProfile = path.join(process.env.APPDATA || "", "Frame");
  try {
    const localState = JSON.parse(await readFile(path.join(existingProfile, "Local State"), "utf8"));
    const encryptedKey = localState.os_crypt?.encrypted_key;
    if (typeof encryptedKey === "string") {
      // SafeStorage needs the Windows-wrapped Chromium key in addition to the
      // ciphertext. Copy only that field and the encrypted credential file.
      const isolatedState = { os_crypt: { encrypted_key: encryptedKey } };
      await writeFile(path.join(profile, "Local State"), JSON.stringify(isolatedState), { flag: "wx" });
    }
    await mkdir(path.dirname(keyFile), { recursive: true });
    await copyFile(path.join(existingProfile, "youtube/api-key.enc"), keyFile);
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("Could not prepare the encrypted credential in the isolated test profile.");
  }
}
let application;
const errors = [];
async function launch() {
  const started = performance.now();
  application = await electron.launch({ executablePath: executable,
    args: [`--user-data-dir=${profile}`],
    env: { ...process.env, FRAME_YOUTUBE_API_KEY: live ? process.env.FRAME_YOUTUBE_API_KEY || "" : "" },
  });
  const page = await application.firstWindow();
  page.on("pageerror", error => errors.push(error.message));
  await page.getByRole("heading", { name: "Find your next favorite" }).waitFor();
  const info = await application.evaluate(({ app, screen }) => ({
    packaged: app.isPackaged, userData: app.getPath("userData"), name: app.getName(), version: app.getVersion(),
    electron: process.versions.electron, node: process.versions.node, displayScale: screen.getPrimaryDisplay().scaleFactor,
  }));
  assert.equal(info.packaged, true);
  assert.equal(info.userData.toLowerCase(), profile.toLowerCase());
  report.application = { ...info, userData: "isolated test profile" };
  report.startupMs = Math.round(performance.now() - started);
  (report.startupSamplesMs ||= []).push(report.startupMs);
  if (!live) await application.evaluate(({ session }) => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_details, callback) => callback({ cancel: true }));
  });
  await page.waitForFunction(async () => !(await window.frame.library.list({ search: "", sort: "newest", offset: 0 })).busy);
  return page;
}
async function nav(page, name) { await page.getByRole("button", { name, exact: true }).click(); }
async function close() { if (application) { await application.close(); application = null; } }
try {
  if (live && !process.env.FRAME_YOUTUBE_API_KEY) await copyEncryptedCredential();
  let page = await launch();
  const security = await application.evaluate(({ BrowserWindow }) => {
    const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
    return { sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, nodeIntegration: prefs.nodeIntegration, webSecurity: prefs.webSecurity };
  });
  assert.deepEqual(security, { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true });
  report.checks.isolation = security;
  if (!reuse) {
    await application.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, source);
    const imported = await page.evaluate(() => window.frame.library.importVideos());
    assert.equal(imported.added, 1); assert.equal(imported.failed, 0); assert.equal(imported.warnings, 0);
    await page.evaluate(() => window.frame.organization.updatePlayback({ speed: 1, volume: 0.2, muted: true, autoplay: false }));
  }
  const fixture = (await page.evaluate(() => window.frame.library.list({ search: "Release fixture", sort: "newest", offset: 0 }))).items[0];
  assert.ok(fixture && fixture.duration > 0 && fixture.thumbnail);
  if (!reuse) {
    await page.evaluate(async id => {
      const playlist = await window.frame.organization.create("Release validation");
      await window.frame.organization.add(playlist.id, { kind: "local", id });
      await window.frame.organization.saveLocalLater(id, true);
    }, fixture.id);
  }
  await nav(page, "Offline Library");
  await page.getByRole("button", { name: "Play Release fixture", exact: true }).click();
  await page.waitForFunction(() => { const video = document.querySelector("video"); return video && video.videoWidth > 0 && video.currentTime > 0.1; });
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await page.getByRole("slider", { name: "Seek video", exact: true }).evaluate(element => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(element, "6");
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect.poll(async () => (await page.evaluate(() => window.frame.playback.history(0))).items[0]?.position).toBeGreaterThan(5.9);
  report.checks.offlinePlayback = { decoded: true, thumbnails: true, seekCheckpoint: true };
  await nav(page, "Home");
  report.checks.zoomLayouts = [];
  for (const zoom of [1, 1.25, 1.5, 2]) {
    await application.evaluate(({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor), zoom);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    report.checks.zoomLayouts.push({ zoom, noHorizontalOverflow: true });
  }
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  if (!reuse) {
    await application.evaluate(({ app }, expectedProfile) => {
      if (app.getPath("userData").toLowerCase() !== expectedProfile.toLowerCase()) throw new Error("Refusing to seed a non-test profile");
      const require = process.mainModule.require.bind(process.mainModule);
      const { DatabaseSync } = require("node:sqlite"), { randomUUID } = require("node:crypto"), path = require("node:path");
      const db = new DatabaseSync(path.join(expectedProfile, "library/library.sqlite"));
      globalThis.releaseBenchmarkIds = [];
      db.exec("BEGIN");
      try {
        const insert = db.prepare("INSERT INTO videos(id,source,title,fileName,directory,size,duration,importedAt) VALUES(?,?,?,?,?,?,?,?)");
        for (let index = 0; index < 5000; index++) {
          const id = randomUUID(), fileName = `frame-benchmark-${index}.webm`;
          globalThis.releaseBenchmarkIds.push(id);
          insert.run(id, path.join(expectedProfile, fileName).toLowerCase(), `Benchmark fixture ${index}`, fileName, expectedProfile, 1024, 18, Date.now() + index);
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; } finally { db.close(); }
    }, profile);
    const benchmark = await page.evaluate(async () => {
      const times = [];
      for (let i = 0; i < 40; i++) {
        const start = performance.now();
        const result = await window.frame.library.list({ search: i % 2 ? "Benchmark fixture" : "", sort: i % 2 ? "title" : "newest", offset: 0 });
        if (result.items.length !== 48) throw new Error("Pagination exceeded or missed its bound");
        times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      return { syntheticRecords: 5000, samples: times.length, medianMs: times[20], p95Ms: times[38], maximumPageSize: 48 };
    });
    report.checks.libraryBenchmark = benchmark;
    assert.ok(benchmark.p95Ms < 2000, "Library query responsiveness regressed");
    await application.evaluate(({ app }) => {
      const require = process.mainModule.require.bind(process.mainModule), { DatabaseSync } = require("node:sqlite"), path = require("node:path");
      const db = new DatabaseSync(path.join(app.getPath("userData"), "library/library.sqlite"));
      db.exec("BEGIN");
      try { const remove = db.prepare("DELETE FROM videos WHERE id=?"); for (const id of globalThis.releaseBenchmarkIds) remove.run(id); db.exec("COMMIT"); }
      catch (error) { db.exec("ROLLBACK"); throw error; } finally { db.close(); }
    });
  }
  if (live) {
    const directory = path.join(profile, "downloads"); await mkdir(directory, { recursive: true });
    await application.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, directory);
    await page.evaluate(() => window.frame.organization.chooseDownloadDirectory());
    report.checks.liveCancelRetry = await page.evaluate(async () => {
      const downloads = window.frame.downloads;
      await downloads.add({ url: "https://developer.mozilla.org/shared-assets/videos/flower.mp4", authorized: true });
      const [job] = await downloads.list();
      await downloads.cancel(job.id);
      const [afterCancel] = await downloads.list();
      if (afterCancel.state !== "canceled") return { canceled: false, state: afterCancel.state };
      await downloads.retry(job.id);
      return { canceled: true, retried: true };
    });
    if (!report.checks.liveCancelRetry.canceled) report.limitations.push("The live request finished before cancellation could be observed.");
    await expect.poll(() => page.evaluate(async () => (await window.frame.downloads.list())[0]?.state), { timeout: 90000 }).toMatch(/^(completed|failed)$/);
    const jobs = await page.evaluate(() => window.frame.downloads.list());
    report.checks.liveDownload = jobs.map(({ state, received, total, host, error }) => ({ state, received, total, host, error }));
    const completed = jobs.find(job => job.state === "completed");
    if (completed) {
      const fileName = `${completed.id}.mp4`;
      const library = await page.evaluate(search => window.frame.library.list({ search, sort: "newest", offset: 0 }), fileName);
      assert.ok(library.items.some(item => item.fileName === fileName), "The completed download was not imported into the library");
      report.checks.liveDownloadImported = true;
    } else {
      report.limitations.push("The real direct-media download did not complete.");
    }
    const status = await page.evaluate(() => window.frame.youtube.status());
    report.checks.youtubeKey = status;
    if (status.configured) {
      const popular = await page.evaluate(() => window.frame.youtube.list({ query: "", region: "US" }));
      report.checks.youtubePopular = popular.ok ? { ok: true, results: popular.items.length } : { ok: false, code: popular.code };
      const search = await page.evaluate(() => window.frame.youtube.list({ query: "YouTube Developers IFrame API", region: "US" }));
      report.checks.youtubeSearch = search.ok ? { ok: true, results: search.items.length } : { ok: false, code: search.code };
      if (!popular.ok || !search.ok) report.limitations.push("Live YouTube discovery did not pass; see result codes.");
    } else report.limitations.push("Live API discovery requires a configured key.");
    await nav(page, "Watch Later");
    await page.getByRole("textbox", { name: "YouTube video link" }).fill("https://www.youtube.com/watch?v=M7lc1UVf-VE");
    await page.getByRole("button", { name: "Save link", exact: true }).click();
    await expect.poll(() => page.locator(".youtube-card").count()).toBeGreaterThan(0);
    await page.locator(".youtube-card").first().getByRole("button").first().click();
    await page.getByRole("button", { name: "Load official player", exact: true }).click();
    await page.waitForTimeout(12000);
    report.checks.livePlayer = { loadedDocument: await application.evaluate(({ webContents }) => webContents.getAllWebContents().some(contents => contents.getURL().startsWith("https://www.youtube-nocookie.com/embed/"))), visualPlaybackVerified: false };
    await page.screenshot({ path: path.join(path.dirname(reportFile), "release-live-player.png") });
    report.limitations.push("Official player document loading is not proof of playback, audio output, captions, or fullscreen; visual validation is separate.");
  } else if (!reuse) {
    const sentinel = path.join(profile, "test-credential.txt");
    await writeFile(sentinel, "synthetic-release-test-key-not-a-live-key");
    await application.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, sentinel);
    const status = await page.evaluate(() => window.frame.youtube.importKey());
    assert.equal(status.configured, true); assert.equal(status.source, "encrypted-file");
    await rm(sentinel);
    const encrypted = await readFile(keyFile); assert.equal(encrypted.includes(Buffer.from("synthetic-release-test-key")), false);
    report.checks.windowsKeyStorage = { encrypted: true, source: status.source };
  }
  assert.equal(digest(await readFile(source)), digest(original));
  await close();
  page = await launch();
  const after = await page.evaluate(async () => ({
    library: await window.frame.library.list({ search: "Release fixture", sort: "newest", offset: 0 }),
    playlists: await window.frame.organization.list(), localLater: await window.frame.organization.localLaterCount(),
    history: await window.frame.playback.history(0), key: await window.frame.youtube.status(),
  }));
  assert.equal(after.library.total, 1); assert.ok(after.playlists.some(item => item.name === "Release validation"));
  assert.equal(after.localLater, 1); assert.ok(after.history.items.some(item => item.video.id === fixture.id && item.position >= 5.9));
  if (!live || report.checks.youtubeKey?.configured) assert.equal(after.key.configured, true);
  report.checks.restartPersistence = { library: true, playlists: true, watchLater: true, resume: true, encryptedKey: after.key.configured };
  report.checks.originalPreserved = true;
  report.rendererErrors = errors; assert.deepEqual(errors, []);
  report.limitations.push("App zoom tests do not substitute for physical display scaling and audio-device testing.");
  report.passed = !live || (report.checks.liveDownloadImported && report.checks.youtubePopular?.ok === true && report.checks.youtubeSearch?.ok === true && report.checks.livePlayer.loadedDocument);
  report.releaseReady = false; // Physical/audio/player and signing review remain separate gates.
  if (!report.passed) process.exitCode = 1;
  console.log(JSON.stringify({ passed: report.passed, startupMs: report.startupMs, checks: report.checks, report: reportFile }, null, 2));
} catch (error) {
  report.passed = false;
  report.failure = String(error.message).replace(/https?:\/\/\S+/g, "[URL]");
  console.error("Release validation failed. See the sanitized report for details.");
  process.exitCode = 1;
} finally {
  try {
    await close();
    await writeFile(reportFile, JSON.stringify(report, null, 2));
  } finally {
    if (!requestedProfile) {
      const resolved = await realpath(profile);
      assert.equal(path.dirname(resolved).toLowerCase(), tempRoot.toLowerCase());
      assert.ok(path.basename(resolved).startsWith("frame-release-"));
      await rm(resolved, { recursive: true, force: true });
    }
  }
}
