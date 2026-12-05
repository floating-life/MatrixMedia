import path from "path";
import fs from "fs";
import { normalizeCoverForUpload } from "../coverCompat.js";
import {
  readPageUrl,
  replyPublishFailure,
  replyPublishOutcome,
} from "./publishOutcome.js";
import {
  isCreativeStatementNone,
  resolveKsCreativeStatementLabel,
} from "../../../shared/creativeStatement.js";
import * as videoMetadata from "../../../shared/videoMetadata.js";

const KS_MANAGE_URL = "https://cp.kuaishou.com/article/manage/video";

export const KS_PUBLISH_VERIFY_TIMEOUT_MS = 90000;
export const KS_PUBLISH_VERIFY_INTERVAL_MS = 5000;

function normalizeKsCompareTitle(str) {
  return String(str == null ? "" : str)
    .replace(/[\u00a0\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/\s+/g, "")
    .replace(/#/g, "");
}

/**
 * 快手直接发布后的平台侧核验（与抖音/视频号/番茄同策略）：
 * 作品管理页接口要 __NS_sig3 签名，页面上下文无法直接调，
 * 所以发布后先等平台自跳（不一定发生），再主动打开作品管理页，
 * 每轮强制 reload 轮询 DOM 出现同名新作品才算真发布。
 */
export async function verifyKsPublishLanded(
  page,
  expectedTitle,
  { timeoutMs = KS_PUBLISH_VERIFY_TIMEOUT_MS, intervalMs = KS_PUBLISH_VERIFY_INTERVAL_MS } = {}
) {
  const expected = normalizeKsCompareTitle(expectedTitle || "");
  if (!expected) return { verified: false, evidence: "标题为空，无法核验" };
  const deadline = Date.now() + Math.max(timeoutMs, 0);
  const onManage = () => readPageUrl(page).includes("/article/manage");

  const selfJumpDeadline = Math.min(deadline, Date.now() + 10000);
  while (!onManage() && Date.now() < selfJumpDeadline) {
    await page.waitForTimeout(1000).catch(() => {});
  }
  if (!onManage()) {
    console.log("[ks] 平台未自动跳转，主动打开作品管理页核验");
    await page
      .goto(KS_MANAGE_URL, { waitUntil: "domcontentloaded", timeout: 30000 })
      .catch((e) => console.warn("[ks] 打开作品管理页失败:", e && e.message));
  }

  for (;;) {
    await page
      .reload({ waitUntil: "domcontentloaded", timeout: 30000 })
      .catch(() => {});
    await page.waitForTimeout(2500).catch(() => {});
    const found = await page
      .evaluate((exp) => {
        const text = (document.body && document.body.innerText) || "";
        return text.replace(/\s+/g, "").includes(exp);
      }, expected)
      .catch(() => false);
    if (found) {
      return {
        verified: true,
        evidence: `作品管理页已出现新作品「${expectedTitle.slice(0, 30)}」`,
      };
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(intervalMs).catch(() => {});
  }
  return { verified: false, evidence: "作品管理页暂未出现本次作品" };
}
import { resolveVideoLinkOption } from "../../../shared/videoLink.js";
import { attachKsProductLink } from "./ksProductLink.js";
import {
  WAIT_SELECTOR_APPEAR_MS,
  WAIT_UPLOAD_PROCESSING_MS,
  pollPageUntil,
} from "./uploadTimeouts.js";

/**
 * 快手发布页「AI 自动章节」选择器与候选文案集中配置【未经真机校准，待真机存草稿核对】。
 * 找不到入口或短视频不支持时告警并继续发布，回执写「章节：不支持」；
 * 点选后回读未选中时重试一次，仍失败则告警继续，回执写「章节：失败」。
 *
 * 注：不新增顶层静态 import，沿用 collection.js 的按需 dynamic import 模式以兼容离线挂车单测（test-ks-product-link.js）。
 */
export const KS_AI_CHAPTERS_SELECTORS = Object.freeze({
  wujieHost: "",
  sectionKeywords: [
    "章节",
    "视频章节",
    "智能章节",
    "内容章节",
    "添加章节",
    "章节信息",
  ],
  aiOptionKeywords: [
    "AI自动添加章节",
    "AI自动生成章节",
    "AI智能生成章节",
    "智能生成章节",
    "自动生成章节",
    "自动添加章节",
    "AI章节",
    "智能章节",
    "AI智能章节",
  ],
  entryButtonKeywords: ["添加章节", "设置章节", "视频章节", "编辑章节"],
  unsupportedPatterns: [
    "不支持章节",
    "暂不支持",
    "时长不足",
    "视频过短",
    "无法生成章节",
    "不支持添加章节",
    "不支持自动章节",
    "暂无法生成章节",
    "小于",
    "不足",
  ],
  toggleSelectors: [
    ".ant-switch",
    ".ant-checkbox-wrapper",
    ".ant-radio-wrapper",
    "[role='switch']",
    "[role='checkbox']",
    "[role='radio']",
    "label",
    "input[type='checkbox']",
    "input[type='radio']",
  ],
  dialogSelectors: [".ant-modal", ".ant-modal-content", "[role='dialog']"],
  confirmButtonTexts: ["确定", "确认", "完成", "应用"],
  submitSelectors: [
    "#setting-tours + div button",
    "#popover-tip-container",
    "#popover-tip-container+button",
    ".form-btns>div:first-child button",
    ".form-btns>div:last-child button",
  ],
  submitTexts: [
    "发布",
    "发表",
    "立即发布",
    "定时发布",
    "存草稿",
    "保存草稿",
    "暂存离开",
    "保存",
    "提交",
    "取消",
    "取消发布",
    "确认发布",
  ],
  dispatchMouseEvents: true,
  diagSelectors: [
    "[class*='chapter']",
    "[class*='Chapter']",
    "#setting-tours",
  ],
  diagKeywords: ["章节", "AI", "智能生成", "自动添加"],
});

function isKsAiChaptersEnabled(task) {
  if (!task || typeof task !== "object") return false;
  if (task.data && typeof task.data === "object" && typeof task.data.aiChapters === "boolean") {
    return task.data.aiChapters === true;
  }
  if (
    task.publishOptions &&
    typeof task.publishOptions === "object" &&
    typeof task.publishOptions.aiChapters === "boolean"
  ) {
    return task.publishOptions.aiChapters === true;
  }
  return task.aiChapters === true;
}

export async function applyKsAiChapters(
  page,
  { data, window, timeouts } = {}
) {
  const [{ executeAiChaptersFlow }, { capturePublishFailureScreenshot }] =
    await Promise.all([
      import(/* webpackMode: "eager" */ "../../../shared/publishExtrasDom.js"),
      import(/* webpackMode: "eager" */ "./failureScreenshot.js"),
    ]);
  return executeAiChaptersFlow(page, {
    platformTag: "ks",
    platformLabel: "快手",
    cfg: KS_AI_CHAPTERS_SELECTORS,
    data,
    window,
    captureScreenshot: capturePublishFailureScreenshot,
    timeouts,
  });
}

export const KS_DESCRIPTION_SELECTOR = "#work-description-edit";

function collapseText(t) {
  return String(t || "").replace(/\s+/g, "");
}

/** 读取快手描述编辑器当前内容（页面已销毁时返回空串） */
function readKsDescription(page) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return el ? String(el.innerText || el.textContent || "") : "";
  }, KS_DESCRIPTION_SELECTOR);
}

