import fs from "fs";
import path from "path";
import { normalizeCoverForUpload } from "../coverCompat.js";
import {
  readPageUrl,
  replyPublishFailure,
  replyPublishOutcome,
} from "./publishOutcome.js";
import {
  getCreativeStatementOption,
  resolveBlblCreativeStatementLabel,
} from "../../../shared/creativeStatement.js";
import {
  pollPageUntil,
  WAIT_SELECTOR_APPEAR_MS,
  WAIT_UPLOAD_PROCESSING_MS,
} from "./uploadTimeouts.js";
import {
  buildPlatformVideoTextDetailed,
  normalizeVideoTags,
} from "../../../shared/videoMetadata.js";
import {
  formatRuleAdjustmentsSummary,
  mergeRuleAdjustments,
} from "../../../shared/platformRules.js";
import * as coverCompat from "../coverCompat.js";

/** 赛博老司机默认分区。未传 blblCategory 时用这个。 */
export const BLBL_DEFAULT_CATEGORY = "人工智能";

/** 标题写入后读回不一致时，额外重试次数（不含第一次）。每次间隔见下。 */
export const BLBL_TITLE_EXTRA_RETRIES = 2;
export const BLBL_TITLE_RETRY_DELAY_MS = 1500;

/** 封面弹窗打开后，等空画布或截帧画布落定。 */
export const BLBL_COVER_DIALOG_SETTLE_MS = 1500;
/** 文件送进 4:3 画布后，固定等它吃进图片。不靠画布 toDataURL。 */
export const BLBL_COVER_UPLOAD_SETTLE_MS = 4000;
/** 「确认同步」层最长轮询。没有这层就直接等弹窗关闭。 */
export const BLBL_COVER_SYNC_TIMEOUT_MS = 10000;
export const BLBL_COVER_SYNC_INTERVAL_MS = 500;
/** 点完「完成」后，等主封面 backgroundImage 换成新的 url。 */
export const BLBL_COVER_CANVAS_TIMEOUT_MS = 15000;
export const BLBL_COVER_CANVAS_INTERVAL_MS = 1500;

/**
 * 2026-12-01 真机校准（member.bilibili.com/platform/upload/video/frame/，账号赛博老司机）。
 *
 * 分区：`.video-human-type .select-container > .select-controller > p.select-item-cont`
 *   显示当前分区，初始「请选择分区」。点 `.select-controller` 展开
 *   `div.drop-list-v2-container.human-type-list`，选项是
 *   `div.drop-list-v2-item[title="<分区名>"]`（内含 p.item-cont-main）。单级列表，
 *   「人工智能」「知识」等直接在列表里。上传后约 1 秒会自动选一个分区。
 * 标题：`.input-instance input[placeholder="请输入稿件标题"]`。
 *   上传/解析期间页面会把标题框改写成文件名（不带扩展名），所以必须等上传完成后再写。
 *
 * 2026-12-01 真机校准第 2 轮（封面弹窗）：
 * `.cover-editor.bcc-dialog__wrap` 里两块画布，外层 div 用 active / inactive 表示当前选中：
 *   `.cover-editor-panel-canvas > div` 第 1 块「首页推荐封面（4:3）」画布 `#editor_4_3`（默认 active）
 *   第 2 块「个人空间封面（16:9）」画布 `#editor_16_9`
 * 视频截帧未生成时，两块是 `.cover-editor-panel-canvas-empty.ratio_4_3 / .ratio_16_9`，
 * 各自带 input[type=file]。生成后变成画布，只剩 `.cover-upload input[type=file]`，
 * 上传进当前 active 的画布（实测进 4:3）。
 * 切到 4:3：对 `#editor_4_3` 依次 dispatch mousedown / mouseup / click（bubbles）。
 * element.click() 和 CDP 鼠标点击切不过去。
 * 主封面不是 img：`.cover-main .cover-img` 的 style.backgroundImage。
 * 未设置时只有 `.cover-empty` 和一个 data:image 加号图标。
 * 点「完成」后可能出现 `.sync-confirm-content`，同一 `.bcc-dialog` 里点「确认同步」，
 * 封面弹窗还在就再点一次「完成」。16:9 由这次同步把 4:3 上下裁出来。
 */
export const BLBL_SELECTORS = Object.freeze({
  videoFileInput: '.bcc-upload input[type="file"]',
  uploadSuccess: ".file-item-content-status .success",
  titleInput: '.input-instance input[placeholder="请输入稿件标题"]',
  categoryRoot: ".video-human-type",
  categoryController: ".video-human-type .select-container > .select-controller",
  categoryDisplay:
    ".video-human-type .select-container > .select-controller > p.select-item-cont",
  categoryList: "div.drop-list-v2-container.human-type-list",
  categoryItem: "div.drop-list-v2-item",
  statementTrigger: ".statement-content .bcc-select-input-wrap input",
  statementList: ".statement-content .bcc-select-list-wrap",
  descEditor: ".desc-container .ql-editor",
  tagInput: ".tag-container .input-instance input",
  coverEmpty: ".cover-empty",
  coverMain: ".cover-main",
  coverImg: ".cover-main .cover-img",
  coverDialog: ".cover-editor.bcc-dialog__wrap",
  coverEmpty43Input:
    '.cover-editor-panel-canvas-empty.ratio_4_3 input[type="file"]',
  coverUploadInput: '.cover-editor .cover-upload input[type="file"]',
  coverCanvas43: "#editor_4_3",
  coverSync: ".sync-confirm-content",
  coverSyncButton: "button.bcc-button--primary",
  coverSubmit: ".cover-editor-content-right-bottom .button.submit",
  coverActions: ".cover-editor-content-right-bottom",
  sliderHandle: ".vue-slider-dot-handle",
  submitAdd: ".submit-container .submit-add",
  submitDraft: ".submit-draft",
});

function buildBlblPageFn(source, callExpr, deps) {
  var prelude = "";
  if (deps && deps.length) {
    for (var i = 0; i < deps.length; i++) {
      prelude += "var " + deps[i].name + " = (" + deps[i].toString() + ");\n";
    }
  }
  return new Function("arg", prelude + "var fn = (" + source + ");\n" + callExpr);
}

export function blblCategoryFailureMessage(target, current) {
  return (
    "哔哩哔哩分区设置失败：目标=" +
    String(target == null ? "" : target) +
    "，当前=" +
    String(current == null ? "" : current)
  );
}

export function blblTitleRewrittenMessage(current) {
  return (
    "哔哩哔哩标题被页面改写（当前=" +
    String(current == null ? "" : current) +
    "），未点击发布"
  );
}

export function blblCoverFailureMessage(stage) {
  return "哔哩哔哩自定义封面设置失败（阶段=" + String(stage || "") + "）";
}

/**
 * 发布参数里的分区。data.blblCategory > publishOptions.blblCategory > 顶层 blblCategory > 默认「人工智能」。
 * 缺省（空串 / 未传）一律落到默认，不把空串当成目标分区。
 */
