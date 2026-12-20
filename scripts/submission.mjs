// Takes a submission made with the issue form (a .zip of a widget, theme or desk), unpacks it into
// the right folder and runs the market's own checks (lib.mjs) on it.
//   in a workflow:  ISSUE_BODY, ISSUE_AUTHOR, ISSUE_NUMBER, REPO_OWNER in the environment
//   on your PC:     node scripts/submission.mjs --zip my.zip --kind widget|theme|desk [--author <github-name>]
//   --out <dir>     where the comment and the pull request text go (default: a folder in the temp directory)
//   --fullwidget <folder>   FullWidget's source, for checking desks (or FULLWIDGET_SRC, or .fullwidget/)
// The zip and the issue text are untrusted: nothing in the zip is ever run or installed, it is only read
// and written as files. Writes <out>/comment.md (what the issue gets), <out>/pr-body.md, and (on GitHub)
// ok, kind, id and title to $GITHUB_OUTPUT. Exits 0 when the submission was handled, pass or fail.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import {
  ROOT, WIDGETS, THEMES, DESKS, LIMITS, THEME_LIMITS, DESK_LIMITS,
  checkWidget, checkTheme, checkDesk, parseJsonc,
} from "./lib.mjs";

export const MARKER = "<!-- fullwidget-submission -->";
const ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const MAX_ZIP = 30 * 1024 * 1024; // GitHub takes attachments up to 25 MB
// GitHub's own attachment hosts. Redirects may also land on the storage host GitHub serves them from.
const START_HOSTS = ["github.com", "user-images.githubusercontent.com", "objects.githubusercontent.com"];
const REDIRECT_HOSTS = [...START_HOSTS, "github-production-user-asset-6210df.s3.amazonaws.com"];

const KINDS = {
  widget: { zh: "組件", en: "widget", root: WIDGETS, dir: "widgets", manifest: "widget.json", bytes: LIMITS.bytes, files: LIMITS.files },
  theme: { zh: "主題", en: "theme", root: THEMES, dir: "themes", manifest: "theme.json", bytes: THEME_LIMITS.bytes, files: THEME_LIMITS.files },
  desk: { zh: "桌面方案", en: "desk", root: DESKS, dir: "desks", manifest: "desk.json", bytes: DESK_LIMITS.bytes, files: 10 },
};

/** A problem the submitter can fix: its text goes into the comment as it is. */
class Problem extends Error { }

// ── the issue ──