/**
 * 快手没有单独的标题输入框，作品标题取自描述文案；用户填了标题时把它拼在描述最前面
 * （描述已以标题开头时不重复拼接）。#34
 */
export function composeKsFillText({ title, description } = {}) {
  const t = String(title || "").trim();
  const d = String(description || "").trim();
  if (!t) return d;
  if (!d) return t;
  if (collapseText(d).startsWith(collapseText(t))) return d;
  return `${t}\n${d}`;
}

/**
 * 往快手描述编辑器（#work-description-edit，contenteditable 自定义组件）写文案。
 *
 * keyboard.type 对这类组件在隐藏窗口/遮罩残留时经常不落地（#34：静默发出空标题作品），
 * 所以每次写入后必须回读校验：
 *   1. 主路径 click 聚焦 + keyboard.type；
 *   2. 回读未落地 → 清空后用 document.execCommand('insertText') 兜底（同小红书适配器）；
 *   3. 重试 maxAttempts 次（默认 3），仍失败则抛错中止发布，
 *      宁可走失败上报/自动重试，也不能把空标题/空简介的作品发出去。
 */
export async function fillKsDescription(page, fillText, { maxAttempts = 3 } = {}) {
  await page.waitForSelector(KS_DESCRIPTION_SELECTOR, {
    timeout: WAIT_SELECTOR_APPEAR_MS,
  });
  const expected = collapseText(fillText);
  let landed = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // 聚焦 + 清空旧内容：puppeteer click 定位 caret，evaluate focus 双保险，再全选删除
    try {
      await page.click(KS_DESCRIPTION_SELECTOR, { clickCount: 3 });
    } catch (_) {
      // click 偶发失败不致命，下面 evaluate focus 兜底
    }
    await page.evaluate((sel) => {
      var el = document.querySelector(sel);
      if (!el) return;
      el.focus();
      var s = window.getSelection && window.getSelection();
      if (s && s.selectAllChildren) {
        try {
          s.selectAllChildren(el);
        } catch (_) {}
      }
      if (document.execCommand) document.execCommand("delete");
    }, KS_DESCRIPTION_SELECTOR);
    if (fillText) {
      await page.keyboard.type(fillText, { delay: 50 });
    }

    landed = collapseText(await readKsDescription(page));
    if (!expected || (landed && landed.includes(expected))) {
      if (attempt > 1) console.log(`[ks] 描述已在第 ${attempt} 次尝试写入`);
      return true;
    }
    console.warn(
      `[ks] 第 ${attempt} 次填写描述未落地（回读到 ${landed.length} 字），尝试 execCommand 兜底`
    );

    // 兜底：全选删除后 insertText，对富文本组件比键盘事件可靠
    await page.evaluate(
      (payload) => {
        var el = document.querySelector(payload.sel);
        if (!el) return;
        el.focus();
        if (document.createRange && window.getSelection) {
          try {
            var r = document.createRange();
            r.selectNodeContents(el);
            var s = window.getSelection();
            s.removeAllRanges();
            s.addRange(r);
          } catch (_) {}
        }
        if (document.execCommand) {
          document.execCommand("delete");
          document.execCommand("insertText", false, payload.text);
        }
      },
      { sel: KS_DESCRIPTION_SELECTOR, text: fillText }
    );

    landed = collapseText(await readKsDescription(page));
    if (!expected || (landed && landed.includes(expected))) {
      console.log(`[ks] 描述已通过 execCommand 兜底写入（第 ${attempt} 次尝试）`);
      return true;
    }
  }

  throw new Error(
    `快手描述填写失败：尝试 ${maxAttempts} 次后文案仍未写入编辑器（编辑器当前 ${landed.length} 字），为避免发出空标题/空简介的作品已中止本次发布`
  );
}