export function resolveBlblCategory(data) {
  const sources = [
    data && data.data && data.data.blblCategory,
    data && data.publishOptions && data.publishOptions.blblCategory,
    data && data.blblCategory,
  ];
  for (let i = 0; i < sources.length; i++) {
    const text = String(sources[i] == null ? "" : sources[i]).trim();
    if (text) return text;
  }
  return BLBL_DEFAULT_CATEGORY;
}

/** 页面把标题改回文件名时，用来识别的文件主干（无扩展名）。 */
export function resolveBlblFileStem(data) {
  const fp = data && (data.filePath || (data.data && data.data.filePath));
  if (fp) {
    const base = path.basename(String(fp));
    const ext = path.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    if (stem) return stem;
  }
  const named = data && data.data && data.data.textOtherName;
  return String(named == null ? "" : named).trim();
}

export function isBlblFilenameRewrite(current, fileStem) {
  const cur = String(current == null ? "" : current).trim();
  const stem = String(fileStem == null ? "" : fileStem).trim();
  if (!cur || !stem) return false;
  if (cur === stem) return true;
  const lower = cur.toLowerCase();
  const stemLower = stem.toLowerCase();
  const exts = [".mp4", ".mov", ".mkv", ".flv", ".webm", ".avi", ".m4v"];
  for (let i = 0; i < exts.length; i++) {
    if (lower === stemLower + exts[i]) return true;
  }
  return false;
}

/**
 * 读当前分区文字并去掉全部空白。必须自包含，上传流程会把它序列化进页面。
 * @param {ParentNode} doc
 */
export function readBlblCategoryInDocument(doc) {
  var root = doc && doc.querySelector ? doc : null;
  if (!root) return "";
  var label = root.querySelector(
    ".video-human-type .select-container > .select-controller > p.select-item-cont"
  );
  if (!label) return "";
  return String(label.textContent || "").replace(/\s+/g, "");
}

/**
 * 在已展开的分区列表里按 title 属性精确点选。必须自包含。
 * @param {ParentNode} doc
 * @param {string} category
 * @returns {{ clicked: boolean }}
 */
export function clickBlblCategoryInDocument(doc, category) {
  var root = doc && doc.querySelector ? doc : null;
  var target = String(category == null ? "" : category).trim();
  if (!root || !target) return { clicked: false };
  var list = root.querySelector("div.drop-list-v2-container.human-type-list");
  if (!list) list = root.querySelector(".human-type-list");
  if (!list || !list.querySelectorAll) return { clicked: false };
  var items = list.querySelectorAll("div.drop-list-v2-item");
  var n = items && typeof items.length === "number" ? items.length : 0;
  for (var i = 0; i < n; i++) {
    var el = items[i];
    var titleAttr = el && el.getAttribute ? el.getAttribute("title") : "";
    if (String(titleAttr || "") === target) {
      if (typeof el.click === "function") el.click();
      return { clicked: true };
    }
  }
  return { clicked: false };
}

async function readBlblCategory(page) {
  const fn = buildBlblPageFn(
    readBlblCategoryInDocument.toString(),
    "return fn(document);"
  );
  const current = await page.evaluate(fn);
  return String(current == null ? "" : current);
}

async function openBlblCategoryList(page) {
  await page.waitForSelector(BLBL_SELECTORS.categoryController, {
    timeout: WAIT_SELECTOR_APPEAR_MS,
  });
  const opened = await page.evaluate(() => {
    var list = document.querySelector(
      "div.drop-list-v2-container.human-type-list"
    );
    if (!list || typeof list.getBoundingClientRect !== "function") return false;
    var rect = list.getBoundingClientRect();
    return !!(rect && rect.width > 0 && rect.height > 0);
  });
  if (!opened) {
    await page.click(BLBL_SELECTORS.categoryController);
    await page.waitForSelector(BLBL_SELECTORS.categoryList, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
  }
}

/**
 * 展开分区列表，按 title 精确点选，读回 p.select-item-cont。
 * 读回不符或找不到该分区时重试 1 次，仍失败则抛错（不带 noRetry）。
 */
export async function applyBlblCategory(page, category) {
  const target = String(category == null ? "" : category).trim();
  const targetNorm = target.replace(/\s+/g, "");
  const clickFn = buildBlblPageFn(
    clickBlblCategoryInDocument.toString(),
    "return fn(document, arg);"
  );
  let current = "";
  let clicked = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    await openBlblCategoryList(page);
    const clickRes = await page.evaluate(clickFn, target);
    clicked = !!(clickRes && clickRes.clicked);
    await page.waitForTimeout(400);
    current = await readBlblCategory(page);
    if (clicked && current === targetNorm) {
      console.log("[blbl] 分区已设置:", current);
      return current;
    }
    console.warn(
      `[blbl] 分区未生效（第 ${attempt + 1} 次）：目标=${target}，当前=${current}，clicked=${clicked}`
    );
  }
  throw new Error(blblCategoryFailureMessage(target, current));
}

/** 发布前再读一次分区。不等则抛错，不再点发布。 */
export async function assertBlblCategoryFinal(page, category) {
  const target = String(category == null ? "" : category).trim();
  const current = await readBlblCategory(page);
  if (current !== target.replace(/\s+/g, "")) {
    throw new Error(blblCategoryFailureMessage(target, current));
  }
  return current;
}

async function readBlblTitle(page) {
  const selector = BLBL_SELECTORS.titleInput;
  const value = await page.evaluate((sel) => {
    var el = document.querySelector(sel);
    return el ? String(el.value || "") : "";
  }, selector);
  return String(value == null ? "" : value);
}

async function clearAndTypeBlblTitle(page, title) {
  const selector = BLBL_SELECTORS.titleInput;
  await page.waitForSelector(selector, { timeout: WAIT_SELECTOR_APPEAR_MS });
  const input = await page.$(selector);
  if (!input) {
    throw new Error(blblTitleRewrittenMessage("未找到标题框"));
  }
  await input.click({ clickCount: 3 });
  await page.keyboard.press("Backspace");
  await page.keyboard.type(String(title == null ? "" : title), { delay: 50 });
}

/**
 * 清空后输入标题，读回 input.value。不一致则间隔 1.5s 再试，额外重试 2 次。
 * 这里不抛错：发布前终检才是闸门。返回最后一次读回值。
 */
export async function ensureBlblTitle(page, title) {
  const expected = String(title == null ? "" : title);
  let last = "";
  const attempts = BLBL_TITLE_EXTRA_RETRIES + 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    await clearAndTypeBlblTitle(page, expected);
    last = await readBlblTitle(page);
    if (last === expected) {
      console.log("[blbl] 标题读回一致");
      return last;
    }
    console.warn(
      `[blbl] 标题读回不一致（第 ${attempt + 1} 次）：期望=${expected}，当前=${last}`
    );
    if (attempt < attempts - 1) {
      await page.waitForTimeout(BLBL_TITLE_RETRY_DELAY_MS);
    }
  }
  return last;
}

