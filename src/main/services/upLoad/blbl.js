import path from "path";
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

/** 封面弹窗里等裁剪画布/预览变化，以及完成后等主页面封面槽更新。 */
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
 * 封面弹窗 `.cover-editor.bcc-dialog__wrap`：
 *   上传入口 `.cover-editor .cover-editor-panel-select .bcc-upload.cover-upload input[type="file"][accept="image/png, image/jpeg"]`
 *   完成 `.cover-editor-content-right-bottom .button.submit`（文字「完成」）
 *   取消同容器 `.button`（文字「取消」）
 *   设置完成后主页面 `.cover-main` 内 `.cover-img` 出现、`.cover-empty` 消失。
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
  coverFileInput:
    '.cover-editor .cover-editor-panel-select .bcc-upload.cover-upload input[type="file"][accept="image/png, image/jpeg"]',
  coverFileInputFallback: '.cover-editor input[type="file"]',
  coverSubmit: ".cover-editor-content-right-bottom .button.submit",
  coverActions: ".cover-editor-content-right-bottom",
  sliderHandle: ".vue-slider-dot-handle",
  submitAdd: ".submit-container .submit-add",
  submitDraft: ".submit-draft",
});

function buildBlblPageFn(source, callExpr) {
  return new Function("arg", "var fn = (" + source + ");\n" + callExpr);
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

export function findBlblCoverEntry(root = document) {
  return root.querySelector(".cover-empty");
}

/**
 * 封面槽已经有图时，在 .cover-main 上按文字找编辑入口。
 * 优先精确匹配「封面设置 / 更换封面 / 编辑封面 / 更换 / 编辑」。必须自包含。
 */
export function findBlblCoverEditEntry(root) {
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return null;
  var main = doc.querySelector(".cover-main");
  if (!main || !main.querySelectorAll) return null;
  var labels = ["封面设置", "更换封面", "编辑封面", "更换", "编辑"];
  var nodes = main.querySelectorAll("button, a, span, div, p");
  var n = nodes && typeof nodes.length === "number" ? nodes.length : 0;
  function norm(el) {
    return String((el && el.textContent) || "").replace(/\s+/g, "");
  }
  for (var a = 0; a < labels.length; a++) {
    for (var b = 0; b < n; b++) {
      if (norm(nodes[b]) === labels[a]) return nodes[b];
    }
  }
  return null;
}

/**
 * 弹窗内裁剪画布或预览的签名。必须自包含。轮询时只认 canvas / img / 背景变化。
 */
export function readBlblCoverDialogSignature(root) {
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return "";
  var dialog = doc.querySelector(".cover-editor.bcc-dialog__wrap");
  if (!dialog) return "";
  var sig = "dialog";
  var canvas = dialog.querySelector("canvas");
  if (canvas) {
    var w = canvas.width || 0;
    var h = canvas.height || 0;
    sig += "|canvas:" + w + "x" + h;
    try {
      if (typeof canvas.toDataURL === "function" && w > 0 && h > 0) {
        var url = canvas.toDataURL("image/png");
        sig += "|data:" + String(url || "").length + ":" + String(url || "").slice(-24);
      }
    } catch (e) {
      sig += "|data:err";
    }
  }
  var imgs = dialog.querySelectorAll("img");
  var imgN = imgs && typeof imgs.length === "number" ? imgs.length : 0;
  for (var i = 0; i < imgN; i++) {
    var img = imgs[i];
    var src = img && img.getAttribute ? img.getAttribute("src") || "" : "";
    var bg = img && img.style && img.style.backgroundImage ? img.style.backgroundImage : "";
    sig += "|img" + i + ":" + src + "|bg:" + bg;
  }
  return sig;
}

/** 主页面封面槽签名（src + 背景）。必须自包含。 */
export function readBlblMainCoverSignature(root) {
  var doc =
    root && root.querySelector
      ? root
      : typeof document !== "undefined"
      ? document
      : null;
  if (!doc || !doc.querySelector) return "";
  var img = doc.querySelector(".cover-main .cover-img");
  if (!img) return "";
  var src = "";
  if (img.getAttribute && img.getAttribute("src") != null) {
    src = String(img.getAttribute("src") || "");
  } else if (img.src) {
    src = String(img.src || "");
  }
  var bg = img.style && img.style.backgroundImage ? String(img.style.backgroundImage) : "";
  var parent = img.parentElement;
  var pbg =
    parent && parent.style && parent.style.backgroundImage
      ? String(parent.style.backgroundImage)
      : "";
  return src + "|" + bg + "|" + pbg;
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

async function openBlblCoverDialog(page) {
  const deadline = Date.now() + WAIT_SELECTOR_APPEAR_MS;
  while (Date.now() < deadline) {
    const emptyHandle = await page
      .evaluateHandle(findBlblCoverEntry)
      .catch(() => null);
    const emptyEl =
      emptyHandle && emptyHandle.asElement ? emptyHandle.asElement() : null;
    if (emptyEl) {
      await emptyEl.click({ delay: 200 });
      if (emptyEl.dispose) await emptyEl.dispose();
      console.log("[blbl] 已点击封面设置入口 .cover-empty");
      await page.waitForSelector(BLBL_SELECTORS.coverDialog, {
        visible: true,
        timeout: WAIT_SELECTOR_APPEAR_MS,
      });
      return;
    }
    if (emptyHandle && emptyHandle.dispose) await emptyHandle.dispose();

    const editHandle = await page
      .evaluateHandle(findBlblCoverEditEntry)
      .catch(() => null);
    const editEl =
      editHandle && editHandle.asElement ? editHandle.asElement() : null;
    if (editEl) {
      const label = await page
        .evaluate((el) => String((el && el.textContent) || "").trim(), editEl)
        .catch(() => "");
      console.log("[blbl] 封面槽已有图，点击编辑入口:", label || "(无文字)");
      await editEl.click({ delay: 200 });
      if (editEl.dispose) await editEl.dispose();
      await page.waitForSelector(BLBL_SELECTORS.coverDialog, {
        visible: true,
        timeout: WAIT_SELECTOR_APPEAR_MS,
      });
      return;
    }
    if (editHandle && editHandle.dispose) await editHandle.dispose();
    await page.waitForTimeout(1000);
  }
  throw new Error("未找到哔哩哔哩封面设置入口");
}

async function waitForBlblCoverCanvasChange(page, beforeSig) {
  const readFn = buildBlblPageFn(
    readBlblCoverDialogSignature.toString(),
    "return fn(document);"
  );
  const deadline = Date.now() + BLBL_COVER_CANVAS_TIMEOUT_MS;
  let last = String(beforeSig || "");
  while (Date.now() < deadline) {
    await page.waitForTimeout(BLBL_COVER_CANVAS_INTERVAL_MS);
    const sig = String((await page.evaluate(readFn)) || "");
    last = sig;
    if (sig && sig !== String(beforeSig || "")) return sig;
  }
  throw new Error("裁剪画布或预览在 15s 内没有变化，最后签名=" + last);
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

async function waitForBlblCustomCoverApplied(page, beforeSig) {
  const deadline = Date.now() + BLBL_COVER_CANVAS_TIMEOUT_MS;
  const openFn = buildBlblPageFn(
    isBlblCoverDialogOpen.toString(),
    "return fn(document);"
  );
  const sigFn = buildBlblPageFn(
    readBlblMainCoverSignature.toString(),
    "return fn(document);"
  );
  let lastSig = "";
  while (Date.now() < deadline) {
    const dialogOpen = await page.evaluate(openFn);
    const emptyGone = await page.evaluate(() => {
      var main = document.querySelector(".cover-main");
      if (!main) return false;
      return !main.querySelector(".cover-empty") && !!main.querySelector(".cover-img");
    });
    lastSig = String((await page.evaluate(sigFn)) || "");
    if (!dialogOpen && emptyGone && lastSig && lastSig !== String(beforeSig || "")) {
      return lastSig;
    }
    await page.waitForTimeout(BLBL_COVER_CANVAS_INTERVAL_MS);
  }
  throw new Error(
    "封面弹窗未关闭或主封面未变化，当前签名=" + (lastSig || "(空)")
  );
}

/**
 * 有 coverPathH / coverPath：生成 16:9 并上传。任一步失败抛确定性错误，不点发布。
 * 都没给：走原来的自动截帧，失败只打日志。
 */
async function handleBlblCover(page, data) {
  const coverPath = String(
    (data && data.data && data.data.coverPath) || ""
  ).trim();
  const coverPathH = String(
    (data && data.data && data.data.coverPathH) ||
      (data && data.publishOptions && data.publishOptions.coverPathH) ||
      ""
  ).trim();
  if (!coverPath && !coverPathH) {
    await handleBlblAutoCover(page);
    return;
  }

  let stage = "生成16:9";
  try {
    const gen =
      typeof coverCompat.resolveBlbl16x9Cover === "function"
        ? await coverCompat.resolveBlbl16x9Cover({ coverPath, coverPathH })
        : { ok: false, reason: "resolveBlbl16x9Cover 不存在" };
    if (!gen || !gen.ok || !gen.coverPath) {
      throw new Error((gen && gen.reason) || "生成 16:9 封面失败");
    }
    console.log(
      "[blbl] 使用自定义封面",
      gen.sourceKind || "",
      gen.coverPath
    );

    stage = "打开封面弹窗";
    await openBlblCoverDialog(page);

    stage = "上传封面";
    const beforeDialogSig = await page.evaluate(
      buildBlblPageFn(
        readBlblCoverDialogSignature.toString(),
        "return fn(document);"
      )
    );
    let fileInput = await page.$(BLBL_SELECTORS.coverFileInput);
    if (!fileInput) {
      console.warn(
        "[blbl] 精确封面 file input 未命中，回退 .cover-editor input[type=file]"
      );
      fileInput = await page.$(BLBL_SELECTORS.coverFileInputFallback);
    }
    if (!fileInput || typeof fileInput.uploadFile !== "function") {
      throw new Error("未找到封面上传控件");
    }
    await fileInput.uploadFile(gen.coverPath);

    stage = "等待裁剪更新";
    await waitForBlblCoverCanvasChange(page, beforeDialogSig);

    stage = "点击完成";
    const beforeMainSig = await page.evaluate(
      buildBlblPageFn(
        readBlblMainCoverSignature.toString(),
        "return fn(document);"
      )
    );
    const submitted = await clickBlblCoverSubmit(page);
    if (!submitted) throw new Error("未找到封面完成按钮");

    stage = "确认封面生效";
    await waitForBlblCustomCoverApplied(page, beforeMainSig);
    console.log("[blbl] 自定义封面已生效");
  } catch (e) {
    console.error(
      "[blbl] 自定义封面失败",
      stage,
      (e && e.message) || e
    );
    throw new Error(blblCoverFailureMessage(stage));
  }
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