/**
 * 快手自定义封面（探针实证配方）：
 * 封面设置区渲染晚于预览 video（要等「封面设置/智能推荐封面」文案出现）；
 * 点 [class*="_cover-full-editor"] → ant-modal（封面截取/上传封面两 tab）→
 * 「上传封面」tab → modal 内隐藏 file input（_cropper-upload-upload）注入 →
 * 裁剪比例选 3:4（推荐）→ 确认 → 校验 _default-cover 槽位 img src 变化（blob 帧图→新封面）。
 */
async function uploadKsCustomCover(page, coverPath) {
  if (!fs.existsSync(coverPath)) {
    throw new Error(`封面文件不存在: ${coverPath}`);
  }
  // 封面归一：非 3:4 源图居中裁切成 1080×1440 jpg（失败回退原图，不阻断发布）
  coverPath = await normalizeCoverForUpload(coverPath);

  await page
    .waitForFunction(
      () => {
        const t = document.body.innerText || "";
        return t.includes("封面设置") || t.includes("智能推荐封面");
      },
      { timeout: 60000 }
    )
    .catch(() => {
      throw new Error("等待快手封面设置区出现超时（60s）");
    });

  const slotSrcBefore = await page.evaluate(() => {
    const img = document.querySelector('[class*="_default-cover"] img');
    return img ? img.src : "";
  });

  const opened = await page.evaluate(() => {
    const el =
      document.querySelector('[class*="_cover-full-editor"]') ||
      document.querySelector('[class*="_default-cover"]');
    if (!el) return false;
    el.click();
    return true;
  });
  if (!opened) throw new Error("未找到快手「封面设置」入口");
  await page.waitForSelector(".ant-modal", { visible: true, timeout: 15000 });
  await page.waitForTimeout(1200);

  const tabbed = await page.evaluate(() => {
    const norm = (t) => String(t || "").replace(/\s+/g, "").trim();
    const m = document.querySelector(".ant-modal");
    if (!m) return false;
    for (const el of m.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || el.children.length > 2) continue;
      if (norm(el.textContent) === "上传封面") {
        el.click();
        return true;
      }
    }
    return false;
  });
  if (!tabbed) throw new Error("快手封面弹窗内未找到「上传封面」tab");
  await page.waitForTimeout(1200);

  const inputHandle = await page.evaluateHandle(() => {
    const m = document.querySelector(".ant-modal");
    if (!m) return null;
    return (
      m.querySelector('input[type="file"]') ||
      m.querySelector('[class*="cropper-upload"] input') ||
      null
    );
  });
  const inputEl = inputHandle.asElement();
  if (!inputEl) throw new Error("快手封面弹窗内未找到图片 file input");
  await inputEl.uploadFile(path.resolve(coverPath));
  console.log("[ks] 封面文件已注入上传区:", coverPath);

  // 等裁剪器加载出图片（canvas 或 cropper/preview img）
  await page
    .waitForFunction(
      () => {
        const m = document.querySelector(".ant-modal");
        if (!m) return false;
        return !!(
          m.querySelector("canvas") ||
          m.querySelector('[class*="cropper"] img') ||
          m.querySelector('[class*="preview"] img')
        );
      },
      { timeout: 20000 }
    )
    .catch(() => console.warn("[ks] 未观察到裁剪器加载信号，继续尝试"));
  await page.waitForTimeout(1500);

  // 裁剪比例选 3:4（推荐）——3:4 原图（如 1080x1440）选中后无裁损
  const ratio = await page.evaluate(() => {
    const norm = (t) => String(t || "").replace(/\s+/g, "").trim();
    const m = document.querySelector(".ant-modal");
    if (!m) return { ok: false, reason: "no-modal" };
    const cands = [];
    for (const el of m.querySelectorAll('[class*="ratio"] *')) {
      const t = norm(el.textContent);
      if ((t === "3:4" || t === "3:4推荐") && el.children.length <= 2) {
        cands.push(el);
      }
    }
    if (!cands.length) return { ok: false, reason: "no-3:4-option" };
    cands.sort((a, b) => a.children.length - b.children.length);
    cands[0].click();
    return { ok: true, count: cands.length };
  });
  console.log("[ks] 裁剪比例 3:4 选择:", JSON.stringify(ratio));
  // 与其它步骤口径一致：找不到 3:4 选项即失败抛错中止，不容忍平台按默认比例裁剪
  if (!ratio.ok) {
    throw new Error(`快手封面裁剪未选到 3:4 比例（${ratio.reason}）`);
  }
  await page.waitForTimeout(1000);

  const confirmed = await page.evaluate(() => {
    const norm = (t) => String(t || "").replace(/\s+/g, "").trim();
    const m = document.querySelector(".ant-modal");
    if (!m) return false;
    for (const b of m.querySelectorAll("button,[role='button']")) {
      const r = b.getBoundingClientRect();
      if (r.width > 0 && !b.disabled && norm(b.textContent) === "确认") {
        b.click();
        return true;
      }
    }
    return false;
  });
  if (!confirmed) throw new Error("快手封面弹窗内未找到「确认」按钮");

  // 校验（严格）：只认「弹窗已关闭 且 封面槽位图片确实变了」。
  // 2026-11-24 真机：快手会弹「封面应用成功」但槽位仍是视频截帧、发出去的封面也是截帧，
  // 所以成功提示不能单独作为依据（-26 的放宽已撤回）。确认不了就中止本次快手发布。
  let toastOk = false;
  let state = { src: "", modalOpen: true, toast: "", coverImgs: [] };
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    state = await page.evaluate(() => {
      const img = document.querySelector('[class*="_default-cover"] img');
      const modal = Array.from(document.querySelectorAll(".ant-modal")).some((m) => {
        const r = m.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const msgs = Array.from(
        document.querySelectorAll(".ant-message, .ant-message-notice, [class*='toast']")
      )
        .map((el) => el.innerText || el.textContent || "")
        .join(" ");
      // 诊断：封面设置区所有图片（类名 + src 前缀），便于真机定位自定义封面实际落在哪
      const coverImgs = Array.from(document.querySelectorAll('[class*="cover"] img'))
        .slice(0, 12)
        .map((el) => {
          const p = el.closest('[class*="cover"]');
          const cls = p ? String(p.className || "").slice(0, 60) : "";
          return `${cls} => ${String(el.src || "").slice(0, 70)}`;
        });
      return { src: img ? img.src : "", modalOpen: modal, toast: msgs.slice(0, 120), coverImgs };
    });
    if (/封面应用成功/.test(state.toast)) toastOk = true;
    const changed = !!state.src && state.src !== slotSrcBefore;
    if (!state.modalOpen && changed) break;
    await page.waitForTimeout(500);
  }
  const srcChanged = !!state.src && state.src !== slotSrcBefore;
  console.log(
    `[ks] 封面确认后状态：弹窗仍开=${state.modalOpen}，成功提示=${toastOk}，槽位图片变化=${srcChanged}；封面区图片=${JSON.stringify(state.coverImgs)}`
  );
  if (state.modalOpen || !srcChanged) {
    throw new Error(
      `快手自定义封面未能确认生效（弹窗仍开=${state.modalOpen}，成功提示=${toastOk}，槽位图片变化=${srcChanged}），已中止本条快手发布，未发布`
    );
  }
  console.log(
    `[ks] 自定义封面已设置并校验通过（成功提示=${toastOk}, 槽位图片变化=${srcChanged}）`
  );
}