/**
 * 发布前再读标题。若被改回文件名则重填一次再读；仍不一致则抛错，调用方不得点击发布。
 */
export async function finalCheckBlblTitle(page, title, fileStem) {
  const expected = String(title == null ? "" : title);
  let current = await readBlblTitle(page);
  if (current === expected) return current;
  if (isBlblFilenameRewrite(current, fileStem)) {
    console.warn(`[blbl] 发布前标题被改回文件名「${current}」，重填一次`);
    await clearAndTypeBlblTitle(page, expected);
    current = await readBlblTitle(page);
  }
  if (current !== expected) {
    throw new Error(blblTitleRewrittenMessage(current));
  }
  return current;
}

async function waitForBlblAutoCover(page) {
  await pollPageUntil(
    page,
    () => {
      const main = document.querySelector(".cover-main");
      if (!main) return false;
      const empty = main.querySelector(".cover-empty");
      const img = main.querySelector(".cover-img");
      return !empty && !!img;
    },
    WAIT_UPLOAD_PROCESSING_MS,
    2000,
    "哔哩哔哩封面自动生成超时"
  );
}

export const BLBL_COVER_ENTRY_TIMEOUT_MS = 15000;
export const BLBL_COVER_DIALOG_OPEN_TIMEOUT_MS = 6000;
export const BLBL_COVER_DIALOG_OPEN_ATTEMPTS = 2;
export const BLBL_COVER_VERIFY_TIMEOUT_MS = 10000;
export const BLBL_COVER_TARGET_WIDTH = 1440;
export const BLBL_COVER_TARGET_HEIGHT = 1080;

const BLBL_PAGE_CLOSED_RE =
  /Target closed|Session closed|Connection closed|Browser has disconnected|Page crashed/i;

function isBlblPageClosedErr(err) {
  return Boolean(err && BLBL_PAGE_CLOSED_RE.test(String(err.message || err)));
}

/**
 * 为 B 站选择自定义封面：B 站首页推荐（4:3）+ 个人空间（16:9）均为横版封面，
 * 因此优先采用 horizontalCoverPath（4:3 横图），缺省回退 coverPath。
 */
export function pickBlblCoverPath(videoData = {}) {
  if (!videoData || typeof videoData !== "object") return "";
  const horizontal = String(
    videoData.horizontalCoverPath || videoData.coverPathH || ""
  ).trim();
  if (horizontal) return horizontal;
  return String(videoData.coverPath || "").trim();
}