/** The form's answers: "### Heading" then the text under it. */
export function parseIssue(body) {
  const sections = {};
  const parts = String(body || "").replace(/\r\n/g, "\n").split(/^### +(.+?) *$/m);
  for (let i = 1; i < parts.length; i += 2) sections[parts[i].trim()] = parts[i + 1].trim();
  const find = (re) => { const k = Object.keys(sections).find((x) => re.test(x)); return k ? sections[k] : ""; };
  const none = (s) => (!s || /^_?no response_?$/i.test(s) ? "" : s);
  const kindText = none(find(/Kind/i));
  const kind = /desk|桌面/i.test(kindText) ? "desk" : /theme|主題/i.test(kindText) ? "theme" : /widget|組件/i.test(kindText) ? "widget" : null;
  return { kind, zip: none(find(/Zip/i)), description: none(find(/Description/i)), agreed: /\[x\]/i.test(find(/License/i)) };
}

/** The address of the attached zip in the form's text; an address that isn't GitHub's is refused. */
export function findZipLink(text) {
  const urls = [...String(text).matchAll(/https?:\/\/[^\s)\]>"'<]+/gi)].map((m) => m[0].replace(/[.,;]+$/, ""));
  if (!urls.length) throw new Problem("沒有找到壓縮檔。請把 .zip 拖進「壓縮檔」那一格，等它變成一條連結再送出。（.fwdesk 請先把副檔名改成 .zip）\nNo zip found. Drag the .zip into the \"Zip file\" box and wait until it turns into a link. (Rename a .fwdesk to .zip first.)");
  const zips = urls.filter((u) => { try { return /\.(zip|fwdesk)$/i.test(new URL(u).pathname); } catch { return false; } });
  const url = zips[0] || urls[0];
  if (!zips.length) throw new Problem(`這條連結不是 .zip 檔案：${url}\nThat link isn't a .zip file.`);
  assertHost(url, START_HOSTS);
  return url;
}

function assertHost(url, hosts) {
  let u;
  try { u = new URL(url); } catch { throw new Problem("連結看不懂 / the link is not an address"); }
  const ok = u.protocol === "https:" && hosts.includes(u.hostname) && (u.hostname !== "github.com" || u.pathname.startsWith("/user-attachments/"));
  if (!ok) throw new Problem(`只接受 GitHub 自己的附件連結（把檔案拖進輸入框，不要貼別處的連結）：${u.hostname}\nOnly GitHub's own attachment links are accepted (drag the file into the box, don't paste a link from elsewhere).`);
}

/** Downloads the zip: GitHub's hosts only, also after every redirect, at most MAX_ZIP bytes. */
export async function download(url) {
  let at = url;
  for (let hop = 0; hop < 5; hop++) {
    assertHost(at, hop ? REDIRECT_HOSTS : START_HOSTS);
    let res;
    try { res = await fetch(at, { redirect: "manual", signal: AbortSignal.timeout(60_000), headers: { "user-agent": "fullwidget-market-submission" } }); }
    catch (e) { throw new Problem(`下載不到壓縮檔：${e.message}\nCouldn't download the zip.`); }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { at = new URL(res.headers.get("location"), at).href; continue; }
    if (!res.ok) throw new Problem(`下載壓縮檔失敗（${res.status}）。請重新上傳再送出。\nDownloading the zip failed (${res.status}); upload it again.`);
    if (Number(res.headers.get("content-length")) > MAX_ZIP) throw new Problem("壓縮檔太大 / the zip is too large");
    const chunks = []; let size = 0;
    for await (const c of res.body) { size += c.length; if (size > MAX_ZIP) throw new Problem("壓縮檔太大 / the zip is too large"); chunks.push(c); }
    return Buffer.concat(chunks);
  }
  throw new Problem("連結轉了太多次 / too many redirects");
}

// ── the zip ──

/**
 * Reads a zip into [{ rel, data }] without writing anything. Refuses: encryption, zip64, links,
 * absolute and ".." paths, hidden files, more files or bytes than `limit` allows.
 * Leftovers of a Mac (__MACOSX/, ._x, .DS_Store) and of Windows (Thumbs.db) are dropped.
 */
export function readZip(buf, limit) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Problem("這不是正常的 zip 檔案，或者檔案壞了 / this isn't a zip file, or it is damaged");
  const count = buf.readUInt16LE(eocd + 10), cdSize = buf.readUInt32LE(eocd + 12), cdAt = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdAt === 0xffffffff) throw new Problem("不支援 zip64 / zip64 isn't supported");
  if (count > 2000) throw new Problem(`壓縮檔裏的檔案太多（${count} 個）/ too many files in the zip`);
  if (cdAt + cdSize > buf.length) throw new Problem("zip 檔案壞了 / the zip is damaged");

  const found = [];
  let p = cdAt, declared = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Problem("zip 檔案壞了 / the zip is damaged");
    const madeBy = buf.readUInt16LE(p + 4), flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const attr = buf.readUInt32LE(p + 38), at = buf.readUInt32LE(p + 42);
    const raw = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    const name = raw.replace(/\\/g, "/");
    if (name.endsWith("/")) continue; // a folder
    if (flags & 1) throw new Problem("壓縮檔有加密碼，請用沒有密碼的 zip / the zip is password-protected");
    if ((madeBy >> 8) === 3 && ((attr >>> 16) & 0xf000) === 0xa000) throw new Problem(`${raw}：不能用捷徑或符號連結 / links are not allowed`);
    if (name.includes("\0") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new Problem(`${raw}：檔案路徑不安全（絕對路徑）/ unsafe path`);
    const parts = name.split("/").filter((s) => s && s !== ".");
    if (parts.includes("..") || parts.some((s) => s.includes(":"))) throw new Problem(`${raw}：檔案路徑不安全（含 ..）/ unsafe path`);
    if (parts[0] === "__MACOSX" || /^(\._.*|\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(parts.at(-1))) continue;
    const hidden = parts.find((s) => s.startsWith(".") || s === "node_modules");
    if (hidden) throw new Problem(`${raw}：不能放隱藏的檔案或資料夾（${hidden}）/ hidden files and folders are not allowed`);
    if (method !== 0 && method !== 8) throw new Problem(`${raw}：不支援的壓縮方式 / unsupported compression`);
    declared += usize;
    if (declared > limit.bytes) throw new Problem(`解壓後太大（最多 ${(limit.bytes / 1048576).toFixed(0)} MB）/ too large once unpacked`);
    found.push({ raw, rel: parts.join("/"), method, csize, usize, at });
  }
  if (found.length > limit.files) throw new Problem(`檔案太多（${found.length} 個，最多 ${limit.files}）/ too many files`);

  const seen = new Set(), out = [];
  for (const f of found) {
    const key = f.rel.toLowerCase();
    if (seen.has(key)) throw new Problem(`${f.rel}：重複的檔案 / duplicate file`);
    seen.add(key);
    if (f.at + 30 > buf.length || buf.readUInt32LE(f.at) !== 0x04034b50) throw new Problem("zip 檔案壞了 / the zip is damaged");
    const start = f.at + 30 + buf.readUInt16LE(f.at + 26) + buf.readUInt16LE(f.at + 28);
    if (start + f.csize > buf.length) throw new Problem("zip 檔案壞了 / the zip is damaged");
    const body = buf.subarray(start, start + f.csize);
    let data;
    if (f.usize === 0) data = Buffer.alloc(0);
    else if (f.method === 0) data = Buffer.from(body);
    else {
      try { data = zlib.inflateRawSync(body, { maxOutputLength: f.usize }); }
      catch { throw new Problem(`${f.rel}：解壓失敗，或解壓後比聲明的大 / couldn't unpack, or bigger than it says`); }
    }
    if (data.length !== f.usize) throw new Problem(`${f.rel}：大小不對，壓縮檔可能壞了 / wrong size, the zip may be damaged`);
    out.push({ rel: f.rel, data });
  }
  // zipped as one folder (Explorer's "Send to → Compressed folder" does): the files are inside it
  const tops = new Set(out.map((f) => f.rel.split("/")[0]));
  if (out.length && tops.size === 1 && out.every((f) => f.rel.includes("/"))) for (const f of out) f.rel = f.rel.slice(f.rel.indexOf("/") + 1);
  return out;
}

// ── installing and checking ──

const nameOf = (v) => (v && typeof v === "object" ? v["zh-TW"] || v.en || v["zh-CN"] || Object.values(v)[0] : v);
const oneLine = (s, n = 80) => String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/@/g, "@\u200b").slice(0, n);