/**
 * 关闭快手创作页的新手引导弹窗（「1/4 作品信息…下一步」等导览）。
 * 实测它会压在表单上方，声明下拉打开后会被它抢焦点/遮挡，导致选项等不到。
 * 策略：点「跳过/我知道了/下一步」类按钮或关闭图标，最多 6 轮。
 */
async function dismissKsGuideModals(page) {
  for (let round = 0; round < 6; round++) {
    const clicked = await page.evaluate(() => {
      var norm = function (t) {
        return String(t || "").replace(/\s+/g, "").trim();
      };
      var TEXTS = ["跳过", "我知道了", "知道了", "下一步"];
      var nodes = document.querySelectorAll(
        "button, [role='button'], [class*='close' i], [class*='Close']"
      );
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        var t = norm(el.textContent);
        var isClose = /close/i.test(el.className || "");
        if (isClose || TEXTS.indexOf(t) !== -1) {
          el.click();
          return t || "close-icon";
        }
      }
      return null;
    });
    if (!clicked) return;
    console.log(`[ks] 已关闭引导弹窗（点击: ${clicked}）`);
    await page.waitForTimeout(600);
  }
}

async function selectKsCreativeStatement(page, data) {
  await dismissKsGuideModals(page);
  const value = data.data && data.data.creativeStatement;
  console.log("[ks] creativeStatement 值 =", value);
  // 快手目前只支持 AI 生成 / 演绎情节 两个选项；其它值（含「无标注」）无对应选项，跳过即可。
  if (isCreativeStatementNone(value)) {
    console.log("[ks] 无标注，快手保持默认不选");
    return;
  }
  const label = resolveKsCreativeStatementLabel(value);
  // 当前快手「作者声明」下拉支持的四个文案；未匹配则跳过。
  const SUPPORTED = new Set([
    "含AI生成内容",
    "演绎情节，仅供娱乐",
    "个人观点，仅供参考",
    "素材来源于网络",
  ]);
  if (!SUPPORTED.has(label)) {
    console.warn(`[ks] 当前声明值 "${value}" 在快手没有对应选项，跳过`);
    return;
  }
  console.log("[ks] 准备选择声明:", label);
  // 平台文案兼容：AI 声明曾用「内容为AI生成」，后改为「含AI生成内容」；
  // 两个文案都接受，避免平台改文案导致声明选择全线失败。
  const KS_LABEL_ALIASES = {
    "含AI生成内容": ["含AI生成内容", "内容为AI生成"],
  };
  const candidates = KS_LABEL_ALIASES[label] || [label];

  // 1. 通过 label 文本"作者声明 / 作品声明 / 声明"定位下拉触发器；返回它的 id 给后续用 page.click。
  //    ant-design Select 监听的是 mousedown，必须用真实鼠标事件（page.click 自带）才能打开下拉。
  const triggerInfo = await page.evaluate(() => {
    var norm = function (t) {
      return String(t || "")
        .replace(/\s+/g, "")
        .trim();
    };
    var LABEL_KEYWORDS = ["作者声明", "作品声明", "创作声明", "声明"];
    var formItems = document.querySelectorAll(
      '[class*="edit-form-item"], [class*="form-item"]'
    );
    for (var i = 0; i < formItems.length; i++) {
      var item = formItems[i];
      var label = item.querySelector("label");
      var labelText = norm(label && label.textContent);
      var matched = false;
      for (var k = 0; k < LABEL_KEYWORDS.length; k++) {
        if (labelText.indexOf(LABEL_KEYWORDS[k]) !== -1) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      var sel = item.querySelector(".ant-select");
      var selector = sel && sel.querySelector(".ant-select-selector");
      if (!selector) continue;
      var id = "__ks_statement_trigger_" + Date.now() + "__";
      selector.setAttribute("id", id);
      return { ok: true, matchedLabel: labelText, id: id };
    }
    var labels = [];
    for (var j = 0; j < formItems.length; j++) {
      var l = formItems[j].querySelector("label");
      labels.push(norm(l && l.textContent));
    }
    return { ok: false, labels: labels };
  });

  if (!triggerInfo || !triggerInfo.ok) {
    // 不能静默跳过：调用方会依据「是否请求了声明」决定中止发布（P1-5）
    throw new Error(
      `未找到快手创作声明下拉触发器，当前 form-item labels: ${JSON.stringify(
        (triggerInfo && triggerInfo.labels) || []
      )}`
    );
  }
  console.log("[ks] 找到下拉触发器, label =", triggerInfo.matchedLabel);

  // 用 puppeteer 真鼠标事件打开 dropdown（ant-design 走 mousedown）
  try {
    await page.click(`#${triggerInfo.id}`, { delay: 80 });
    console.log("[ks] 已 page.click 打开下拉");
  } catch (e) {
    console.warn("[ks] page.click 失败，尝试 DOM 派发事件:", e?.message || e);
    await page.evaluate((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const opts = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        button: 0,
      };
      el.dispatchEvent(new MouseEvent("mousedown", opts));
      el.dispatchEvent(new MouseEvent("mouseup", opts));
      el.dispatchEvent(new MouseEvent("click", opts));
    }, triggerInfo.id);
    console.log("[ks] 已 DOM 派发 mousedown/mouseup/click");
  }

  // 2. 等下拉项可见（ant-design 用 rc-virtual-list，可见项是 .ant-select-item.ant-select-item-option，
  //    其 title 属性 = 文案；隐藏的 [role="option"] 不可点击，要忽略）
  try {
    await page.waitForFunction(
      (texts) => {
        var opts = document.querySelectorAll(
          ".ant-select-dropdown .ant-select-item.ant-select-item-option"
        );
        for (var i = 0; i < opts.length; i++) {
          var o = opts[i];
          var t =
            o.getAttribute("title") ||
            (o.querySelector(".ant-select-item-option-content") || {})
              .textContent ||
            "";
          if (texts.indexOf(String(t).trim()) !== -1) return true;
        }
        return false;
      },
      { timeout: 15000 },
      candidates
    );
  } catch (e) {
    // 取证：把页面上所有下拉项的实际文案带出来，便于校准文案表（平台改文案时一眼定位）
    const titles = await page
      .evaluate(() => {
        var out = [];
        var opts = document.querySelectorAll(
          ".ant-select-dropdown .ant-select-item-option, .ant-select-item-option"
        );
        for (var i = 0; i < opts.length; i++) {
          var o = opts[i];
          out.push(
            o.getAttribute("title") || String(o.textContent || "").trim()
          );
        }
        return out;
      })
      .catch(() => []);
    // 同上：下拉项没出现是硬失败，交给调用方决定是否中止（P1-5）
    throw new Error(
      `快手创作声明下拉项未出现（期望 ${JSON.stringify(
        candidates
      )}，实际下拉项 ${JSON.stringify(titles)}）: ${e?.message || e}`
    );
  }

  // 3. 点选目标选项：点 .ant-select-item-option 本身（ant-design 在它上面绑定 mousedown）
  const pickResult = await page.evaluate((texts) => {
    var opts = document.querySelectorAll(
      ".ant-select-dropdown .ant-select-item.ant-select-item-option"
    );
    var titles = [];
    for (var ti = 0; ti < opts.length; ti++) {
      titles.push(opts[ti].getAttribute("title") || "");
    }
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      var t =
        o.getAttribute("title") ||
        (o.querySelector(".ant-select-item-option-content") || {})
          .textContent ||
        "";
      if (texts.indexOf(String(t).trim()) === -1) continue;
      var rect = o.getBoundingClientRect();
      var opts2 = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        button: 0,
      };
      // ant-design Option 走 mousedown 选中：派发完整事件序列保证生效
      o.dispatchEvent(new MouseEvent("mousedown", opts2));
      o.dispatchEvent(new MouseEvent("mouseup", opts2));
      o.dispatchEvent(new MouseEvent("click", opts2));
      var inner = o.querySelector(".ant-select-item-option-content");
      if (inner) {
        inner.dispatchEvent(new MouseEvent("click", opts2));
      }
      return { ok: true, titles: titles, matched: String(t).trim() };
    }
    return { ok: false, titles: titles };
  }, candidates);

  if (!pickResult || !pickResult.ok) {
    console.warn(
      `未找到快手声明选项: ${JSON.stringify(candidates)}；下拉里实际 title 列表 = ${JSON.stringify(
        pickResult && pickResult.titles
      )}`
    );
    return;
  }
  await page.waitForTimeout(300);
  console.log(
    "[ks] 已选择声明:",
    pickResult.matched || label,
    label !== (pickResult.matched || label) ? `（期望文案: ${label}）` : ""
  );
}