/** 从 CSS background-image（如 url("https://archive.biliimg.com/...")）中提取 URL */
export function extractBlblCoverBgUrl(rawBg) {
  const s = String(rawBg || "").trim();
  if (!s || s === "none") return "";
  const match = s.match(/url\(\s*(['"]?)(.*?)\1\s*\)/i);
  return match && match[2] ? match[2].trim() : "";
}

export function findBlblCoverEntry(root = document) {
  return root.querySelector(".cover-empty");
}

/** 查找可打开 B 站封面制作弹窗的入口（兼容空封面 .cover-empty 与已有自动封面 .cover-img） */
export function findBlblCoverEditorTrigger(root = document) {
  return (
    root.querySelector(".cover-empty") ||
    root.querySelector(".cover-main .cover-img .edit-text") ||
    root.querySelector(".cover-main .cover-img") ||
    root.querySelector(".cover-main")
  );
}

/**
 * 主页面封面签名：`.cover-main .cover-img` 的 style.backgroundImage。
 * B 站主封面是背景图，不是 img src。未设置时没有 .cover-img，返回空串。
 * `none` 也视为空。必须自包含。
 */
export function readBlblMainCoverSignature(root) {
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return "";
  var img = doc.querySelector(".cover-main .cover-img");
  if (!img || !img.style) return "";
  var bg = img.style.backgroundImage;
  if (bg == null) return "";
  var text = String(bg).trim();
  if (!text || text === "none") return "";
  return text;
}

/** 弹窗是否仍打开。position:fixed 的对话框不能用 offsetParent 判断。必须自包含。 */
export function isBlblCoverDialogOpen(root) {
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return false;
  var dialog = doc.querySelector(".cover-editor.bcc-dialog__wrap");
  if (!dialog) return false;
  try {
    if (typeof getComputedStyle === "function") {
      var st = getComputedStyle(dialog);
      if (st && (st.display === "none" || st.visibility === "hidden")) return false;
    }
  } catch (e) {
    /* 样式读不到就看盒子 */
  }
  if (typeof dialog.getBoundingClientRect === "function") {
    var rect = dialog.getBoundingClientRect();
    return !!(rect && rect.width > 0 && rect.height > 0);
  }
  return true;
}

/**
 * 没给封面时的自动截帧：点空封面槽，滑块左移 10px，点完成。
 * 任何步骤失败都跳过，不阻断发布。
 */
async function handleBlblAutoCover(page) {
  try {
    const deadline = Date.now() + WAIT_SELECTOR_APPEAR_MS;
    let coverEntry = null;
    while (!coverEntry && Date.now() < deadline) {
      const handle = await page
        .evaluateHandle(findBlblCoverEntry)
        .catch(() => null);
      coverEntry = handle && handle.asElement ? handle.asElement() : null;
      if (!coverEntry) {
        if (handle && handle.dispose) await handle.dispose();
        await page.waitForTimeout(2000);
      }
    }
    if (!coverEntry) throw new Error("未找到哔哩哔哩封面设置入口");
    await coverEntry.click({ delay: 200 });
    if (coverEntry.dispose) await coverEntry.dispose();
    console.log("[blbl] 已点击封面设置入口");

    await page.waitForSelector(BLBL_SELECTORS.coverDialog, {
      visible: true,
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    await page.waitForTimeout(1000);

    const handle = await page.waitForSelector(BLBL_SELECTORS.sliderHandle, {
      visible: true,
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const box = await handle.boundingBox();
    if (box) {
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx - 10, cy, { steps: 5 });
      await page.mouse.up();
      console.log("[blbl] 滑块已往左滑 10px");
    }

    await page.waitForTimeout(500);

    const submitClicked = await page.evaluate(() => {
      var container = document.querySelector(".cover-editor") || document;
      var btns = container.querySelectorAll(".button.submit");
      for (var i = 0; i < btns.length; i++) {
        if (String(btns[i].textContent || "").indexOf("完成") !== -1) {
          btns[i].click();
          return true;
        }
      }
      return false;
    });
    if (submitClicked) {
      console.log("[blbl] 封面设置完成");
    } else {
      console.warn("[blbl] 未找到封面完成按钮，跳过");
    }

    await page.waitForTimeout(1000);
    await waitForBlblAutoCover(page);
  } catch (e) {
    console.warn("[blbl] 封面设置失败，跳过:", (e && e.message) || e);
  }
}

/**
 * 未设置封面时入口是 .cover-empty；已经有 .cover-img 时入口是它（里面是「封面设置」）。
 * 只判断，不点击。必须自包含。
 * @returns {"img"|"empty"|""}
 */
export function blblCoverOpenKind(root) {
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return "";
  if (doc.querySelector(".cover-main .cover-img")) return "img";
  if (doc.querySelector(".cover-empty")) return "empty";
  return "";
}

/**
 * 4:3 画布不是 active 时，对 #editor_4_3 依次派发冒泡的 mousedown / mouseup / click。
 * 页面不吃 element.click()，也不吃 CDP 鼠标点击。必须自包含。
 * 「inactive」不能当成「active」。
 * @returns {{ ok: boolean, switched: boolean, reason?: string }}
 */
export function ensureBlblCover43Active(root) {
  function tokensOf(el) {
    var raw = "";
    if (!el) return [];
    if (typeof el.className === "string") raw = el.className;
    else if (el.className && typeof el.className.baseVal === "string") {
      raw = el.className.baseVal;
    } else if (el.getAttribute) {
      var attr = el.getAttribute("class");
      raw = attr == null ? "" : String(attr);
    }
    if (!raw) return [];
    return String(raw).split(/\s+/);
  }
  function hasClass(el, name) {
    var tokens = tokensOf(el);
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] === name) return true;
    }
    return false;
  }
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return { ok: false, switched: false, reason: "no-doc" };
  var canvas = doc.querySelector("#editor_4_3");
  if (!canvas) return { ok: true, switched: false, reason: "no-canvas" };
  var host = canvas.parentElement;
  var found = null;
  while (host) {
    if (hasClass(host, "active") || hasClass(host, "inactive")) {
      found = host;
      break;
    }
    host = host.parentElement;
  }
  if (!found || (hasClass(found, "active") && !hasClass(found, "inactive"))) {
    return { ok: true, switched: false };
  }
  if (typeof canvas.dispatchEvent !== "function") {
    return { ok: false, switched: false, reason: "no-dispatch" };
  }
  canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  canvas.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  canvas.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  return { ok: true, switched: true };
}

/** `.sync-confirm-content` 是否真的出现在画面上。必须自包含。 */
export function isBlblSyncConfirmVisible(root) {
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return false;
  var node = doc.querySelector(".sync-confirm-content");
  if (!node) return false;
  try {
    if (typeof getComputedStyle === "function") {
      var st = getComputedStyle(node);
      if (st && (st.display === "none" || st.visibility === "hidden")) return false;
    }
  } catch (e) {
    /* 样式读不到就看盒子 */
  }
  if (typeof node.getBoundingClientRect === "function") {
    var rect = node.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  }
  return true;
}

/**
 * 点同步层所在 `.bcc-dialog` 里文字为「确认同步」的主按钮。必须自包含。
 * 不点弹窗外的同名按钮。
 */
export function clickBlblSyncConfirmInDocument(root) {
  function hasClass(el, name) {
    var raw = "";
    if (!el) return false;
    if (typeof el.className === "string") raw = el.className;
    else if (el.getAttribute) {
      var attr = el.getAttribute("class");
      raw = attr == null ? "" : String(attr);
    }
    var tokens = String(raw || "").split(/\s+/);
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] === name) return true;
    }
    return false;
  }
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return false;
  var content = doc.querySelector(".sync-confirm-content");
  if (!content) return false;
  var dialog = content;
  while (dialog && dialog !== doc) {
    if (hasClass(dialog, "bcc-dialog")) break;
    dialog = dialog.parentElement;
  }
  var scope =
    dialog && dialog !== doc && dialog.querySelectorAll
      ? dialog
      : content.parentElement && content.parentElement.querySelectorAll
      ? content.parentElement
      : null;
  if (!scope) return false;
  var btns = scope.querySelectorAll("button.bcc-button--primary");
  var n = btns && typeof btns.length === "number" ? btns.length : 0;
  for (var i = 0; i < n; i++) {
    var text = String((btns[i] && btns[i].textContent) || "").replace(/\s+/g, "");
    if (text.indexOf("确认同步") !== -1) {
      if (typeof btns[i].click === "function") btns[i].click();
      return true;
    }
  }
  return false;
}

/** 轮询用：弹窗、同步层、主封面签名。依赖同文件里的三个读取函数。 */
export function readBlblCoverApplyState(root) {
  return {
    dialogOpen: isBlblCoverDialogOpen(root),
    syncVisible: isBlblSyncConfirmVisible(root),
    signature: readBlblMainCoverSignature(root),
  };
}

async function openBlblCoverDialog(page) {
  const kindFn = buildBlblPageFn(
    blblCoverOpenKind.toString(),
    "return fn(document);"
  );
  const pauseMs = 1000;
  const rounds = Math.max(1, Math.round(WAIT_SELECTOR_APPEAR_MS / pauseMs));
  let clicked = "";
  for (let i = 0; i <= rounds; i++) {
    const kind = String((await page.evaluate(kindFn)) || "");
    if (kind === "img" || kind === "empty") {
      // 打开弹窗用真实点击。切 4:3 画布才必须 dispatch，见 ensureBlblCover43Active。
      await page.click(
        kind === "img" ? BLBL_SELECTORS.coverImg : BLBL_SELECTORS.coverEmpty,
        { delay: 200 }
      );
      clicked = kind;
      break;
    }
    if (i < rounds) await page.waitForTimeout(pauseMs);
  }
  if (!clicked) throw new Error("未找到哔哩哔哩封面设置入口");
  console.log("[blbl] 已点击封面入口", clicked);
  await page.waitForSelector(BLBL_SELECTORS.coverDialog, {
    visible: true,
    timeout: WAIT_SELECTOR_APPEAR_MS,
  });
  await page.waitForTimeout(BLBL_COVER_DIALOG_SETTLE_MS);
}

async function uploadBlblCoverFile(page, filePath) {
  const emptyInput = await page.$(BLBL_SELECTORS.coverEmpty43Input);
  if (emptyInput) {
    if (typeof emptyInput.uploadFile !== "function") {
      throw new Error("4:3 空画布上传框不可用");
    }
    console.log("[blbl] 截帧未生成，使用 4:3 空画布上传框");
    await emptyInput.uploadFile(filePath);
    return "empty43";
  }
  const ensured = await page.evaluate(
    buildBlblPageFn(ensureBlblCover43Active.toString(), "return fn(document);")
  );
  if (ensured && ensured.ok === false) {
    throw new Error(
      "无法切换到 4:3 画布" + (ensured.reason ? "：" + ensured.reason : "")
    );
  }
  console.log(
    "[blbl] 4:3 画布",
    ensured && ensured.switched ? "已切换" : "已是 active"
  );
  const input = await page.$(BLBL_SELECTORS.coverUploadInput);
  if (!input || typeof input.uploadFile !== "function") {
    throw new Error("未找到封面上传控件");
  }
  await input.uploadFile(filePath);
  return "upload";
}

async function clickBlblCoverSubmit(page) {
  return page.evaluate(() => {
    var root =
      document.querySelector(".cover-editor-content-right-bottom") ||
      document.querySelector(".cover-editor") ||
      document;
    var btns = root.querySelectorAll(".button.submit");
    for (var i = 0; i < btns.length; i++) {
      var text = String(btns[i].textContent || "").replace(/\s+/g, "");
      if (text.indexOf("完成") !== -1) {
        btns[i].click();
        return true;
      }
    }
    return false;
  });
}

async function confirmBlblCoverSync(page, setStage) {
  setStage("确认同步");
  const stateFn = buildBlblPageFn(
    readBlblCoverApplyState.toString(),
    "return fn(document);",
    [isBlblCoverDialogOpen, isBlblSyncConfirmVisible, readBlblMainCoverSignature]
  );
  const clickSyncFn = buildBlblPageFn(
    clickBlblSyncConfirmInDocument.toString(),
    "return fn(document);"
  );
  const rounds = Math.round(
    BLBL_COVER_SYNC_TIMEOUT_MS / BLBL_COVER_SYNC_INTERVAL_MS
  );
  for (let i = 0; i <= rounds; i++) {
    const state = (await page.evaluate(stateFn)) || {};
    if (state.syncVisible) {
      const ok = await page.evaluate(clickSyncFn);
      if (!ok) throw new Error("未找到确认同步按钮");
      console.log("[blbl] 已点击确认同步");
      const after = (await page.evaluate(stateFn)) || {};
      if (after.dialogOpen) {
        setStage("再次点击完成");
        const again = await clickBlblCoverSubmit(page);
        if (!again) throw new Error("同步后未找到封面完成按钮");
        console.log("[blbl] 同步后再次点击完成");
      }
      return;
    }
    if (!state.dialogOpen) {
      console.log("[blbl] 封面弹窗已关闭，无同步确认");
      return;
    }
    if (i < rounds) await page.waitForTimeout(BLBL_COVER_SYNC_INTERVAL_MS);
  }
  console.log("[blbl] 10s 内未出现同步确认，转入封面生效校验");
}

function blblMainCoverChanged(signature, beforeSig) {
  const sig = String(signature || "");
  return sig.toLowerCase().indexOf("url(") !== -1 && sig !== String(beforeSig || "");
}

async function waitForBlblCustomCoverApplied(page, beforeSig) {
  const stateFn = buildBlblPageFn(
    readBlblCoverApplyState.toString(),
    "return fn(document);",
    [isBlblCoverDialogOpen, isBlblSyncConfirmVisible, readBlblMainCoverSignature]
  );
  const rounds = Math.round(
    BLBL_COVER_CANVAS_TIMEOUT_MS / BLBL_COVER_CANVAS_INTERVAL_MS
  );
  let lastSig = "";
  for (let i = 0; i <= rounds; i++) {
    const state = (await page.evaluate(stateFn)) || {};
    lastSig = String(state.signature || "");
    if (!state.dialogOpen && blblMainCoverChanged(lastSig, beforeSig)) return lastSig;
    if (i < rounds) await page.waitForTimeout(BLBL_COVER_CANVAS_INTERVAL_MS);
  }
  throw new Error(
    "封面弹窗未关闭或主封面未变化，当前签名=" + (lastSig || "(空)")
  );
}

/**
 * 把一张已经准备好的 4:3 封面送进弹窗并确认主封面 backgroundImage 变了。
 * 任一步失败抛「哔哩哔哩自定义封面设置失败（阶段=…）」，调用方不得点发布。
 * @param {import("puppeteer-core").Page} page
 * @param {string} coverFile 1440×1080 封面路径
 */
export async function applyBlblCustomCover(page, coverFile) {
  let stage = "上传封面";
  try {
    const filePath = String(coverFile == null ? "" : coverFile).trim();
    if (!filePath) throw new Error("4:3 封面路径为空");

    stage = "记录封面签名";
    const beforeSig = String(
      (await page.evaluate(
        buildBlblPageFn(
          readBlblMainCoverSignature.toString(),
          "return fn(document);"
        )
      )) || ""
    );
    console.log("[blbl] 设置前主封面签名", beforeSig || "(空)");

    stage = "打开封面弹窗";
    await openBlblCoverDialog(page);

    stage = "上传封面";
    await uploadBlblCoverFile(page, filePath);

    stage = "等待画布更新";
    await page.waitForTimeout(BLBL_COVER_UPLOAD_SETTLE_MS);

    stage = "点击完成";
    const submitted = await clickBlblCoverSubmit(page);
    if (!submitted) throw new Error("未找到封面完成按钮");

    await confirmBlblCoverSync(page, (next) => {
      stage = next;
    });

    stage = "确认封面生效";
    const sig = await waitForBlblCustomCoverApplied(page, beforeSig);
    console.log("[blbl] 自定义封面已生效", sig);
    return sig;
  } catch (e) {
    console.error("[blbl] 自定义封面失败", stage, (e && e.message) || e);
    throw new Error(blblCoverFailureMessage(stage));
  }
}

/**
 * 有 coverPathH / coverPath：准备 1440×1080 的 4:3 图并上传。
 * 任一步失败抛确定性错误，不点发布。都没给：走原来的自动截帧，失败只打日志。
 *
 * 不再调用 coverCompat.resolveBlbl16x9Cover。1920×1080 会被 4:3 画布裁掉左右两侧，
 * 那个生成函数仍留在 coverCompat。16:9 个人空间封面由 B 站「确认同步」把 4:3
 * 上下各裁约 12.5%。激活 16:9 画布再上传 16:9 图时画布不变，这里不做。
 */
export async function handleBlblCover(page, data) {
  const coverPath = String(
    (data && data.data && data.data.coverPath) || ""
  ).trim();
  const coverPathH = String(
    (data && data.data && (data.data.horizontalCoverPath || data.data.coverPathH)) ||
      (data &&
        data.publishOptions &&
        (data.publishOptions.horizontalCoverPath || data.publishOptions.coverPathH)) ||
      ""
  ).trim();
  if (!coverPath && !coverPathH) {
    await handleBlblAutoCover(page);
    return;
  }

  // 有 coverPathH 用归一后的 1440×1080；只有竖封面时用竖图自动生成的 4:3。
  let stage = "生成4:3";
  try {
    const dual =
      typeof coverCompat.resolveDualCoversForUpload === "function"
        ? await coverCompat.resolveDualCoversForUpload({ coverPath, coverPathH })
        : null;
    const uploadPath = String((dual && dual.horizontalPath) || "").trim();
    if (!uploadPath) {
      throw new Error((dual && dual.horizontalGenWarning) || "生成 4:3 封面失败");
    }
    console.log(
      "[blbl] 使用 4:3 自定义封面",
      dual && dual.horizontalAutoGenerated ? "竖图自动生成" : "coverPathH",
      uploadPath
    );
    await applyBlblCustomCover(page, uploadPath);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (msg.indexOf("哔哩哔哩自定义封面设置失败（") === 0) throw e;
    console.error("[blbl] 自定义封面失败", stage, msg);
    throw new Error(blblCoverFailureMessage(stage));
  }
}

/**
 * B 站自定义封面上传（探针实证配方）：
 * 1. 将源图按 1440×1080（4:3，≥1200×900，jpg/png）归一（已是 1440×1080 jpg/png 免重编码透传）
 * 2. 点击 .cover-empty 或已有封面的 .cover-img .edit-text 打开 .cover-editor.bcc-dialog__wrap
 * 3. 勾选「双比例同步改动」让 4:3（首页推荐）与 16:9（个人空间）同步更新
 * 4. 直接向弹窗内 image file input（accept="image/png, image/jpeg"）注入封面文件
 * 5. 点击「完成」；若仍弹出 .videoup-confirm-modal（「确认同步」），点「确认同步」后再点「完成」
 * 6. 校验弹窗关闭且 .cover-main .cover-img 的 background-image URL 相对上传前变化
 *
 * 与抖音 / 快手 / 视频号口径一致：用户显式传入封面时，上传/校验失败抛错中止本次发布，不静默发成截帧。
 */
export async function uploadBlblCustomCover(page, coverPath, options = {}) {
  if (!coverPath || !fs.existsSync(coverPath)) {
    throw new Error(`封面文件不存在: ${coverPath}`);
  }
  const entryTimeoutMs =
    Number(options.entryTimeoutMs) > 0
      ? Number(options.entryTimeoutMs)
      : BLBL_COVER_ENTRY_TIMEOUT_MS;
  const dialogOpenTimeoutMs =
    Number(options.dialogOpenTimeoutMs) > 0
      ? Number(options.dialogOpenTimeoutMs)
      : BLBL_COVER_DIALOG_OPEN_TIMEOUT_MS;
  const openAttempts =
    Number(options.openAttempts) > 0
      ? Number(options.openAttempts)
      : BLBL_COVER_DIALOG_OPEN_ATTEMPTS;
  const verifyTimeoutMs =
    Number(options.verifyTimeoutMs) > 0
      ? Number(options.verifyTimeoutMs)
      : BLBL_COVER_VERIFY_TIMEOUT_MS;
  const pollIntervalMs =
    Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : 500;
  const settleWaitMs =
    Number(options.settleWaitMs) >= 0 ? Number(options.settleWaitMs) : 3000;
  const normalizeFn =
    typeof options.normalizeCover === "function"
      ? options.normalizeCover
      : normalizeCoverForUpload;

  const uploadPath = await normalizeFn(coverPath, {
    width: BLBL_COVER_TARGET_WIDTH,
    height: BLBL_COVER_TARGET_HEIGHT,
  });

  // 失焦标签输入框，避免联想下拉框或吸顶栏遮挡封面区域
  await page
    .evaluate(() => {
      if (
        document.activeElement &&
        typeof document.activeElement.blur === "function"
      ) {
        document.activeElement.blur();
      }
    })
    .catch(() => {});

  // 1. 等待封面槽位渲染（.cover-empty 或已有 .cover-img）
  const entryDeadline = Date.now() + entryTimeoutMs;
  let coverReady = false;
  while (Date.now() <= entryDeadline) {
    const ready = await page.evaluate(() => {
      const main = document.querySelector(".cover-main");
      if (!main) return false;
      return Boolean(
        main.querySelector(".cover-empty") || main.querySelector(".cover-img")
      );
    });
    if (ready) {
      coverReady = true;
      break;
    }
    if (Date.now() < entryDeadline) {
      await page.waitForTimeout(pollIntervalMs);
    } else {
      break;
    }
  }
  if (!coverReady) {
    throw new Error("未找到哔哩哔哩封面槽位（.cover-main）");
  }

  const bgBefore = extractBlblCoverBgUrl(
    await page.evaluate(() => {
      const img = document.querySelector(".cover-main .cover-img");
      if (!img) return "";
      return (
        img.style.backgroundImage || getComputedStyle(img).backgroundImage || ""
      );
    })
  );

  // 2. 打开「封面制作」弹窗（兼容空封面与已有自动封面）
  let dialogOpened = false;
  for (let attempt = 1; attempt <= openAttempts; attempt++) {
    const triggerHandle = await page.evaluateHandle(findBlblCoverEditorTrigger);
    const triggerEl = triggerHandle?.asElement() || null;
    if (!triggerEl) {
      await triggerHandle?.dispose().catch(() => {});
      break;
    }
    try {
      await triggerEl
        .evaluate((el) => {
          if (typeof el.scrollIntoView === "function") {
            el.scrollIntoView({ block: "center", inline: "center" });
          }
        })
        .catch(() => {});
      if (attempt === 1) {
        await triggerEl.click({ delay: 200 });
      } else {
        await triggerEl.evaluate((el) => el.click());
      }
    } finally {
      await triggerEl.dispose().catch(() => {});
    }
    console.log(
      attempt === 1
        ? "[blbl] 已点击封面编辑入口（准备上传自定义封面）"
        : `[blbl] 已重试点击封面编辑入口（第 ${attempt} 次）`
    );

    const openDeadline = Date.now() + dialogOpenTimeoutMs;
    while (Date.now() <= openDeadline) {
      const open = await page.evaluate(() => {
        const dlg = document.querySelector(".cover-editor.bcc-dialog__wrap");
        if (!dlg) return false;
        const r = dlg.getBoundingClientRect();
        const s = getComputedStyle(dlg);
        return (
          r.width > 0 &&
          r.height > 0 &&
          s.display !== "none" &&
          s.visibility !== "hidden"
        );
      });
      if (open) {
        dialogOpened = true;
        break;
      }
      if (Date.now() < openDeadline) {
        await page.waitForTimeout(Math.min(400, pollIntervalMs));
      } else {
        break;
      }
    }
    if (dialogOpened) break;
    if (attempt < openAttempts) {
      await page.waitForTimeout(Math.min(800, pollIntervalMs));
    }
  }
  if (!dialogOpened) {
    throw new Error(
      "未打开哔哩哔哩封面制作弹窗（.cover-editor.bcc-dialog__wrap）"
    );
  }
  await page.waitForTimeout(Math.min(1000, settleWaitMs));

  // 3. 优先勾选「双比例同步改动」，让 4:3（首页推荐）与 16:9（个人空间）同步套用自定义封面
  const syncToggled = await page
    .evaluate(() => {
      const dlg = document.querySelector(".cover-editor.bcc-dialog__wrap");
      if (!dlg) return false;
      const title =
        dlg.querySelector(".active .cover-editor-panel-canvas-title") ||
        dlg.querySelector(".cover-editor-panel-canvas-title");
      if (!title) return false;
      const cb = title.querySelector(
        ".bcc-checkbox, input[type='checkbox'], [class*='checkbox']"
      );
      if (!cb) return false;
      const innerInput =
        cb.tagName === "INPUT"
          ? cb
          : cb.querySelector && cb.querySelector("input[type='checkbox']");
      const cls = String(cb.className || "");
      const checked =
        Boolean(cb.checked) ||
        Boolean(innerInput && innerInput.checked) ||
        /checked/i.test(cls) ||
        cb.getAttribute("aria-checked") === "true" ||
        (/true/.test(title.textContent || "") &&
          !/false/.test(title.textContent || ""));
      if (!checked) {
        cb.click();
        return true;
      }
      return false;
    })
    .catch(() => false);
  if (syncToggled) {
    console.log("[blbl] 已勾选「双比例同步改动」（4:3 + 16:9）");
    await page.waitForTimeout(Math.min(400, settleWaitMs));
  }

  // 4. 直接向封面制作弹窗内的图片 file input 注入自定义封面（避免点击文本触发系统文件对话框）
  const inputHandle = await page.evaluateHandle(() => {
    const dlg =
      document.querySelector(".cover-editor.bcc-dialog__wrap") ||
      document.querySelector(".cover-editor");
    if (!dlg) return null;
    const inputs = Array.from(dlg.querySelectorAll('input[type="file"]'));
    return (
      inputs.find((i) => /image/.test(i.accept || "")) || inputs[0] || null
    );
  });
  const inputEl = inputHandle?.asElement() || null;
  if (!inputEl) {
    await inputHandle?.dispose().catch(() => {});
    throw new Error("哔哩哔哩封面制作弹窗内未找到图片上传 input");
  }
  try {
    await inputEl.uploadFile(path.resolve(uploadPath));
  } finally {
    await inputEl.dispose().catch(() => {});
  }
  console.log("[blbl] 自定义封面文件已注入上传区:", uploadPath);
  await page.waitForTimeout(settleWaitMs);

  // 5. 点击「完成」（若弹出「确认同步」二次确认框则点「确认同步」后再点一次「完成」）
  for (let step = 1; step <= 2; step++) {
    const clickedFinish = await page.evaluate(() => {
      const dlg =
        document.querySelector(".cover-editor.bcc-dialog__wrap") ||
        document.querySelector(".cover-editor");
      if (!dlg) return { closed: true, clicked: false };
      const r = dlg.getBoundingClientRect();
      const s = getComputedStyle(dlg);
      if (r.width <= 0 || r.height <= 0 || s.display === "none") {
        return { closed: true, clicked: false };
      }
      const btns = Array.from(dlg.querySelectorAll(".button.submit, button"));
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        if ((b.textContent || "").trim().includes("完成")) {
          b.click();
          return { closed: false, clicked: true };
        }
      }
      return { closed: false, clicked: false };
    });
    if (clickedFinish.closed) break;
    if (!clickedFinish.clicked) {
      throw new Error("哔哩哔哩封面制作弹窗内未找到「完成」按钮");
    }
    console.log(
      step === 1
        ? "[blbl] 封面制作弹窗已点「完成」"
        : "[blbl] 同步确认后已再次点击「完成」"
    );

    // 等待弹窗关闭或出现「确认同步」二次确认框
    const waitDeadline = Date.now() + Math.min(3500, verifyTimeoutMs);
    let syncModalConfirmed = false;
    let editorClosed = false;
    while (Date.now() <= waitDeadline) {
      const modalState = await page.evaluate(() => {
        const clean = (t) => String(t || "").replace(/\s+/g, "").trim();
        const dlg = document.querySelector(".cover-editor.bcc-dialog__wrap");
        const editorOpen = Boolean(
          dlg &&
            dlg.getBoundingClientRect().width > 0 &&
            getComputedStyle(dlg).display !== "none"
        );
        const modal = document.querySelector(".videoup-confirm-modal");
        const modalOpen = Boolean(
          modal &&
            modal.getBoundingClientRect().width > 0 &&
            getComputedStyle(modal).display !== "none"
        );
        let synced = false;
        if (modalOpen) {
          const btns = Array.from(
            modal.querySelectorAll("button, .bcc-button, [role='button']")
          );
          for (let i = 0; i < btns.length; i++) {
            const b = btns[i];
            if (clean(b.textContent) === "确认同步") {
              b.click();
              synced = true;
              break;
            }
          }
        }
        return { editorOpen, modalOpen, synced };
      });
      if (!modalState.editorOpen) {
        editorClosed = true;
        break;
      }
      if (modalState.synced) {
        syncModalConfirmed = true;
        console.log(
          "[blbl] 已点击「确认同步」（将 4:3 封面同步到 16:9 个人空间封面）"
        );
        await page.waitForTimeout(Math.min(1500, settleWaitMs));
        break;
      }
      if (Date.now() < waitDeadline) {
        await page.waitForTimeout(Math.min(400, pollIntervalMs));
      } else {
        break;
      }
    }
    if (editorClosed || !syncModalConfirmed) break;
  }

  // 6. 校验弹窗已关且 .cover-main .cover-img 背景图 URL 已变更为新封面
  const verifyDeadline = Date.now() + verifyTimeoutMs;
  let lastState = { editorOpen: true, bgUrl: "" };
  while (Date.now() <= verifyDeadline) {
    const rawState = await page.evaluate(() => {
      const dlg = document.querySelector(".cover-editor.bcc-dialog__wrap");
      const editorOpen = Boolean(
        dlg &&
          dlg.getBoundingClientRect().width > 0 &&
          getComputedStyle(dlg).display !== "none"
      );
      const img = document.querySelector(".cover-main .cover-img");
      const bg = img
        ? img.style.backgroundImage || getComputedStyle(img).backgroundImage || ""
        : "";
      return { editorOpen, bg };
    });
    const bgUrl = extractBlblCoverBgUrl(rawState.bg);
    lastState = { editorOpen: rawState.editorOpen, bgUrl };
    // 必须以 CDN 图落定才放行：blob:/data: 本地预览也可能是 bg 变化，
    // 若 CDN 上传异步失败，仅凭「变化」会误判成功（前瞻风险，#82 review）
    const cdn = /biliimg\.com|hdslb\.com/.test(bgUrl);
    if (!rawState.editorOpen && bgUrl && bgUrl !== bgBefore && cdn) {
      console.log(
        `[blbl] 自定义封面已设置并校验通过（bg变化=true, CDN=${cdn}, 弹窗已关=true）: ${bgUrl.slice(
          0,
          120
        )}`
      );
      return;
    }
    if (Date.now() < verifyDeadline) {
      await page.waitForTimeout(pollIntervalMs);
    } else {
      break;
    }
  }

  throw new Error(
    `哔哩哔哩自定义封面未生效（弹窗仍开=${lastState.editorOpen}, bg=${(
      lastState.bgUrl || ""
    ).slice(0, 120)}）`
  );
}