function whichKind(files) {
  return Object.entries(KINDS).filter(([, k]) => files.some((f) => f.rel === k.manifest)).map(([name]) => name);
}

/**
 * Unpacks `files` into the kind's folder, replacing what an update replaces, and checks it.
 * On a problem the folder is put back as it was. Returns { ok, id, report, ... }.
 */
export function install({ kind, files, author, owner, fullwidget }) {
  const k = KINDS[kind];
  const manifestFile = files.find((f) => f.rel === k.manifest);
  if (!manifestFile) {
    const other = whichKind(files).filter((x) => x !== kind);
    throw new Problem(`壓縮檔裏沒有 ${k.manifest}（要放在最外層）。` + (other.length ? `\n裏面有的是 ${KINDS[other[0]].manifest}，請把種類改成「${KINDS[other[0]].zh}」。` : "")
      + `\n${k.manifest} is missing from the top of the zip.` + (other.length ? ` It has a ${KINDS[other[0]].manifest}: change the kind to ${other[0]}.` : ""));
  }
  let manifest;
  try { manifest = parseJsonc(manifestFile.data.toString("utf8")); }
  catch (e) { throw new Problem(`${k.manifest} 格式有誤 / is not valid JSON: ${e.message}`); }
  const id = manifest && manifest.id;
  if (typeof id !== "string" || !ID.test(id))
    throw new Problem(`${k.manifest} 裏的 id「${oneLine(id)}」不合規則：小寫英文、數字和 . _ -，2–64 個字元，要寫成「你的GitHub帳號.名稱」。\nThe id in ${k.manifest} is missing or not valid: lowercase letters, digits and . _ -, like <github-name>.<name>.`);

  // whose it is: the id starts with the GitHub name of whoever submits it; the maintainer may submit anything
  const mine = author && `${author.toLowerCase()}.`;
  if (author && !(owner && author.toLowerCase() === owner.toLowerCase()) && !id.startsWith(mine))
    throw new Problem(`id「${id}」要以你的 GitHub 帳號開頭：\`${mine}\`。別人的${k.zh}不能用投稿表單改；要更新別人的作品，請先在 issue 裏和作者商量，由維護者處理。\n`
      + `The id \`${id}\` must start with your GitHub name: \`${mine}\`. Others' items can't be changed with this form; to update someone else's, talk to its author in an issue and a maintainer will handle it.`);

  const target = path.join(k.root, id);
  if (path.dirname(target) !== k.root) throw new Problem("id 不合規則 / bad id");
  let before = null, backup = null;
  if (fs.existsSync(target)) {
    try { before = parseJsonc(fs.readFileSync(path.join(target, k.manifest), "utf8")).version ?? null; } catch { /* a broken one: replace it */ }
    backup = fs.mkdtempSync(path.join(os.tmpdir(), "market-backup-"));
    fs.cpSync(target, path.join(backup, "x"), { recursive: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
  const restore = () => {
    fs.rmSync(target, { recursive: true, force: true });
    if (backup) fs.cpSync(path.join(backup, "x"), target, { recursive: true });
  };
  try {
    for (const f of files) {
      const to = path.resolve(target, f.rel);
      if (!to.startsWith(target + path.sep)) throw new Problem(`${f.rel}：檔案路徑不安全 / unsafe path`);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, f.data);
    }
    const check = kind === "widget" ? checkWidget(id, { published: before }) : kind === "theme" ? checkTheme(id, { published: before }) : checkDesk(id, { published: before, fullwidget });
    if (before && check.unchangedVersion) check.errors.push(`這是更新（市場上已有 ${before}），但 version 沒有提高，已安裝的人收不到更新 / this is an update but the version wasn't raised`);
    const ok = !check.errors.length;
    if (!ok) restore();
    else if (backup) fs.rmSync(backup, { recursive: true, force: true });
    return { ok, id, kind, before, check, report: render(kind, id, before, check) };
  } catch (e) { restore(); throw e; }
}

/** The check's findings as Markdown, in the same wording as the pull request check. */
function render(kind, id, before, r) {
  const k = KINDS[kind], m = r.manifest || r.desk || {};
  const version = m.version ?? "?";
  const what = before ? `更新 ${before} → ${version}` : `新${k.zh} v${version}`;
  const lines = [`### ${r.errors.length ? "❌" : "✅"} ${k.zh} \`${id}\` ${nameOf(m.name) ? `— ${oneLine(nameOf(m.name))}` : ""}`, "",
    `${what}；作者 ${oneLine(m.author) || "?"}；${r.files.length} 個檔案`];
  if (kind === "widget") {
    const perms = Array.isArray(m.permissions) && m.permissions.length ? m.permissions.map((p) => `\`${oneLine(p)}\``).join(" ") : "（不需要權限 / none）";
    lines.push("", `權限 / permissions: ${perms}`);
  }
  if (kind === "desk") lines.push("", `組件 / widgets: ${(r.widgetIds || []).map((w) => `\`${oneLine(w)}\``).join(" ") || "（沒有）"}`);
  lines.push("");
  for (const e of r.errors) lines.push(`- ❌ ${e}`);
  for (const w of r.warnings) lines.push(`- ${w.startsWith("⚠") ? "" : "ℹ️ "}${w}`);
  return lines.join("\n");
}

// ── main ──

function setOutput(out) {
  if (!process.env.GITHUB_OUTPUT) return;
  fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(out).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, " ")}\n`).join(""));
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const outDir = path.resolve(arg("--out") || path.join(os.tmpdir(), "market-submission"));
  fs.mkdirSync(outDir, { recursive: true });
  const fullwidget = arg("--fullwidget") ? path.resolve(arg("--fullwidget")) : process.env.FULLWIDGET_SRC ? path.resolve(process.env.FULLWIDGET_SRC)
    : fs.existsSync(path.join(ROOT, ".fullwidget", "widgets")) ? path.join(ROOT, ".fullwidget") : null;
  const author = arg("--author") || process.env.ISSUE_AUTHOR || "";
  const number = process.env.ISSUE_NUMBER || "";
  let form = null, result = null, problem = null, fixable = false;
  try {
    let kind, buf;
    if (arg("--zip")) {
      kind = arg("--kind");
      if (!KINDS[kind]) throw new Problem("--kind widget, theme or desk");
      buf = fs.readFileSync(arg("--zip"));
    } else {
      form = parseIssue(process.env.ISSUE_BODY);
      kind = form.kind;
      if (!kind) throw new Problem("請選擇投稿的種類（組件、主題或桌面方案）。\nPlease pick what you're submitting: a widget, a theme or a desk.");
      if (!form.agreed) throw new Problem("請勾選授權那一項：確認你有權發佈裏面的所有內容。\nPlease tick the licence box: you may publish everything in it.");
      buf = await download(findZipLink(form.zip));
    }
    result = install({ kind, files: readZip(buf, KINDS[kind]), author, owner: process.env.REPO_OWNER, fullwidget });
  } catch (e) {
    if (e instanceof Problem) { problem = e.message; fixable = true; }
    else { console.error(e); problem = "處理投稿時出了意外，已通知維護者。\nSomething went wrong while handling the submission; a maintainer will look."; }
  }

  const ok = !!(result && result.ok);
  const lines = [MARKER];
  if (problem) {
    lines.push("## ❌ 投稿還不能收 / This submission can't be accepted yet", "", problem.replace(/@/g, "@\u200b"));
    if (fixable) lines.push("", "修好後直接編輯這個 issue（重新上傳 zip），檢查會自動再跑一次。", "Fix it, then edit this issue (upload the zip again): the check runs again by itself.");
  } else {
    lines.push(ok ? "## ✅ 檢查通過 / Checks passed" : "## ❌ 有問題要修 / Some things to fix", "", result.report, "",
      ok ? "維護者會看過再合併。" : "把 zip 修好後，編輯這個 issue 重新上傳，檢查會自動再跑一次。",
      ok ? "A maintainer reviews it before it is merged." : "Fix them, then edit this issue and upload the zip again: the check runs again by itself.");
  }
  const comment = lines.join("\n");
  fs.writeFileSync(path.join(outDir, "comment.md"), comment + "\n");
  if (ok) {
    const description = form && form.description ? `\n\n**簡介 / Description**\n\n${form.description.slice(0, 2000).replace(/@/g, "@\u200b").replace(/^/gm, "> ")}` : "";
    const body = `由投稿表單自動建立 / Created from the submission form${number ? ` (#${number})` : ""}${author ? `，投稿人 / by ${author.replace(/@/g, "")}` : ""}。\n\n${result.report}${description}\n\n`
      + `${number ? `Closes #${number}\n\n` : ""}> 這個 pull request 由 GitHub Actions 開出，自動檢查已在投稿時跑過。/ Opened by GitHub Actions; the checks already ran on submission.`;
    fs.writeFileSync(path.join(outDir, "pr-body.md"), body + "\n");
  }
  console.log(comment);
  console.log(`\n→ ${outDir}`);
  setOutput({
    ok, outdir: outDir,
    kind: result ? result.kind : "", id: ok ? result.id : "",
    title: ok ? `${result.before ? "Update" : "Add"} ${result.kind} ${result.id}` : "",
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