/**
 * 互动设置：确保「允许下载此作品」为未勾选（字探禁下载红线，--no-download / noDownload=true 时执行）。
 * 按文字定位+终态校验（替代旧 nth-of-type(2) 盲点），UI 重排不会误伤「允许跟拍/同城展示」。
 * 失败抛错=中止发布（与封面同硬策略：宁可不发，不可发出可下载的作品）。
 * 2026-10-31 由 0.12.9 字探补丁转正式参数（CLI/MCP/GUI 三入口）。
 */
async function ensureKsDownloadDisabled(page) {
  const before = await page.evaluate(() => {
    const norm = (t) => String(t || "").replace(/\s+/g, "").trim();
    for (const g of document.querySelectorAll(".ant-checkbox-group")) {
      for (const lb of g.querySelectorAll("label")) {
        if (norm(lb.textContent) !== "允许下载此作品") continue;
        const cb = lb.querySelector('input[type="checkbox"]');
        const was = cb ? cb.checked : null;
        if (cb && cb.checked) lb.click();
        return { found: true, checkedBefore: was };
      }
    }
    return { found: false };
  });
  await page.waitForTimeout(600);
  const checkedAfter = await page.evaluate(() => {
    const norm = (t) => String(t || "").replace(/\s+/g, "").trim();
    for (const g of document.querySelectorAll(".ant-checkbox-group")) {
      for (const lb of g.querySelectorAll("label")) {
        if (norm(lb.textContent) !== "允许下载此作品") continue;
        const cb = lb.querySelector('input[type="checkbox"]');
        return cb ? cb.checked : null;
      }
    }
    return null;
  });
  console.log(
    `[ks] 允许下载此作品: ${JSON.stringify(before)} → 终态 checked=${checkedAfter}`
  );
  if (!before.found) {
    throw new Error(
      "未找到「允许下载此作品」复选框（快手 UI 可能改版），已中止发布，请人工核对"
    );
  }
  if (checkedAfter !== false) {
    throw new Error(
      `「允许下载此作品」取消勾选未确认（终态 checked=${checkedAfter}），已中止发布，请人工核对`
    );
  }
}