async function selectBlblCreativeStatement(page, data) {
  const value = data.data && data.data.creativeStatement;
  console.log("[blbl] creativeStatement 值 =", value);
  // 注意：「无标注」对应 B 站「内容无需标注」，也必须主动点选，不能跳过
  const opt = getCreativeStatementOption(value);
  const label = resolveBlblCreativeStatementLabel(value);
  console.log(
    "[blbl] 准备选择创作声明:",
    label,
    "optionalAuth=",
    !!opt.optionalAuth
  );

  const trigger = await page.$(BLBL_SELECTORS.statementTrigger);
  if (!trigger) {
    console.warn("未找到哔哩哔哩创作声明选择器，跳过");
    return;
  }
  await trigger.click({ delay: 200 });
  await page.waitForSelector(BLBL_SELECTORS.statementList, {
    visible: true,
    timeout: WAIT_SELECTOR_APPEAR_MS,
  });

  const picked = await page.evaluate(
    (text, isAuthOption) => {
      if (isAuthOption) {
        const auth = document.querySelector(
          ".statement-content .auth-content .option-text"
        );
        if (auth && auth.textContent.trim() === text) {
          auth.closest(".auth-content")?.click();
          return true;
        }
        return false;
      }
      const spans = document.querySelectorAll(
        ".statement-content li.bcc-option span"
      );
      for (const span of spans) {
        if (span.textContent.trim() === text) {
          span.closest("li.bcc-option")?.click();
          return true;
        }
      }
      return false;
    },
    label,
    !!opt.optionalAuth
  );

  if (!picked) {
    console.warn(`未找到哔哩哔哩创作声明选项: ${label}`);
  }
  await page.waitForTimeout(300);
}

async function fillBlblDescription(page, description) {
  const selector = BLBL_SELECTORS.descEditor;
  await page.waitForSelector(selector, { timeout: WAIT_SELECTOR_APPEAR_MS });
  const input = await page.$(selector);
  await input.click();
  // 清掉旧内容再输入：B 站投稿页同分区可能恢复上次简介，不清空会追加成双份
  await input
    .evaluate((el) => {
      el.focus();
      const sel = window.getSelection();
      if (sel && sel.selectAllChildren) {
        sel.selectAllChildren(el);
        if (document.execCommand) document.execCommand("delete");
      }
    })
    .catch(() => {});
  if (description) {
    await page.keyboard.type(description);
  }
}

async function fillBlblTags(page, data, text) {
  const tag = Array.isArray(text.tags)
    ? text.tags
    : normalizeVideoTags(data.data.tags ?? data.data.bq);
  const selector = BLBL_SELECTORS.tagInput;
  await page.waitForSelector(selector, { timeout: WAIT_SELECTOR_APPEAR_MS });
  const input = await page.$(selector);
  await input.focus();
  console.log(tag);
  for (let i = 0; i < tag.length; i++) {
    await page.keyboard.type(tag[i], { delay: 100 });
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    await input.focus();
  }
}

export default async function (page, data, window, event) {
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;
  const text = buildPlatformVideoTextDetailed("哔哩哔哩", data.data);
  const blblRuleAdjustments = mergeRuleAdjustments(
    data.ruleAdjustments || (data.data && data.data.ruleAdjustments),
    text.adjustments
  );
  const blblAdjSummary = formatRuleAdjustmentsSummary(blblRuleAdjustments);
  const category = resolveBlblCategory(data);
  const fileStem = resolveBlblFileStem(data);

  console.log(data);
  try {
    await page.waitForSelector(BLBL_SELECTORS.videoFileInput, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const uploadInputs = await page.$(BLBL_SELECTORS.videoFileInput);
    await uploadInputs.uploadFile(path.resolve(data.filePath));
  } catch (err) {
    console.error("文件上传失败:", err);
  }

  try {
    // 用 pollPageUntil 替代 waitForSelector，避免 puppeteer 默认 protocolTimeout
    // (约 180s) 把单次 Runtime.callFunctionOn 砍掉，导致弱网/大文件场景下假性超时。
    // 选择器与 BLBL_SELECTORS.uploadSuccess 一致；这里必须写成字面量，poll 函数会被序列化进页面。
    await pollPageUntil(
      page,
      () => !!document.querySelector(".file-item-content-status .success"),
      WAIT_UPLOAD_PROCESSING_MS,
      2000,
      "等待哔哩哔哩视频上传完成超时"
    );
  } catch (e) {
    console.warn("哔哩哔哩视频上传未完成，跳过后续步骤:", (e && e.message) || e);
  }

  try {
    // 上传/解析期间 B 站会改写标题并自动挑分区，所以分区和标题都放在上传完成之后。
    await applyBlblCategory(page, category);
    await ensureBlblTitle(page, text.title);

    try {
      await selectBlblCreativeStatement(page, data);
    } catch (e) {
      console.warn("哔哩哔哩创作声明选择未完成:", (e && e.message) || e);
    }
    try {
      await fillBlblTags(page, data, text);
    } catch (e) {
      console.error("❌ 输入标签失败", e);
    }
    try {
      await fillBlblDescription(page, text.description);
    } catch (e) {
      console.error("❌ 输入简介失败", e);
    }

    await handleBlblCover(page, data);

    await finalCheckBlblTitle(page, text.title, fileStem);
    await assertBlblCategoryFinal(page, category);
    await page.waitForTimeout(500);
    // 点击一下空白的区域
    await page.click("body", { delay: 200 });
    await page.waitForSelector(BLBL_SELECTORS.submitAdd, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    // 存到草稿
    await page.waitForSelector(BLBL_SELECTORS.submitDraft, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const urlBefore = readPageUrl(page);
    if (isDraftMode) {
      await page.click(BLBL_SELECTORS.submitDraft, { delay: 200 });
    } else {
      // 发布
      await page.click(BLBL_SELECTORS.submitAdd, { clickCount: 2, delay: 200 });
    }
    console.log(
      isDraftMode ? "✅ 哔哩哔哩视频已保存草稿" : "✅ 哔哩哔哩视频上传成功"
    );
    const blblBaseSuccessMsg = isDraftMode ? "保存草稿成功" : "上传成功";
    await replyPublishOutcome({
      page,
      data,
      window,
      event,
      urlBefore,
      isDraftMode,
      successMessage: blblAdjSummary
        ? `${blblBaseSuccessMsg}（规则调整：${blblAdjSummary}）`
        : blblBaseSuccessMsg,
      extraPayload:
        blblRuleAdjustments.length > 0
          ? {
              ruleAdjustments: blblRuleAdjustments,
              ruleAdjustmentsSummary: blblAdjSummary,
            }
          : {},
    });
  } catch (e) {
    if (isBlblPageClosedErr(e)) throw e;
    // 标题 / 分区 / 自定义封面失败发生在点击前：不带 noRetry，外层可以重试。
    // 点击发布之后的回执仍走原来的 replyPublishFailure（失败会截图）。
    const detail = (e && e.message) || String(e);
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: detail.length > 200 ? `${detail.slice(0, 200)}…` : detail,
      closeWindow: true,
    });
    console.error("❌ 发布失败", e);
  }
}