export default async function (page, data, window, event) {
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;
  const submitText = isDraftMode ? "取消" : "发布";

  console.log(data);
  let descFillText = "";
  let ksRuleAdjustments = [];
  // 标题在描述填写与发布后核验两处都要用，提到外层作用域
  let text = null;
  try {
    let sel = '#joyride-wrapper input[type="file"]';
    await page.waitForSelector(sel, { timeout: WAIT_SELECTOR_APPEAR_MS });
    const uploadInputs = await page.$(sel);
    await uploadInputs.uploadFile(path.resolve(data.filePath));
  } catch (err) {
    // 上传失败必须阻断：与描述填写（#34）保持同一策略，
    // 文件没进上传区还继续往下走会发出残缺作品。
    console.error("文件上传失败:", err);
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: `快手视频上传失败: ${(err && err.message) || String(err)}`,
      closeWindow: true,
    });
    return;
  }

  // 描述（含标题拼接）填写：回读校验 + execCommand 兜底，失败抛错中止发布（#34）。
  // 抛错交给上层失败上报/自动重试，避免静默发出空标题/空简介的作品。
  try {
    text =
      typeof videoMetadata.buildPlatformVideoTextDetailed === "function"
        ? videoMetadata.buildPlatformVideoTextDetailed("快手", data.data)
        : videoMetadata.buildPlatformVideoText("快手", data.data);
    ksRuleAdjustments =
      typeof videoMetadata.mergeRuleAdjustments === "function"
        ? videoMetadata.mergeRuleAdjustments(
            data.ruleAdjustments || (data.data && data.data.ruleAdjustments),
            text.adjustments
          )
        : [];
    descFillText = text.ksFillText || composeKsFillText(text);
    await fillKsDescription(page, descFillText);
  } catch (e) {
    console.error("❌ 快手描述填写失败:", e?.message || e);
    throw e;
  }
  try {
    await page.click(".ant-checkbox-group>label:nth-of-type(2)", {
      delay: 200,
    });
  } catch (e) {
    console.error("❌ 输入标签失败", e);
  }

  // 选择创作声明（快手只支持 AI 生成 / 演绎情节，其它值跳过）
  // P1-5：请求了声明却没标上 = 发布未标注 AIGC 内容（合规风险），
  // 与「封面失败必须中止」同策略：标不上就中止本次发布，不静默放行。
  const statementRequested = !isCreativeStatementNone(
    data.data && data.data.creativeStatement
  );
  try {
    await selectKsCreativeStatement(page, data);
  } catch (e) {
    const detail = (e && e.message) || String(e);
    if (statementRequested) {
      console.error("❌ 快手创作声明选择失败:", detail);
      await replyPublishFailure({
        page,
        data,
        window,
        event,
        message: `快手创作声明未成功标注: ${detail}`,
        closeWindow: true,
      });
      return;
    }
    console.warn("快手创作声明选择未完成（本次未请求声明）:", detail);
  }

  let productAttachmentPending = false;
  try {
    // 用 pollPageUntil 替代 waitForSelector，避免 puppeteer 默认 protocolTimeout
    // (约 180s) 在大文件/弱网下把单次 Runtime.callFunctionOn 砍掉。
    await pollPageUntil(
      page,
      () => !!document.querySelector("#preview-tours video"),
      WAIT_UPLOAD_PROCESSING_MS,
      2000,
      "等待快手视频上传完成超时"
    );

    // 自定义封面：仅当传入 coverPath；失败抛错中止本次发布
    // （封面是缩略图点击的命脉，不允许静默跳过——与抖音流程同策略）
    const coverPath = data.data && data.data.coverPath;
    if (coverPath) {
      await uploadKsCustomCover(page, coverPath);
    }

    // 互动设置（字探禁下载红线）：noDownload=true → 取消勾选「允许下载此作品」并校验终态；
    // 失败抛错中止发布（在点「发布/取消」之前执行，中止=作品未发出，安全态）
    if (data.data && data.data.noDownload === true) {
      await ensureKsDownloadDisabled(page);
    }

    // 必须先确认商品选中，再进入发布/草稿按钮分支；任何失败都由本 try 的失败回执结束。
    const link = resolveVideoLinkOption("快手", data.publishOptions);
    if (link && link.enabled === true) {
      productAttachmentPending = true;
      await attachKsProductLink(page, link);
      productAttachmentPending = false;
    }

    // 选择合集（留空跳过；仅在传入合集相关配置时加载 collection.js 以兼容离线挂车单测）
    const rawPublishOptions = data && data.publishOptions;
    const mayHaveCollection = Boolean(
      rawPublishOptions &&
        (rawPublishOptions.collection ||
          (rawPublishOptions.collections &&
            typeof rawPublishOptions.collections === "object") ||
          (rawPublishOptions.platformOptions &&
            typeof rawPublishOptions.platformOptions === "object"))
    );
    if (mayHaveCollection) {
      const { selectPlatformCollection } = await import(
        /* webpackMode: "eager" */ "./collection.js"
      );
      await selectPlatformCollection(page, "快手", data.publishOptions, {
        data,
        window,
      });
    }

    // AI 自动章节（默认开启，关闭时不触碰页面；不支持或失败告警继续，不中止发布）
    let aiChaptersResult = null;
    if (isKsAiChaptersEnabled(data)) {
      aiChaptersResult = await applyKsAiChapters(page, { data, window });
    }

    await page.waitForFunction(
      (text) => {
        const bar = document.querySelector("#setting-tours + div");
        if (!bar || bar.offsetParent === null) return false;
        for (const row of bar.querySelectorAll(":scope > div")) {
          const t = row.textContent.replace(/\s+/g, "").trim();
          if (t === text) return true;
        }
        return false;
      },
      { timeout: 10000 },
      submitText
    );

    // 快手发布按钮点击：原先用 page.evaluateHandle 返回行级 div 再 puppeteer click，
    // 在 hidden window 下几何中心常落不到真正的 <button> 上，结果是"看起来点过了但没发"。
    // 改为在 evaluate 内部遍历真实 button / 行 div，直接调 DOM .click()，避开鼠标几何问题。
    // 快手草稿功能和发布一个逻辑一个是 发布 一个是取消两个字
    // 提交前最后回读一次：编辑器被页面清空/重置时中止，避免发出空标题简介的作品（#34）
    if (descFillText) {
      const landed = await readKsDescription(page);
      if (!collapseText(landed)) {
        throw new Error("提交前校验失败：快手描述编辑器为空（可能被页面重置），已中止发布");
      }
    }
    const urlBefore = readPageUrl(page);
    const publishClickedAt = Date.now();
    const clicked = await page.evaluate((text) => {
      const norm = (t) =>
        String(t || "")
          .replace(/\s+/g, "")
          .trim();
      const bar = document.querySelector("#setting-tours + div");
      if (!bar) return { ok: false, reason: "no-bar" };
      for (const btn of bar.querySelectorAll("button")) {
        if (norm(btn.textContent) === text && !btn.disabled) {
          btn.click();
          return { ok: true, via: "button" };
        }
      }
      for (const row of bar.querySelectorAll(":scope > div")) {
        if (norm(row.textContent) === text) {
          const inner = row.querySelector("button,[role='button']");
          if (inner) {
            inner.click();
            return { ok: true, via: "row>inner" };
          }
          row.click();
          return { ok: true, via: "row" };
        }
      }
      return { ok: false, reason: "no-match" };
    }, submitText);
    if (!clicked || !clicked.ok) {
      throw new Error(`未找到${submitText}按钮(${clicked && clicked.reason})`);
    }
    console.log(
      isDraftMode
        ? `✅ 快手已点击存草稿入口（网页端无草稿箱，未能核验），click via=${clicked.via}`
        : `✅ 快手视频已触发发布，click via=${clicked.via}`
    );
    const ksAdjSummary =
      typeof videoMetadata.formatRuleAdjustmentsSummary === "function"
        ? videoMetadata.formatRuleAdjustmentsSummary(ksRuleAdjustments)
        : "";
    const ksBaseSuccessMsg = isDraftMode
      ? "已点击取消发布/存草稿入口（快手网页端无草稿箱，无法核验）"
      : "上传成功";
    const ksMsgWithAdj = ksAdjSummary
      ? `${ksBaseSuccessMsg}（规则调整：${ksAdjSummary}）`
      : ksBaseSuccessMsg;
    const ksFinalSuccessMsg =
      aiChaptersResult &&
      aiChaptersResult.receiptText &&
      !String(ksMsgWithAdj || "").includes(aiChaptersResult.receiptText)
        ? `${ksMsgWithAdj}（${aiChaptersResult.receiptText}）`
        : ksMsgWithAdj;
    await replyPublishOutcome({
      page,
      data,
      window,
      event,
      urlBefore,
      isDraftMode,
      // 快手编辑页视频上传完常驻「上传成功」，发布模式不能把它当发布成功信号
      excludeSuccessToasts: ["上传成功", "草稿已保存"],
      successMessage: ksFinalSuccessMsg,
      extraPayload: {
        ...(isDraftMode ? { draftUnverified: true } : {}),
        ...(aiChaptersResult
          ? {
              aiChaptersStatus: aiChaptersResult.status,
              aiChaptersReceipt: aiChaptersResult.receiptText,
            }
          : {}),
        ...(ksRuleAdjustments.length > 0
          ? {
              ruleAdjustments: ksRuleAdjustments,
              ruleAdjustmentsSummary: ksAdjSummary,
            }
          : {}),
      },
      // 直接发布：与抖音/视频号/番茄同策略，成功信号命中后经作品管理页反查核验
      verifyPublishOutcome: isDraftMode
        ? undefined
        : () =>
            verifyKsPublishLanded(page, (text && text.title) || "", {
              sinceMs: publishClickedAt,
            }),
    });
  } catch (e) {
    // 失败瞬间截图留证（登录过期 / 风控弹窗 / 元素改版都能一眼看出）
    const detail = (e && e.message) || String(e);
    const isCollectionError = Boolean(e && e.isCollectionError);
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: productAttachmentPending
        ? `快手挂车失败，已停止发布：${e && e.message ? e.message : "无法确认商品状态"}`
        : isCollectionError
        ? detail
        : detail.length > 200
        ? `${detail.slice(0, 200)}…`
        : detail,
      ...(productAttachmentPending
        ? {
            extraPayload: { outcome: "product_link_failed", needsAttention: true },
          }
        : isCollectionError
        ? {
            extraPayload: {
              outcome: "collection_failed",
              needsAttention: true,
              ...(e.failScreenshot ? { failScreenshot: e.failScreenshot } : {}),
            },
          }
        : {}),
    });
    console.error("❌ 发布失败", e);
  }
}
