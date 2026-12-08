import fs from "fs";
import path from "path";
import * as coverCompat from "../coverCompat.js";
import {
  readPageUrl,
  replyPublishFailure,
  replyPublishOutcome,
} from "./publishOutcome.js";
import { resolveBjhCreativeStatementLabel } from "../../../shared/creativeStatement.js";
import { buildPlatformVideoTextDetailed } from "../../../shared/videoMetadata.js";
import {
  formatRuleAdjustmentsSummary,
  mergeRuleAdjustments,
} from "../../../shared/platformRules.js";
import {
  WAIT_SELECTOR_APPEAR_MS,
  WAIT_UPLOAD_PROCESSING_MS,
  pollPageUntil,
} from "./uploadTimeouts.js";

async function selectBjhCreativeStatement(page, data) {
  const value = data.data && data.data.creativeStatement;
  console.log("[bjh] creativeStatement 值 =", value);
  // 注意：「无标注」对应百家号「无需声明」，也必须主动点选，不能跳过
  const label = resolveBjhCreativeStatementLabel(value);
  console.log("[bjh] 准备选择创作声明:", label);

  // 1. 触发创作声明 modal：input 通常是只读的，单点 input 不一定能打开，
  //    所以依次尝试在 DOM 层面派发 click 到 input / 其外层 .form-inner-wrap，并 focus 一下。
  try {
    await page.waitForSelector('input[placeholder="请选择创作声明"]', {
      visible: true,
      timeout: 15000,
    });
  } catch (_) {
    console.warn("未找到百家号创作声明输入框，跳过");
    return;
  }
  const triggerInfo = await page.evaluate(() => {
    const input = document.querySelector('input[placeholder="请选择创作声明"]');
    if (!input) return { ok: false, reason: "no-input" };
    const wrap = input.closest(".form-inner-wrap") || input.parentElement;
    // 先 focus，再分别点 input 和外层包裹（点哪个生效取决于站点的事件绑定位置）
    try {
      input.focus();
    } catch (_) {}
    try {
      input.click();
    } catch (_) {}
    if (wrap && wrap !== input) {
      try {
        wrap.click();
      } catch (_) {}
    }
    return {
      ok: true,
      wrapTag: wrap ? wrap.tagName : null,
      wrapCls: wrap ? wrap.className : null,
    };
  });
  console.log("[bjh] 已触发声明 input:", triggerInfo);

  // 2. 等弹窗出现（最长等 15s，弹窗未出现也可能是已经出现过被关掉/被遮罩盖住）
  try {
    await page.waitForSelector(
      ".cheetah-modal-content .cheetah-radio-wrapper",
      {
        visible: true,
        timeout: 15000,
      }
    );
  } catch (e) {
    console.warn("百家号创作声明弹窗未出现:", e?.message || e);
    return;
  }

  // 3. 在「必选声明」区点选对应文案的 radio：
  //    新版弹窗可能只渲染 .cheetah-modal-body，扩大根容器查找范围；
  //    同时把所有 radio 行文本列出来便于排查未命中时的真实文案。
  const pickResult = await page.evaluate((text) => {
    const modal =
      document.querySelector(".cheetah-modal-content") ||
      document.querySelector(".cheetah-modal-body") ||
      document.querySelector(".cheetah-modal") ||
      document;
    const norm = (t) =>
      String(t || "")
        .replace(/\s+/g, "")
        .trim();
    const target = norm(text);

    var wrappers = modal.querySelectorAll(".cheetah-radio-wrapper");
    var rowTexts = [];
    var getRow = function (w) {
      return w.closest(".flex.items-center") || w.parentElement || w;
    };
    for (var i = 0; i < wrappers.length; i++) {
      rowTexts.push(norm(getRow(wrappers[i]).textContent || ""));
    }

    // 1) 精确等于
    for (var i1 = 0; i1 < wrappers.length; i1++) {
      var w1 = wrappers[i1];
      var row1 = getRow(w1);
      if (norm(row1.textContent) === target) {
        var inp1 = w1.querySelector("input.cheetah-radio-input");
        if (inp1)
          try {
            inp1.click();
          } catch (_) {}
        try {
          w1.click();
        } catch (_) {}
        return { ok: true, mode: "row-equal", rows: rowTexts };
      }
    }
    // 2) 行文本包含
    for (var i2 = 0; i2 < wrappers.length; i2++) {
      var w2 = wrappers[i2];
      var row2 = getRow(w2);
      if (norm(row2.textContent).indexOf(target) !== -1) {
        var inp2 = w2.querySelector("input.cheetah-radio-input");
        if (inp2)
          try {
            inp2.click();
          } catch (_) {}
        try {
          w2.click();
        } catch (_) {}
        return { ok: true, mode: "row-includes", rows: rowTexts };
      }
    }
    // 3) span 文本反查
    var spans = modal.querySelectorAll("span");
    for (var i3 = 0; i3 < spans.length; i3++) {
      var sp = spans[i3];
      if (norm(sp.textContent) !== target) continue;
      var row3 = sp.parentElement;
      for (var k = 0; row3 && k < 6; k++) {
        var ri = row3.querySelector("input.cheetah-radio-input");
        var rl = row3.querySelector(".cheetah-radio-wrapper");
        if (ri || rl) {
          if (ri)
            try {
              ri.click();
            } catch (_) {}
          if (rl)
            try {
              rl.click();
            } catch (_) {}
          return { ok: true, mode: "span-walkup", rows: rowTexts };
        }
        row3 = row3.parentElement;
      }
    }
    return { ok: false, rows: rowTexts };
  }, label);

  console.log(
    `[bjh] radio 命中模式=${
      pickResult && pickResult.mode ? pickResult.mode : "miss"
    }; 弹窗里 ${
      pickResult && pickResult.rows ? pickResult.rows.length : 0
    } 个 radio 行文本: ${JSON.stringify((pickResult && pickResult.rows) || [])}`
  );
  const picked = pickResult && pickResult.ok;

  if (!picked) {
    console.warn(`未找到百家号创作声明选项: ${label}`);
    return;
  }
  await page.waitForTimeout(300);

  // 4. 点击弹窗底部「确定」按钮
  try {
    const confirmed = await page.evaluate(() => {
      const modal = document.querySelector(".cheetah-modal-content");
      if (!modal) return false;
      // 优先在 .cheetah-modal-footer 范围内取 primary 按钮
      const footer = modal.querySelector(".cheetah-modal-footer");
      const scope = footer || modal;
      const btn = scope.querySelector("button.cheetah-btn-primary");
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    });
    if (!confirmed) {
      console.warn("未找到百家号创作声明确认按钮 button.cheetah-btn-primary");
    } else {
      console.log("[bjh] 已点击声明确认按钮");
    }
    await page.waitForTimeout(400);
  } catch (e) {
    console.warn("点击百家号声明确认按钮失败:", e?.message || e);
  }
}

/** 百家号底部操作区根节点 */
const BJH_OPERATOR_ROOT = "#new-operator-content .op-list-right";

/** 等待发布/存草稿按钮变为可点击（disabled 解除） */
async function waitForBjhActionButtonReady(page, buttonText, totalMs = 120000) {
  const deadline = Date.now() + totalMs;
  while (Date.now() < deadline) {
    const ok = await page
      .evaluate((text) => {
        const norm = (t) =>
          String(t || "")
            .replace(/\s+/g, "")
            .trim();
        const isReady = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            !el.disabled &&
            el.getAttribute("aria-disabled") !== "true" &&
            el.getAttribute("disabled") === null
          );
        };
        const root =
          document.querySelector("#new-operator-content .op-list-right") ||
          document;
        if (text === "发布") {
          const byTestId = root.querySelector(
            'button[data-testid="publish-btn"]'
          );
          if (isReady(byTestId)) return true;
        }
        for (const btn of root.querySelectorAll("button")) {
          if (norm(btn.textContent) === text && isReady(btn)) return true;
        }
        return false;
      }, buttonText)
      .catch(() => false);
    if (ok) return;
    await page.waitForTimeout(2000);
  }
  const err = new Error(`等待百家号「${buttonText}」按钮可点击超时`);
  err.name = "TimeoutError";
  throw err;
}

/** 读取发布/存草稿按钮当前状态，便于 disabled 时给出明确失败原因 */
async function getBjhActionButtonState(page, buttonText) {
  return page.evaluate(
    (rootSel, text) => {
      const norm = (t) =>
        String(t || "")
          .replace(/\s+/g, "")
          .trim();
      const root = document.querySelector(rootSel) || document;
      let btn = null;
      if (text === "发布") {
        btn = root.querySelector('button[data-testid="publish-btn"]');
      }
      if (!btn) {
        for (const b of root.querySelectorAll("button")) {
          if (norm(b.textContent) === text) {
            btn = b;
            break;
          }
        }
      }
      if (!btn) return { found: false };
      const disabled =
        btn.disabled ||
        btn.hasAttribute("disabled") ||
        btn.getAttribute("aria-disabled") === "true";
      return {
        found: true,
        disabled,
        text: norm(btn.textContent),
        testId: btn.getAttribute("data-testid") || "",
        cls: btn.className || "",
      };
    },
    BJH_OPERATOR_ROOT,
    buttonText
  );
}

/** 仅当按钮可点击时才触发 click，避免 disabled 灰色按钮误点 */
async function clickBjhActionButton(page, buttonText) {
  return page.evaluate(
    (rootSel, text) => {
      const norm = (t) =>
        String(t || "")
          .replace(/\s+/g, "")
          .trim();
      const isReady = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          !el.disabled &&
          el.getAttribute("aria-disabled") !== "true" &&
          el.getAttribute("disabled") === null
        );
      };
      const root = document.querySelector(rootSel) || document;
      let btn = null;
      if (text === "发布") {
        btn = root.querySelector('button[data-testid="publish-btn"]');
      }
      if (!btn) {
        for (const b of root.querySelectorAll("button")) {
          if (norm(b.textContent) === text) {
            btn = b;
            break;
          }
        }
      }
      if (!btn && text === "发布") {
        btn = root.querySelector(
          "button.cheetah-btn-primary.cheetah-btn-solid"
        );
      }
      if (!btn) return { ok: false, reason: "not-found" };
      if (!isReady(btn)) {
        return {
          ok: false,
          reason: "disabled",
          text: norm(btn.textContent),
          testId: btn.getAttribute("data-testid") || "",
        };
      }
      btn.click();
      return { ok: true, text: norm(btn.textContent) };
    },
    BJH_OPERATOR_ROOT,
    buttonText
  );
}

// 新版百家号视频发布页没有独立标题框，唯一 contenteditable div（class 形如 FeEditorApp-xxx-contentEditable）
// 是「作品描述」（上限 50 字）；hash 中段每次构建可能变，用前缀+后缀模糊匹配。
export const BJH_DESC_SELECTOR =
  'div[contenteditable="true"][class*="contentEditable"], div[contenteditable="true"][class*="FeEditorApp"]';

export function normBjhDesc(s) {
  return String(s == null ? "" : s)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 百家号作品描述严格相等校验：
 * 回读 textContent 归一后必须完全等于期望文本（不是「包含」/前缀放行，也不再做 fileStem 猜测）；
 * 任何文件名残留、重复叠加、截断或多余内容一律判失败。
 */
export function bjhDescOk(cur, want) {
  const expected = normBjhDesc(want);
  if (!expected) return true;
  return normBjhDesc(cur) === expected;
}

/** 构造百家号确定性失败错误（标记 noRetry + bjhDeterministic，避免外层 5 次重复上传） */
export function createBjhDeterministicError(
  message,
  code = "BJH_DESC_DETERMINISTIC"
) {
  const err = new Error(message);
  err.bjhDeterministic = true;
  err.noRetry = true;
  err.code = code;
  return err;
}

export function isBjhNoRetryError(err) {
  return Boolean(
    err && (err.noRetry === true || err.bjhDeterministic === true)
  );
}

/** 关闭浮在作品描述框上的「新增智能文案…」蓝色引导气泡（有则点 ×，没有跳过） */
export async function dismissBjhSmartCopyBubble(page) {
  try {
    const result = await page.evaluate(function () {
      var isVisible = function (el) {
        if (!el || el.isConnected === false) return false;
        var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
        if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
          var st = window.getComputedStyle(el);
          if (
            st &&
            (st.display === "none" ||
              st.visibility === "hidden" ||
              String(st.opacity) === "0")
          ) {
            return false;
          }
        }
        return true;
      };
      var norm = function (t) {
        return String(t || "").replace(/\s+/g, "");
      };
      var keywords = ["新增智能文案", "AI为您生成优质文案", "快来试试吧"];
      var candidates = document.querySelectorAll(
        '[class*="popover"], [class*="tooltip"], [class*="guide"], [class*="tip"], [class*="bubble"], [role="tooltip"], div'
      );
      var targetBubble = null;
      var bestLen = Infinity;
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (!isVisible(el)) continue;
        var txt = norm(el.textContent);
        if (!txt || txt.length > 120) continue;
        var hit = false;
        for (var k = 0; k < keywords.length; k++) {
          if (txt.indexOf(keywords[k]) !== -1) {
            hit = true;
            break;
          }
        }
        if (!hit) continue;
        if (txt.length < bestLen) {
          bestLen = txt.length;
          targetBubble = el;
        }
      }
      if (!targetBubble) return { found: false, closed: false };

      var scopes = [targetBubble];
      if (
        targetBubble.parentElement &&
        norm(targetBubble.parentElement.textContent).length <= 160
      ) {
        scopes.push(targetBubble.parentElement);
      }
      var closeSelectors = [
        '[aria-label="close"]',
        '[aria-label*="关闭"]',
        'button[class*="close"]',
        'span[class*="close"]',
        'i[class*="close"]',
        '[class*="close"]',
        "button",
        "svg",
      ];
      for (var s = 0; s < scopes.length; s++) {
        var scope = scopes[s];
        for (var c = 0; c < closeSelectors.length; c++) {
          var nodes = scope.querySelectorAll(closeSelectors[c]);
          for (var j = 0; j < nodes.length; j++) {
            var n = nodes[j];
            if (!isVisible(n)) continue;
            var nt = norm(n.textContent);
            if (
              (closeSelectors[c] === "button" || closeSelectors[c] === "svg") &&
              nt &&
              nt !== "×" &&
              nt !== "✕" &&
              nt !== "x" &&
              nt !== "X"
            ) {
              continue;
            }
            var clickTarget =
              n.tagName &&
              n.tagName.toLowerCase() === "svg" &&
              n.parentElement
                ? n.parentElement
                : n;
            try {
              clickTarget.click();
              return {
                found: true,
                closed: true,
                selector: closeSelectors[c],
                bubbleText: norm(targetBubble.textContent).slice(0, 60),
              };
            } catch (_) {}
          }
        }
        var allKids = scope.querySelectorAll("span, i, div, a");
        for (var m = 0; m < allKids.length; m++) {
          var kid = allKids[m];
          if (!isVisible(kid)) continue;
          var kt = norm(kid.textContent);
          if (kt === "×" || kt === "✕" || kt === "x" || kt === "X") {
            try {
              kid.click();
              return {
                found: true,
                closed: true,
                selector: "text-x",
                bubbleText: norm(targetBubble.textContent).slice(0, 60),
              };
            } catch (_) {}
          }
        }
      }
      return {
        found: true,
        closed: false,
        bubbleText: norm(targetBubble.textContent).slice(0, 60),
      };
    });
    if (result && result.found) {
      console.log("[bjh][desc] 智能文案引导气泡处理:", JSON.stringify(result));
      if (result.closed) {
        await page.waitForTimeout(200);
      }
    }
    return result || { found: false, closed: false };
  } catch (e) {
    console.warn("[bjh][desc] 检测/关闭智能文案气泡异常（跳过）:", e?.message || e);
    return { found: false, closed: false };
  }
}

/** 读取作品描述编辑器当前 textContent 与计数器文本（如 38/50），用于校验与诊断日志 */
export async function readBjhDescSnapshot(page) {
  const snap = await page.evaluate(function (sel) {
    var el = document.querySelector(sel);
    if (!el) {
      return {
        found: false,
        rawText: "",
        counterText: "",
        activeInside: false,
      };
    }
    var rawText = String(el.textContent || "");
    var active = document.activeElement;
    var activeInside = Boolean(
      active && (active === el || (el.contains && el.contains(active)))
    );
    var counterText = "";
    var container = el.parentElement;
    for (var depth = 0; container && depth < 6 && !counterText; depth++) {
      var nodes = container.querySelectorAll
        ? container.querySelectorAll("span, div, p")
        : [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (n === el || (el.contains && el.contains(n))) continue;
        var t = String(n.textContent || "").trim();
        if (/^\d+\s*\/\s*\d+$/.test(t)) {
          counterText = t;
          break;
        }
      }
      if (!counterText) {
        var ct = String(container.textContent || "");
        var m = ct.match(/\b\d+\s*\/\s*50\b/);
        if (m) counterText = m[0];
      }
      container = container.parentElement;
    }
    return {
      found: true,
      rawText: rawText,
      counterText: counterText,
      activeInside: activeInside,
    };
  }, BJH_DESC_SELECTOR);
  const s = snap || {
    found: false,
    rawText: "",
    counterText: "",
    activeInside: false,
  };
  return {
    ...s,
    normText: normBjhDesc(s.rawText),
  };
}

/**
 * 可靠清空并写入百家号「作品描述」：
 * 1. 先关掉可能遮挡点击的「智能文案」引导气泡；
 * 2. 在编辑器内用 DOM Range (selectNodeContents) 选中全部内容后 execCommand('delete') 清空；
 * 3. 若仍有残留，仅在确认焦点位于该编辑器内时才补发 Ctrl/Cmd+A + Backspace；
 * 4. 选中整个编辑器内容并用 execCommand('insertText') 覆盖写入（绝不在残留文本前追加）；
 * 5. 回读 textContent 归一后必须与期望文本完全相等，不等则清空重写，最多 3 次，仍不等抛确定性失败（noRetry=true）。
 */
export async function fillBjhDescription(
  page,
  desc,
  { maxAttempts = 3 } = {}
) {
  const fillText = String(desc == null ? "" : desc)
    .replace(/\r?\n+/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  const wantNorm = normBjhDesc(fillText);
  if (!wantNorm) return { ok: true, text: "", counterText: "" };

  let lastAfter = {
    found: false,
    rawText: "",
    normText: "",
    counterText: "",
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await dismissBjhSmartCopyBubble(page);

    const before = await readBjhDescSnapshot(page);
    console.log(
      `[bjh][desc] 第 ${attempt}/${maxAttempts} 次写入前: found=${
        before.found
      } textContent=${JSON.stringify(before.rawText)} counter=${JSON.stringify(
        before.counterText || "未读到"
      )}`
    );
    if (!before.found) {
      throw createBjhDeterministicError(
        "未找到百家号作品描述编辑器（确定性失败：页面可能改版，不再重试）",
        "BJH_DESC_EDITOR_MISSING"
      );
    }

    // 1. DOM Range 全选编辑器内容 + execCommand('delete')
    const clearRes = await page.evaluate(function (sel) {
      var el = document.querySelector(sel);
      if (!el) return { ok: false, focused: false, rangeSelected: false, deleted: false, remain: "" };
      try {
        if (el.scrollIntoView) el.scrollIntoView({ block: "center" });
      } catch (_) {}
      try {
        el.focus();
      } catch (_) {}
      var active = document.activeElement;
      var focused = Boolean(
        active && (active === el || (el.contains && el.contains(active)))
      );
      var rangeSelected = false;
      if (
        document.createRange &&
        typeof window !== "undefined" &&
        window.getSelection
      ) {
        try {
          var range = document.createRange();
          range.selectNodeContents(el);
          var selection = window.getSelection();
          if (selection) {
            selection.removeAllRanges();
            selection.addRange(range);
            rangeSelected = true;
          }
        } catch (_) {}
      }
      var deleted = false;
      if (document.execCommand) {
        try {
          deleted = Boolean(document.execCommand("delete", false, null));
        } catch (_) {}
      }
      return {
        ok: true,
        focused: focused,
        rangeSelected: rangeSelected,
        deleted: deleted,
        remain: String(el.textContent || ""),
      };
    }, BJH_DESC_SELECTOR);

    await page.waitForTimeout(100);

    // 2. delete 后若仍有残留，仅在焦点确认处于该编辑器内时才补发 Ctrl/Cmd+A + Backspace
    let afterClear = await readBjhDescSnapshot(page);
    if (afterClear.normText) {
      const focusOk = await page
        .evaluate(function (sel) {
          var el = document.querySelector(sel);
          if (!el) return false;
          try {
            el.focus();
          } catch (_) {}
          var active = document.activeElement;
          return Boolean(
            active && (active === el || (el.contains && el.contains(active)))
          );
        }, BJH_DESC_SELECTOR)
        .catch(() => false);

      console.log(
        `[bjh][desc] 第 ${attempt}/${maxAttempts} 次 delete 后残留: remain=${JSON.stringify(
          afterClear.rawText
        )} focusInside=${focusOk} clearRes=${JSON.stringify(clearRes)}`
      );

      if (focusOk && page.keyboard) {
        const modKey = process.platform === "darwin" ? "Meta" : "Control";
        await page.keyboard.down(modKey);
        await page.keyboard.press("KeyA");
        await page.keyboard.up(modKey);
        await page.waitForTimeout(80);
        await page.keyboard.press("Backspace");
        await page.waitForTimeout(150);
        afterClear = await readBjhDescSnapshot(page);
      }
    }

    // 3. 再次用 selectNodeContents 覆盖选区后 execCommand('insertText') 写入（防止在残留文本前追加）
    const insertRes = await page.evaluate(
      function (payload) {
        var el = document.querySelector(payload.sel);
        if (!el) return { ok: false, inserted: false, afterInsert: "" };
        try {
          el.focus();
        } catch (_) {}
        if (
          document.createRange &&
          typeof window !== "undefined" &&
          window.getSelection
        ) {
          try {
            var range = document.createRange();
            range.selectNodeContents(el);
            var selection = window.getSelection();
            if (selection) {
              selection.removeAllRanges();
              selection.addRange(range);
            }
          } catch (_) {}
        }
        var inserted = false;
        if (document.execCommand) {
          try {
            inserted = Boolean(
              document.execCommand("insertText", false, payload.text)
            );
          } catch (_) {}
        }
        return {
          ok: true,
          inserted: inserted,
          afterInsert: String(el.textContent || ""),
        };
      },
      { sel: BJH_DESC_SELECTOR, text: fillText }
    );

    await page.waitForTimeout(250);
    let after = await readBjhDescSnapshot(page);

    // 4. 仅当编辑器已彻底清空（normText === ""）但 insertText 未生效且焦点在编辑器内时，才走 keyboard.type 兜底；
    //    若编辑器非空则绝不 keyboard.type，避免在旧文本前重复叠加。
    if (!bjhDescOk(after.rawText, wantNorm) && after.normText === "") {
      const focusOk = await page
        .evaluate(function (sel) {
          var el = document.querySelector(sel);
          if (!el) return false;
          try {
            el.focus();
          } catch (_) {}
          var active = document.activeElement;
          return Boolean(
            active && (active === el || (el.contains && el.contains(active)))
          );
        }, BJH_DESC_SELECTOR)
        .catch(() => false);
      if (focusOk && page.keyboard && typeof page.keyboard.type === "function") {
        console.log(
          `[bjh][desc] 第 ${attempt}/${maxAttempts} 次 insertText 未落地且编辑器为空，改用 keyboard.type 兜底`
        );
        await page.keyboard.type(fillText, { delay: 30 });
        await page.waitForTimeout(250);
        after = await readBjhDescSnapshot(page);
      }
    }

    lastAfter = after;
    console.log(
      `[bjh][desc] 第 ${attempt}/${maxAttempts} 次写入后: textContent=${JSON.stringify(
        after.rawText
      )} norm=${JSON.stringify(after.normText)} expect=${JSON.stringify(
        wantNorm
      )} counter=${JSON.stringify(
        after.counterText || "未读到"
      )} insertOk=${Boolean(insertRes && insertRes.inserted)}`
    );

    if (bjhDescOk(after.rawText, wantNorm)) {
      if (attempt > 1) {
        console.log(`[bjh][desc] 作品描述已在第 ${attempt} 次重写后完全一致`);
      }
      return {
        ok: true,
        text: after.normText,
        counterText: after.counterText,
      };
    }

    console.warn(
      `[bjh][desc] 第 ${attempt}/${maxAttempts} 次写入校验不相等: 当前=${JSON.stringify(
        after.normText
      )} 期望=${JSON.stringify(wantNorm)} 计数器=${JSON.stringify(
        after.counterText || "未读到"
      )}`
    );
    if (attempt < maxAttempts) {
      await page.waitForTimeout(300);
    }
  }

  throw createBjhDeterministicError(
    `百家号作品描述写入校验失败（尝试 ${maxAttempts} 次后仍与期望不一致，确定性失败，不再重试）：当前="${
      lastAfter.normText
    }"，期望="${wantNorm}"，计数器="${lastAfter.counterText || "未读到"}"`,
    "BJH_DESC_WRITE_MISMATCH"
  );
}

// 发布前终检：百家号在视频解析完成后可能异步把文件名回填进作品描述。
// 这里只做完全相等校验，不等则走 fillBjhDescription 清空重写（绝不追加），仍不等抛确定性失败中止发布。
// 2026-11-30：作品描述里的话题即使写成 #xx#，只要不是用编辑器「# 话题」插入的实体，
// 点「发布」后都会弹「作品描述中存在未匹配的话题/@内容」（不处理 / 自动匹配），发布被拦下。
// 在 timeoutMs 内找该弹窗，找到就点 buttonText 对应按钮；返回是否命中。
async function clickBjhUnmatchedTopicDialog(page, buttonText, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await page
      .evaluate(function (btnText) {
        function visible(el) {
          if (!el) return false;
          var r = el.getBoundingClientRect();
          var st = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
        }
        var roots = Array.prototype.slice.call(
          document.querySelectorAll(".cheetah-modal-content, .cheetah-modal, [role='dialog']")
        );
        for (var i = 0; i < roots.length; i++) {
          var root = roots[i];
          if (!visible(root)) continue;
          var text = (root.innerText || root.textContent || "").replace(/\s+/g, "");
          if (text.indexOf("未匹配的话题") < 0) continue;
          var btns = root.querySelectorAll("button");
          for (var j = 0; j < btns.length; j++) {
            var t = (btns[j].innerText || btns[j].textContent || "").replace(/\s+/g, "");
            if (t === btnText && visible(btns[j])) {
              btns[j].click();
              return { found: true, clicked: true };
            }
          }
          return { found: true, clicked: false };
        }
        return { found: false, clicked: false };
      }, buttonText)
      .catch(() => ({ found: false, clicked: false }));
    if (res.found) return res;
    await new Promise((r) => setTimeout(r, 300));
  }
  return { found: false, clicked: false };
}

export async function ensureBjhDescription(
  page,
  desc,
  { maxAttempts = 3 } = {}
) {
  const wantNorm = normBjhDesc(desc);
  if (!wantNorm) return { ok: true, text: "", counterText: "" };

  const before = await readBjhDescSnapshot(page);
  console.log(
    `[bjh][desc] 发布前终检读取: found=${before.found} textContent=${JSON.stringify(
      before.rawText
    )} counter=${JSON.stringify(before.counterText || "未读到")} expect=${JSON.stringify(
      wantNorm
    )}`
  );
  if (!before.found) {
    throw createBjhDeterministicError(
      "百家号作品描述终检找不到编辑器（确定性失败：页面可能改版，不再重试）",
      "BJH_DESC_EDITOR_MISSING"
    );
  }
  if (bjhDescOk(before.rawText, wantNorm)) {
    return {
      ok: true,
      text: before.normText,
      counterText: before.counterText,
    };
  }
  console.warn(
    `[bjh][desc] 发布前终检不一致，当前=${JSON.stringify(
      before.normText
    )}，期望=${JSON.stringify(wantNorm)}，开始清空重写`
  );
  const rewritten = await fillBjhDescription(page, desc, { maxAttempts });
  await page.waitForTimeout(800);
  const verified = await readBjhDescSnapshot(page);
  console.log(
    `[bjh][desc] 发布前终检复核: textContent=${JSON.stringify(
      verified.rawText
    )} counter=${JSON.stringify(verified.counterText || "未读到")}`
  );
  if (!bjhDescOk(verified.rawText, wantNorm)) {
    throw createBjhDeterministicError(
      `百家号作品描述被页面改写且无法纠正（确定性失败，不再重试）：当前="${
        verified.normText
      }"，期望="${wantNorm}"，计数器="${verified.counterText || "未读到"}"`,
      "BJH_DESC_REWRITTEN"
    );
  }
  return {
    ok: true,
    text: verified.normText,
    counterText: verified.counterText || rewritten.counterText,
  };
}

/**
 * 百家号视频发布页封面选择器。2026-12-01 真机校准。
 *
 * #cover-tabs-container 是视频缩略图区（里面是视频 blob 缩略图 + 「更换」视频的
 * input[accept=.mp4…]），不是封面区。只拿它下面的 .cheetah-progress-inner 判断视频是否仍在上传。
 *
 * 真正的封面区：
 * div.form-item-line-content-cover.form-cover
 *   div.form-label「设置封面」
 *   div.form-inner-wrap > div[class*=coverWrap]
 *     div[class*=cover-container]   ← 第 1 个：横版（框 221×130）
 *       span.cheetah-upload-wrapper … input[name="media"][type="file"][accept="image/*"]
 *         文字「选择封面」(data-testid=select-cover)
 *     div[class*=cover-container]   ← 第 2 个：竖版（框 93×130）
 *       同上 input[name="media"]
 *     div[class*=smartRecomCovers]「智能推荐封面」（加载中时 img.placeholder）
 *   div[class*=qualityTip]「优质横竖版封面，有助于获得更多流量」
 *
 * 往第 1 个 input[name=media] 上传横版图后，弹出 .cheetah-modal-wrap
 * （tabs「封面截取 / AI 封面」，含「横版封面预览 (16:9)」「去编辑」「确定」）。
 * 两个 cover-container 都会出现 img（src 为 baijiahao picproxy）。
 * 点对话框里文字「确定」的 button.cheetah-btn-primary 后，存草稿才不再报「封面图不能为空」。
 */
export const BJH_COVER_SELECTORS = Object.freeze({
  videoThumbContainerSelector: "#cover-tabs-container",
  progressSelector: ".cheetah-progress-inner",
  formCoverSelector: ".form-cover",
  coverContainerSelector: '[class*="cover-container"]',
  coverFileInputSelector: 'input[name="media"][type="file"]',
  horizontalCoverInputSelector:
    '.form-cover [class*="cover-container"] input[name="media"][type="file"]',
  modalSelector: ".cheetah-modal-wrap",
  modalConfirmText: "确定",
  smartRecommendSelector: '[class*="smartRecomCovers"]',
  placeholderClassFragment: "placeholder",
  diagnosticSelector:
    '.form-cover, [class*="cover-container"], [class*="smartRecomCovers"]',
});

/** 没给封面时，等智能推荐封面出现并点上的上限。 */
export const BJH_COVER_READY_TIMEOUT_MS = 90 * 1000;
/** 自定义封面上传并点「确定」之后，等横版封面落成的上限。 */
export const BJH_CUSTOM_COVER_READY_TIMEOUT_MS = 20 * 1000;
export const BJH_COVER_READY_INTERVAL_MS = 2000;
export const BJH_COVER_MODAL_APPEAR_MS = 15 * 1000;
export const BJH_COVER_MODAL_GONE_MS = 10 * 1000;

/** 固定文案。未点击发布，故意不打 noRetry，外层可以按现有规则重试。 */
export const BJH_COVER_NOT_READY_MESSAGE =
  "百家号封面未就绪（等待 90s），未点击发布，可安全重发";

export function createBjhCoverNotReadyError() {
  const err = new Error(BJH_COVER_NOT_READY_MESSAGE);
  err.bjhCoverNotReady = true;
  return err;
}

/** 自定义封面某一步失败。未点击发布，不打 noRetry。阶段写进文案，便于对真机日志。 */
export function bjhCustomCoverFailedMessage(stage) {
  return `百家号自定义封面设置失败（阶段=${stage || "未知"}），未点击发布，可安全重发`;
}

export function createBjhCustomCoverFailedError(stage) {
  const err = new Error(bjhCustomCoverFailedMessage(stage));
  err.bjhCoverNotReady = true;
  err.bjhCustomCoverFailed = true;
  err.bjhCoverStage = stage || "未知";
  return err;
}

/**
 * 判断 .form-cover 里第 1 个 cover-container（横版）是否已有可用封面。
 * 纯函数，不点击、不改 DOM。必须自包含（不引用模块内其他绑定），
 * 上传流程会把它序列化进页面执行。
 *
 * 就绪：第 1 个 cover-container 里有 img，src 非空、不是 data:、类名不含 placeholder。
 * 竖版有图会记在 verticalReady 里，但不作为放行条件。
 * 不看视频缩略图区。
 *
 * @param {Document} doc
 * @param {typeof BJH_COVER_SELECTORS} [cfg]
 */
export function bjhCoverReadyState(doc, cfg) {
  cfg = cfg || {};
  var formSelector = cfg.formCoverSelector || ".form-cover";
  var boxSelector = cfg.coverContainerSelector || '[class*="cover-container"]';
  var placeholderMark = String(cfg.placeholderClassFragment || "placeholder").toLowerCase();

  function result(ready, reason, extra) {
    extra = extra || {};
    return {
      ready: !!ready,
      reason: reason,
      formFound: !!extra.formFound,
      containerFound: !!extra.containerFound,
      imgs: extra.imgs || [],
      verticalReady: !!extra.verticalReady,
    };
  }
  function classNameOf(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal;
    if (el.getAttribute) return String(el.getAttribute("class") || "");
    return "";
  }
  function isPlaceholder(el) {
    if (!placeholderMark) return false;
    return classNameOf(el).toLowerCase().indexOf(placeholderMark) !== -1;
  }
  function readSrc(img) {
    if (!img) return "";
    var attr = null;
    if (img.getAttribute) attr = img.getAttribute("src");
    if (attr != null && String(attr).trim() === "") return "";
    if (attr != null && String(attr).trim()) {
      var raw = String(attr).trim();
      if (raw.toLowerCase().indexOf("data:") === 0) return raw;
      if (typeof img.src === "string" && img.src.trim()) return img.src.trim();
      return raw;
    }
    if (typeof img.src === "string") return img.src.trim();
    return "";
  }
  function usable(img) {
    if (!img || isPlaceholder(img)) return false;
    var src = readSrc(img);
    if (!src) return false;
    if (src.toLowerCase().indexOf("data:") === 0) return false;
    return true;
  }
  function listImgs(container) {
    var imgs = [];
    if (!container || typeof container.querySelectorAll !== "function") return imgs;
    var nodes = [];
    try {
      nodes = container.querySelectorAll("img");
    } catch (e) {
      nodes = [];
    }
    var n = nodes && typeof nodes.length === "number" ? nodes.length : 0;
    for (var i = 0; i < n && imgs.length < 20; i++) {
      var src = readSrc(nodes[i]);
      imgs.push({
        src: String(src || "").slice(0, 180),
        placeholder: isPlaceholder(nodes[i]),
        usable: usable(nodes[i]),
      });
    }
    return imgs;
  }
  function boxesOf(form) {
    var boxes = [];
    if (!form || typeof form.querySelectorAll !== "function") return boxes;
    var found = [];
    try {
      found = form.querySelectorAll(boxSelector);
    } catch (e) {
      found = [];
    }
    var n = found && typeof found.length === "number" ? found.length : 0;
    for (var i = 0; i < n; i++) boxes.push(found[i]);
    return boxes;
  }
  function anyUsable(imgs) {
    for (var i = 0; i < imgs.length; i++) {
      if (imgs[i].usable) return true;
    }
    return false;
  }

  if (!doc || typeof doc.querySelector !== "function") {
    return result(false, "form-missing");
  }
  var form = null;
  try {
    form = doc.querySelector(formSelector);
  } catch (e) {
    form = null;
  }
  if (!form) return result(false, "form-missing");

  var boxes = boxesOf(form);
  if (!boxes.length) return result(false, "container-missing", { formFound: true });

  var firstImgs = listImgs(boxes[0]);
  var secondImgs = boxes.length > 1 ? listImgs(boxes[1]) : [];
  var verticalOk = anyUsable(secondImgs);
  if (anyUsable(firstImgs)) {
    return result(true, "img", {
      formFound: true,
      containerFound: true,
      imgs: firstImgs,
      verticalReady: verticalOk,
    });
  }
  var reason = "no-cover";
  if (firstImgs.length) {
    if (firstImgs[0].placeholder) reason = "placeholder";
    else if (String(firstImgs[0].src || "").toLowerCase().indexOf("data:") === 0) reason = "data-uri";
    else if (!firstImgs[0].src) reason = "empty-src";
  }
  return result(false, reason, {
    formFound: true,
    containerFound: true,
    imgs: firstImgs,
    verticalReady: verticalOk,
  });
}

/**
 * 判断 .form-cover 里第 2 个 cover-container（竖版 3:4）是否已有可用封面。
 * 纯函数，不点击、不改 DOM。必须自包含（不引用模块内其他绑定），
 * 上传流程会把它序列化进页面执行。
 *
 * @param {Document} doc
 * @param {typeof BJH_COVER_SELECTORS} [cfg]
 */
export function bjhVerticalCoverReadyState(doc, cfg) {
  cfg = cfg || {};
  var formSelector = cfg.formCoverSelector || ".form-cover";
  var boxSelector = cfg.coverContainerSelector || '[class*="cover-container"]';
  var placeholderMark = String(cfg.placeholderClassFragment || "placeholder").toLowerCase();

  function result(ready, reason, extra) {
    extra = extra || {};
    return {
      ready: !!ready,
      reason: reason,
      formFound: !!extra.formFound,
      containerFound: !!extra.containerFound,
      boxCount: Number(extra.boxCount) || 0,
      imgs: extra.imgs || [],
      primarySrc: String(extra.primarySrc || ""),
    };
  }
  function classNameOf(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal;
    if (el.getAttribute) return String(el.getAttribute("class") || "");
    return "";
  }
  function isPlaceholder(el) {
    if (!placeholderMark) return false;
    return classNameOf(el).toLowerCase().indexOf(placeholderMark) !== -1;
  }
  function readSrc(img) {
    if (!img) return "";
    var attr = null;
    if (img.getAttribute) attr = img.getAttribute("src");
    if (attr != null && String(attr).trim() === "") return "";
    if (attr != null && String(attr).trim()) {
      var raw = String(attr).trim();
      if (raw.toLowerCase().indexOf("data:") === 0) return raw;
      if (typeof img.src === "string" && img.src.trim()) return img.src.trim();
      return raw;
    }
    if (typeof img.src === "string") return img.src.trim();
    return "";
  }
  function usable(img) {
    if (!img || isPlaceholder(img)) return false;
    var src = readSrc(img);
    if (!src) return false;
    if (src.toLowerCase().indexOf("data:") === 0) return false;
    return true;
  }
  function listImgs(container) {
    var imgs = [];
    if (!container || typeof container.querySelectorAll !== "function") return imgs;
    var nodes = [];
    try {
      nodes = container.querySelectorAll("img");
    } catch (e) {
      nodes = [];
    }
    var n = nodes && typeof nodes.length === "number" ? nodes.length : 0;
    for (var i = 0; i < n && imgs.length < 20; i++) {
      var src = readSrc(nodes[i]);
      imgs.push({
        src: String(src || "").slice(0, 180),
        placeholder: isPlaceholder(nodes[i]),
        usable: usable(nodes[i]),
      });
    }
    return imgs;
  }

  if (!doc || typeof doc.querySelector !== "function") {
    return result(false, "form-missing");
  }
  var form = null;
  try {
    form = doc.querySelector(formSelector);
  } catch (e) {
    form = null;
  }
  if (!form) return result(false, "form-missing");

  var found = [];
  try {
    found = form.querySelectorAll(boxSelector);
  } catch (e2) {
    found = [];
  }
  var boxes = [];
  var count = found && typeof found.length === "number" ? found.length : 0;
  for (var bi = 0; bi < count; bi++) boxes.push(found[bi]);
  if (boxes.length < 2) {
    return result(false, "vertical-container-missing", {
      formFound: true,
      containerFound: false,
      boxCount: boxes.length,
    });
  }

  var secondImgs = listImgs(boxes[1]);
  var firstUsable = null;
  for (var i = 0; i < secondImgs.length; i++) {
    if (secondImgs[i].usable) {
      firstUsable = secondImgs[i];
      break;
    }
  }
  if (firstUsable) {
    return result(true, "img", {
      formFound: true,
      containerFound: true,
      boxCount: boxes.length,
      imgs: secondImgs,
      primarySrc: firstUsable.src,
    });
  }
  var reason = "no-cover";
  if (secondImgs.length) {
    if (secondImgs[0].placeholder) reason = "placeholder";
    else if (String(secondImgs[0].src || "").toLowerCase().indexOf("data:") === 0) reason = "data-uri";
    else if (!secondImgs[0].src) reason = "empty-src";
  }
  return result(false, reason, {
    formFound: true,
    containerFound: true,
    boxCount: boxes.length,
    imgs: secondImgs,
    primarySrc: "",
  });
}

/**
 * 智能推荐封面里是否已有可点的非 placeholder 图。纯函数，自包含。
 * @param {Document} doc
 * @param {typeof BJH_COVER_SELECTORS} [cfg]
 */
export function bjhSmartRecommendState(doc, cfg) {
  cfg = cfg || {};
  var formSelector = cfg.formCoverSelector || ".form-cover";
  var smartSelector = cfg.smartRecommendSelector || '[class*="smartRecomCovers"]';
  var placeholderMark = String(cfg.placeholderClassFragment || "placeholder").toLowerCase();

  function classNameOf(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal;
    if (el.getAttribute) return String(el.getAttribute("class") || "");
    return "";
  }
  function isPlaceholder(el) {
    if (!placeholderMark) return false;
    return classNameOf(el).toLowerCase().indexOf(placeholderMark) !== -1;
  }
  function readSrc(img) {
    if (!img) return "";
    var attr = null;
    if (img.getAttribute) attr = img.getAttribute("src");
    if (attr != null && String(attr).trim() === "") return "";
    if (attr != null && String(attr).trim()) {
      var raw = String(attr).trim();
      if (raw.toLowerCase().indexOf("data:") === 0) return raw;
      if (typeof img.src === "string" && img.src.trim()) return img.src.trim();
      return raw;
    }
    if (typeof img.src === "string") return img.src.trim();
    return "";
  }
  function usable(img) {
    if (!img || isPlaceholder(img)) return false;
    var src = readSrc(img);
    if (!src) return false;
    if (src.toLowerCase().indexOf("data:") === 0) return false;
    return true;
  }

  if (!doc || typeof doc.querySelector !== "function") {
    return { ready: false, reason: "form-missing", imgs: [] };
  }
  var form = null;
  try {
    form = doc.querySelector(formSelector);
  } catch (e) {
    form = null;
  }
  if (!form || typeof form.querySelector !== "function") {
    return { ready: false, reason: "form-missing", imgs: [] };
  }
  var smart = null;
  try {
    smart = form.querySelector(smartSelector);
  } catch (e2) {
    smart = null;
  }
  if (!smart || typeof smart.querySelectorAll !== "function") {
    return { ready: false, reason: "smart-missing", imgs: [] };
  }
  var nodes = [];
  try {
    nodes = smart.querySelectorAll("img");
  } catch (e3) {
    nodes = [];
  }
  var imgs = [];
  var n = nodes && typeof nodes.length === "number" ? nodes.length : 0;
  var ready = false;
  for (var i = 0; i < n && imgs.length < 20; i++) {
    var src = readSrc(nodes[i]);
    var ok = usable(nodes[i]);
    if (ok) ready = true;
    imgs.push({
      src: String(src || "").slice(0, 180),
      placeholder: isPlaceholder(nodes[i]),
      usable: ok,
    });
  }
  return { ready: ready, reason: ready ? "img" : "no-cover", imgs: imgs };
}

/**
 * 点击智能推荐里第 1 张非 placeholder 图。纯函数式 DOM 操作，自包含。
 * @param {Document} doc
 * @param {typeof BJH_COVER_SELECTORS} [cfg]
 */
export function clickBjhSmartRecommendCover(doc, cfg) {
  cfg = cfg || {};
  var formSelector = cfg.formCoverSelector || ".form-cover";
  var smartSelector = cfg.smartRecommendSelector || '[class*="smartRecomCovers"]';
  var placeholderMark = String(cfg.placeholderClassFragment || "placeholder").toLowerCase();

  function classNameOf(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal;
    if (el.getAttribute) return String(el.getAttribute("class") || "");
    return "";
  }
  function readSrc(img) {
    if (!img) return "";
    var attr = null;
    if (img.getAttribute) attr = img.getAttribute("src");
    if (attr != null && String(attr).trim() === "") return "";
    if (attr != null && String(attr).trim()) {
      var raw = String(attr).trim();
      if (raw.toLowerCase().indexOf("data:") === 0) return raw;
      if (typeof img.src === "string" && img.src.trim()) return img.src.trim();
      return raw;
    }
    if (typeof img.src === "string") return img.src.trim();
    return "";
  }
  function usable(img) {
    if (!img) return false;
    if (placeholderMark && classNameOf(img).toLowerCase().indexOf(placeholderMark) !== -1) {
      return false;
    }
    var src = readSrc(img);
    if (!src) return false;
    if (src.toLowerCase().indexOf("data:") === 0) return false;
    return true;
  }

  if (!doc || typeof doc.querySelector !== "function") {
    return { clicked: false, reason: "form-missing" };
  }
  var form = null;
  try {
    form = doc.querySelector(formSelector);
  } catch (e) {
    form = null;
  }
  var smart = form && form.querySelector ? form.querySelector(smartSelector) : null;
  if (!smart || typeof smart.querySelectorAll !== "function") {
    return { clicked: false, reason: "smart-missing" };
  }
  var nodes = smart.querySelectorAll("img");
  var n = nodes && typeof nodes.length === "number" ? nodes.length : 0;
  for (var i = 0; i < n; i++) {
    if (!usable(nodes[i])) continue;
    if (typeof nodes[i].click === "function") nodes[i].click();
    return { clicked: true, src: readSrc(nodes[i]).slice(0, 180), index: i };
  }
  return { clicked: false, reason: "no-cover" };
}

/**
 * 点可见 .cheetah-modal-wrap 里文字为「确定」的按钮。优先 button.cheetah-btn-primary。
 * 自包含，供页面内执行。
 * @param {Document} doc
 * @param {typeof BJH_COVER_SELECTORS} [cfg]
 */
export function clickBjhCoverModalConfirm(doc, cfg) {
  cfg = cfg || {};
  var modalSelector = cfg.modalSelector || ".cheetah-modal-wrap";
  var confirmText = String(cfg.modalConfirmText || "确定").replace(/\s+/g, "");

  function classNameOf(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (el.getAttribute) return String(el.getAttribute("class") || "");
    return "";
  }
  function textOf(el) {
    var raw = "";
    if (!el) return "";
    if (el.innerText != null && String(el.innerText).trim()) raw = el.innerText;
    else raw = el.textContent || "";
    return String(raw).replace(/\s+/g, "");
  }
  function isShown(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return true;
    var r = el.getBoundingClientRect();
    if (r && (r.width <= 0 || r.height <= 0)) return false;
    if (typeof getComputedStyle === "function") {
      try {
        var st = getComputedStyle(el);
        if (
          st &&
          (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")
        ) {
          return false;
        }
      } catch (e) {
        /* 样式读不到时只看盒子 */
      }
    }
    return true;
  }

  if (!doc || typeof doc.querySelectorAll !== "function") {
    return { clicked: false, reason: "no-doc" };
  }
  var wraps = [];
  try {
    wraps = doc.querySelectorAll(modalSelector);
  } catch (e) {
    wraps = [];
  }
  var n = wraps && typeof wraps.length === "number" ? wraps.length : 0;
  var fallback = null;
  for (var i = 0; i < n; i++) {
    if (!isShown(wraps[i]) || typeof wraps[i].querySelectorAll !== "function") continue;
    var buttons = [];
    try {
      buttons = wraps[i].querySelectorAll("button");
    } catch (e2) {
      buttons = [];
    }
    var bn = buttons && typeof buttons.length === "number" ? buttons.length : 0;
    for (var j = 0; j < bn; j++) {
      if (textOf(buttons[j]) !== confirmText) continue;
      if (classNameOf(buttons[j]).indexOf("cheetah-btn-primary") !== -1) {
        if (typeof buttons[j].click === "function") buttons[j].click();
        return { clicked: true, primary: true };
      }
      if (!fallback) fallback = buttons[j];
    }
  }
  if (fallback) {
    if (typeof fallback.click === "function") fallback.click();
    return { clicked: true, primary: false };
  }
  return { clicked: false, reason: "no-confirm" };
}

/**
 * 封面区诊断。纯函数，自包含。outerHTML 最多 1500 字。
 * 看的是 .form-cover，不是视频缩略图区。
 * @param {Document} doc
 * @param {typeof BJH_COVER_SELECTORS} [cfg]
 */
export function collectBjhCoverDiagnostics(doc, cfg) {
  cfg = cfg || {};
  var formSelector = cfg.formCoverSelector || ".form-cover";
  var diagnosticSelector =
    cfg.diagnosticSelector ||
    '.form-cover, [class*="cover-container"], [class*="smartRecomCovers"]';
  var container = null;
  var nodes = [];
  if (doc && typeof doc.querySelector === "function") {
    try {
      container = doc.querySelector(formSelector);
    } catch (e) {
      container = null;
    }
  }
  if (doc && typeof doc.querySelectorAll === "function") {
    try {
      var found = doc.querySelectorAll(diagnosticSelector);
      var n = found && typeof found.length === "number" ? found.length : 0;
      for (var i = 0; i < n && nodes.length < 4; i++) nodes.push(found[i]);
    } catch (e2) {
      nodes = [];
    }
  }
  if (!nodes.length && container) nodes = [container];
  var html = "";
  for (var h = 0; h < nodes.length && html.length < 1500; h++) {
    var piece = String((nodes[h] && nodes[h].outerHTML) || "");
    if (!piece && nodes[h] && nodes[h].innerHTML) piece = String(nodes[h].innerHTML);
    html += piece.slice(0, 1500 - html.length);
  }
  if (!html && doc && doc.body) {
    html = String(doc.body.outerHTML || doc.body.innerHTML || "").slice(0, 1500);
  }
  html = html.slice(0, 1500);
  var scope = container || doc;
  var imgs = [];
  if (scope && typeof scope.querySelectorAll === "function") {
    try {
      var imgNodes = scope.querySelectorAll("img");
      var inum = imgNodes && typeof imgNodes.length === "number" ? imgNodes.length : 0;
      for (var j = 0; j < inum && imgs.length < 20; j++) {
        var img = imgNodes[j];
        var src = "";
        if (img && img.getAttribute && img.getAttribute("src") != null) {
          src = String(img.getAttribute("src") || "");
        } else if (img && img.src) src = String(img.src);
        imgs.push(src.slice(0, 180));
      }
    } catch (e3) {
      imgs = [];
    }
  }
  return { outerHTML: html, imgs: imgs, containerFound: !!container, formFound: !!container };
}

function buildBjhPageFn(source, callExpr) {
  return new Function("cfg", "var fn = (" + source + ");\n" + callExpr);
}

/**
 * 轮询 .form-cover 第 1 个 cover-container 是否已有横版封面。
 * 超时不点击发布/存草稿。默认错误不打 noRetry。
 * options.createError 用于自定义封面的「阶段=…」文案。
 */
export async function waitForBjhHorizontalCover(page, options) {
  const timeoutMs =
    options && options.timeoutMs != null ? options.timeoutMs : BJH_COVER_READY_TIMEOUT_MS;
  const intervalMs =
    options && options.intervalMs != null ? options.intervalMs : BJH_COVER_READY_INTERVAL_MS;
  const createError =
    options && typeof options.createError === "function"
      ? options.createError
      : createBjhCoverNotReadyError;
  const selectors = BJH_COVER_SELECTORS;
  const checkFn = buildBjhPageFn(
    bjhCoverReadyState.toString(),
    "return fn(document, cfg);"
  );
  const diagFn = buildBjhPageFn(
    collectBjhCoverDiagnostics.toString(),
    "return fn(document, cfg);"
  );
  const deadline = Date.now() + Math.max(0, timeoutMs);
  console.log(
    `[bjh][cover] 等待横版封面就绪（间隔 ${intervalMs}ms，最长 ${Math.round(timeoutMs / 1000)}s）`
  );
  let last = null;
  while (true) {
    last = await page.evaluate(checkFn, selectors);
    if (last && last.ready) {
      console.log(`[bjh][cover] 横版封面已就绪 reason=${last.reason}`);
      return last;
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(intervalMs);
  }
  let diag = null;
  try {
    diag = await page.evaluate(diagFn, selectors);
  } catch (e) {
    console.warn(
      `[bjh][cover] 采集封面区诊断失败: ${(e && e.message) || e}`
    );
  }
  const html = diag && diag.outerHTML ? String(diag.outerHTML).slice(0, 1500) : "";
  const imgs = diag && diag.imgs ? diag.imgs : (last && last.imgs) || [];
  console.warn(`[bjh][cover] 封面未就绪，封面区 outerHTML=${html}`);
  console.warn(`[bjh][cover] 封面未就绪，img 列表=${JSON.stringify(imgs)}`);
  throw createError();
}

/**
 * 轮询 .form-cover 第 2 个 cover-container（竖版 3:4）是否已落成。
 * 若传入 previousSrc（横版上传后被平台自动回填的旧竖版图），需等到 src 相对 previousSrc 发生变化。
 */
export async function waitForBjhVerticalCover(page, options) {
  const timeoutMs =
    options && options.timeoutMs != null
      ? options.timeoutMs
      : BJH_CUSTOM_COVER_READY_TIMEOUT_MS;
  const intervalMs =
    options && options.intervalMs != null ? options.intervalMs : 500;
  const previousSrc = String((options && options.previousSrc) || "").trim();
  const createError =
    options && typeof options.createError === "function"
      ? options.createError
      : () => createBjhCustomCoverFailedError("竖版封面落成");
  const selectors = BJH_COVER_SELECTORS;
  const checkFn = buildBjhPageFn(
    bjhVerticalCoverReadyState.toString(),
    "return fn(document, cfg);"
  );
  const diagFn = buildBjhPageFn(
    collectBjhCoverDiagnostics.toString(),
    "return fn(document, cfg);"
  );
  const deadline = Date.now() + Math.max(0, timeoutMs);
  console.log(
    `[bjh][cover] 等待竖版封面(3:4)就绪（间隔 ${intervalMs}ms，最长 ${Math.round(
      timeoutMs / 1000
    )}s${previousSrc ? "，要求 src 相对旧图变化" : ""}）`
  );
  let last = null;
  while (true) {
    last = await page.evaluate(checkFn, selectors);
    const changed = Boolean(
      last && last.ready && (!previousSrc || (last.primarySrc && last.primarySrc !== previousSrc))
    );
    if (changed) {
      console.log(
        `[bjh][cover] 竖版封面(3:4)已就绪 reason=${last.reason} src=${String(
          last.primarySrc || ""
        ).slice(0, 120)}`
      );
      return last;
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(intervalMs);
  }
  let diag = null;
  try {
    diag = await page.evaluate(diagFn, selectors);
  } catch (e) {
    console.warn(
      `[bjh][cover] 采集竖版封面区诊断失败: ${(e && e.message) || e}`
    );
  }
  const html = diag && diag.outerHTML ? String(diag.outerHTML).slice(0, 1500) : "";
  const imgs = diag && diag.imgs ? diag.imgs : (last && last.imgs) || [];
  console.warn(`[bjh][cover] 竖版封面未就绪，封面区 outerHTML=${html}`);
  console.warn(`[bjh][cover] 竖版封面未就绪，img 列表=${JSON.stringify(imgs)}`);
  throw createError();
}

/**
 * 没给封面：等「智能推荐封面」出现非 placeholder 的图（≤90s），点第 1 张，
 * 再按横版 cover-container 判定。仍不就绪则抛可重试错误，不点发布。
 */
export async function waitForBjhSmartRecommendCover(page, options) {
  const timeoutMs =
    options && options.timeoutMs != null ? options.timeoutMs : BJH_COVER_READY_TIMEOUT_MS;
  const intervalMs =
    options && options.intervalMs != null ? options.intervalMs : BJH_COVER_READY_INTERVAL_MS;
  const selectors = BJH_COVER_SELECTORS;
  const smartFn = buildBjhPageFn(
    bjhSmartRecommendState.toString(),
    "return fn(document, cfg);"
  );
  const clickFn = buildBjhPageFn(
    clickBjhSmartRecommendCover.toString(),
    "return fn(document, cfg);"
  );
  const checkFn = buildBjhPageFn(
    bjhCoverReadyState.toString(),
    "return fn(document, cfg);"
  );
  const diagFn = buildBjhPageFn(
    collectBjhCoverDiagnostics.toString(),
    "return fn(document, cfg);"
  );
  const deadline = Date.now() + Math.max(0, timeoutMs);
  console.log(
    `[bjh][cover] 未提供自定义封面，等待智能推荐封面（最长 ${Math.round(timeoutMs / 1000)}s）`
  );
  let clicked = false;
  let last = null;
  while (true) {
    if (!clicked) {
      const smart = await page.evaluate(smartFn, selectors);
      if (smart && smart.ready) {
        const res = await page.evaluate(clickFn, selectors);
        clicked = !!(res && res.clicked);
        console.log(
          `[bjh][cover] 点击智能推荐第 1 张 clicked=${clicked} src=${
            (res && res.src) || ""
          }`
        );
      }
    }
    if (clicked) {
      last = await page.evaluate(checkFn, selectors);
      if (last && last.ready) {
        console.log(`[bjh][cover] 横版封面已就绪 reason=${last.reason}`);
        return last;
      }
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(intervalMs);
  }
  let diag = null;
  try {
    diag = await page.evaluate(diagFn, selectors);
  } catch (e) {
    console.warn(`[bjh][cover] 采集封面区诊断失败: ${(e && e.message) || e}`);
  }
  const html = diag && diag.outerHTML ? String(diag.outerHTML).slice(0, 1500) : "";
  const imgs = diag && diag.imgs ? diag.imgs : (last && last.imgs) || [];
  console.warn(`[bjh][cover] 封面未就绪，封面区 outerHTML=${html}`);
  console.warn(`[bjh][cover] 封面未就绪，img 列表=${JSON.stringify(imgs)}`);
  throw createBjhCoverNotReadyError();
}

/**
 * 有横封面用 4:3→16:9 模糊补边，只有竖封面用竖图→16:9。
 * 复用 coverCompat 的 1920×1080 生成。生成失败且原图还在时回退原图，不中止到这一步。
 */
export async function resolveBjh16x9CoverFile({
  coverPath = "",
  coverPathH = "",
  horizontalCoverPath = "",
} = {}) {
  const rawH = String(horizontalCoverPath || coverPathH || "").trim();
  const rawV = String(coverPath || "").trim();
  const source = rawH || rawV;
  const sourceKind = rawH ? "coverPathH" : rawV ? "coverPath" : "";
  if (!source) {
    return {
      ok: false,
      coverPath: "",
      generated: false,
      sourceKind: "",
      reason: "未提供封面",
    };
  }
  let gen = null;
  try {
    if (typeof coverCompat.resolveBlbl16x9Cover === "function") {
      gen = await coverCompat.resolveBlbl16x9Cover({
        coverPath: rawV,
        coverPathH: rawH,
      });
    }
  } catch (e) {
    gen = { ok: false, reason: (e && e.message) || String(e) };
  }
  if (gen && gen.ok && gen.coverPath && fs.existsSync(gen.coverPath)) {
    return {
      ok: true,
      coverPath: gen.coverPath,
      generated: gen.generated !== false,
      sourceKind: gen.sourceKind || sourceKind,
    };
  }
  try {
    if (fs.existsSync(source) && fs.statSync(source).isFile()) {
      console.warn(
        `[bjh][cover] 16:9 生成未成功，回退上传原图: ${
          (gen && gen.reason) || "无生成结果"
        }`
      );
      return {
        ok: true,
        coverPath: source,
        generated: false,
        sourceKind,
        reason: (gen && gen.reason) || "",
      };
    }
  } catch (e) {
    /* 原图也读不到，下面统一当生成失败 */
  }
  return {
    ok: false,
    coverPath: "",
    generated: false,
    sourceKind,
    reason: (gen && gen.reason) || `封面文件不存在: ${source}`,
  };
}

/**
 * 解析百家号竖版封面（3:4，1080×1440）：
 * 复用 coverCompat.normalizeCoverForUpload（已是 1080×1440 jpg/png 免重编码透传）。
 */
export async function resolveBjh3x4CoverFile({ coverPath = "" } = {}) {
  const rawV = String(coverPath || "").trim();
  if (!rawV) {
    return {
      ok: false,
      coverPath: "",
      normalized: false,
      reason: "未提供竖版封面",
    };
  }
  try {
    if (!fs.existsSync(rawV) || !fs.statSync(rawV).isFile()) {
      return {
        ok: false,
        coverPath: "",
        normalized: false,
        reason: `竖版封面文件不存在: ${rawV}`,
      };
    }
  } catch (e) {
    return {
      ok: false,
      coverPath: "",
      normalized: false,
      reason: (e && e.message) || `竖版封面文件不可读: ${rawV}`,
    };
  }
  let normalizedPath = rawV;
  try {
    if (typeof coverCompat.normalizeCoverForUpload === "function") {
      normalizedPath = await coverCompat.normalizeCoverForUpload(rawV);
    }
  } catch (e) {
    console.warn(
      `[bjh][cover] 3:4 竖版封面归一失败，回退原图: ${(e && e.message) || e}`
    );
    normalizedPath = rawV;
  }
  return {
    ok: true,
    coverPath: normalizedPath || rawV,
    normalized: normalizedPath !== rawV,
  };
}

function readBjhProvidedCover(data) {
  const from = (obj, key) => String((obj && obj[key]) || "").trim();
  return {
    coverPath:
      from(data && data.data, "coverPath") ||
      from(data && data.publishOptions, "coverPath"),
    coverPathH:
      from(data && data.data, "horizontalCoverPath") ||
      from(data && data.data, "coverPathH") ||
      from(data && data.publishOptions, "horizontalCoverPath") ||
      from(data && data.publishOptions, "coverPathH"),
  };
}

// —— 封面弹窗辅助（在页面里执行，函数需自包含）——
function isBjhCoverModalOpen() {
  const wraps = [...document.querySelectorAll(".cheetah-modal-wrap")];
  return wraps.some((w) => {
    const r = w.getBoundingClientRect();
    const st = getComputedStyle(w);
    if (r.width <= 0 || r.height <= 0 || st.display === "none" || st.visibility === "hidden") return false;
    return /封面截取|竖版封面|横版封面|封面预览/.test(w.innerText || w.textContent || "");
  });
}
function isBjhCoverModalOpenNegated() {
  const wraps = [...document.querySelectorAll(".cheetah-modal-wrap")];
  return !wraps.some((w) => {
    const r = w.getBoundingClientRect();
    const st = getComputedStyle(w);
    if (r.width <= 0 || r.height <= 0 || st.display === "none" || st.visibility === "hidden") return false;
    return /封面截取|竖版封面|横版封面|封面预览/.test(w.innerText || w.textContent || "");
  });
}
function locateBjhCoverModalConfirm() {
  const wraps = [...document.querySelectorAll(".cheetah-modal-wrap")].filter((w) => {
    const r = w.getBoundingClientRect();
    const st = getComputedStyle(w);
    return (
      r.width > 0 &&
      r.height > 0 &&
      st.display !== "none" &&
      st.visibility !== "hidden" &&
      /封面截取|竖版封面|横版封面|封面预览/.test(w.innerText || w.textContent || "")
    );
  });
  const wrap = wraps[wraps.length - 1];
  if (!wrap) return { ok: false, reason: "no-cover-modal" };
  const btn = [...wrap.querySelectorAll("button")].find(
    (b) => String(b.innerText || b.textContent || "").replace(/\s+/g, "") === "确定"
  );
  if (!btn) return { ok: false, reason: "no-confirm" };
  if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return { ok: false, reason: "disabled" };
  if (typeof btn.scrollIntoView === "function") btn.scrollIntoView({ block: "center" });
  const r = btn.getBoundingClientRect();
  return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
}
async function dismissBjhFloatingPopups(page) {
  try {
    await page.evaluate(() => {
      const el = document.activeElement;
      if (el && el !== document.body && typeof el.blur === "function") el.blur();
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  } catch (e) {
    console.log("[bjh][cover] 收起浮层失败（忽略）:", (e && e.message) || e);
  }
}
// 弹窗已开时不能按 Esc（会关掉封面弹窗），只让焦点离开输入框，并点弹窗标题区收起联想下拉。
async function dismissBjhSuggestionInModal(page) {
  try {
    const pt = await page.evaluate(() => {
      const el = document.activeElement;
      if (el && el !== document.body && typeof el.blur === "function") el.blur();
      const wrap = [...document.querySelectorAll(".cheetah-modal-wrap")].filter((w) => {
        const r = w.getBoundingClientRect();
        const st = getComputedStyle(w);
        return (
          r.width > 0 &&
          r.height > 0 &&
          st.display !== "none" &&
          st.visibility !== "hidden" &&
          /封面截取|竖版封面|横版封面|封面预览/.test(w.innerText || w.textContent || "")
        );
      }).pop();
      const title =
        wrap &&
        [...wrap.querySelectorAll("*")].find(
          (n) =>
            n.children.length === 0 &&
            /^(?:封面截取|竖版封面|横版封面|封面预览)/.test((n.textContent || "").trim())
        );
      if (!title) return null;
      const r = title.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (pt) await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(300);
  } catch (e) {
    console.log("[bjh][cover] 收起弹窗内浮层失败（忽略）:", (e && e.message) || e);
  }
}

async function confirmBjhCoverModal(page, { logTag = "封面", onStage } = {}) {
  const clickFn = buildBjhPageFn(
    clickBjhCoverModalConfirm.toString(),
    "return fn(document, cfg);"
  );
  // 只认可见封面弹窗；点「确定」用真实鼠标，弹窗没关就收起浮层再点，最多 4 次。
  let clickedOnce = false;
  let closed = false;
  for (let attempt = 1; attempt <= 4 && !closed; attempt++) {
    await page.waitForTimeout(attempt === 1 ? 800 : 1500);
    if (attempt > 1) await dismissBjhSuggestionInModal(page);
    const target = await page.evaluate(locateBjhCoverModalConfirm);
    if (target && target.ok) {
      clickedOnce = true;
      await page.mouse.click(target.x, target.y);
      console.log(`[bjh][cover] 第 ${attempt} 次真实点击${logTag}弹窗「确定」`);
    } else if (target && target.reason === "no-confirm") {
      // 封面弹窗在但按钮文本没对上：退回旧的按文本点击（只在确有封面弹窗时）。
      const clicked = await page.evaluate(clickFn, BJH_COVER_SELECTORS);
      if (clicked && clicked.clicked) clickedOnce = true;
      console.log(
        `[bjh][cover] 第 ${attempt} 次按文本点击「确定」 定位=${target && target.reason} clicked=${!!(clicked && clicked.clicked)}`
      );
    } else {
      // 没有可见封面弹窗或「确定」禁用：不点任何其它弹窗，等下一轮。
      console.log(`[bjh][cover] 第 ${attempt} 次未点击 定位=${target && target.reason}`);
    }
    const gone = Date.now() + 2500;
    while (Date.now() < gone) {
      if (!(await page.evaluate(isBjhCoverModalOpen))) {
        closed = true;
        break;
      }
      await page.waitForTimeout(250);
    }
  }
  if (!clickedOnce) {
    throw new Error("封面对话框里没有文字为「确定」的按钮");
  }
  if (typeof onStage === "function") onStage("closed");
  if (!closed) {
    await page.waitForFunction(isBjhCoverModalOpenNegated, {
      timeout: BJH_COVER_MODAL_GONE_MS,
    });
  }
}

async function findBjhCoverBoxInput(page, boxIndex) {
  if (typeof page.evaluateHandle === "function") {
    try {
      const handle = await page.evaluateHandle(
        (cfg, idx) => {
          const form = document.querySelector(cfg.formCoverSelector || ".form-cover");
          if (!form) return null;
          const boxes = form.querySelectorAll(
            cfg.coverContainerSelector || '[class*="cover-container"]'
          );
          const box = boxes && boxes[idx];
          if (!box) return null;
          return (
            box.querySelector(cfg.coverFileInputSelector || 'input[name="media"][type="file"]') ||
            box.querySelector('input[type="file"]') ||
            null
          );
        },
        BJH_COVER_SELECTORS,
        boxIndex
      );
      const el = handle && typeof handle.asElement === "function" ? handle.asElement() : null;
      if (el && typeof el.uploadFile === "function") return el;
    } catch (_) {
      /* 回退到 $$ 查询 */
    }
  }
  if (typeof page.$$ === "function") {
    const inputs = await page.$$(BJH_COVER_SELECTORS.horizontalCoverInputSelector);
    const cand = inputs && inputs[boxIndex];
    if (cand && typeof cand.uploadFile === "function") return cand;
  }
  // 兜底（仅第 2 个竖版槽位）：横版落成后若第 2 个槽位把 input 收进「更换封面」交互层，先点击槽位触发后再查 input
  if (boxIndex === 1 && typeof page.evaluate === "function" && typeof page.evaluateHandle === "function") {
    try {
      const triggered = await page.evaluate((cfg) => {
        const form = document.querySelector(cfg.formCoverSelector || ".form-cover");
        if (!form) return false;
        const boxes = form.querySelectorAll(
          cfg.coverContainerSelector || '[class*="cover-container"]'
        );
        const box = boxes && boxes[1];
        if (!box) return false;
        const trigger =
          box.querySelector('[data-testid="select-cover"]') ||
          Array.from(box.querySelectorAll("button, span, a, div")).find((n) =>
            /更换封面|选择封面|编辑封面|上传封面/.test(String(n.textContent || "").replace(/\s+/g, ""))
          ) ||
          box;
        if (trigger && typeof trigger.click === "function") {
          trigger.click();
          return true;
        }
        return false;
      }, BJH_COVER_SELECTORS);
      if (triggered) {
        await page.waitForTimeout(600);
        const retryHandle = await page.evaluateHandle((cfg) => {
          const form = document.querySelector(cfg.formCoverSelector || ".form-cover");
          const boxes = form
            ? form.querySelectorAll(cfg.coverContainerSelector || '[class*="cover-container"]')
            : [];
          const box = boxes && boxes[1];
          if (box) {
            const inp =
              box.querySelector(cfg.coverFileInputSelector || 'input[name="media"][type="file"]') ||
              box.querySelector('input[type="file"]');
            if (inp) return inp;
          }
          const modals = Array.from(
            document.querySelectorAll(cfg.modalSelector || ".cheetah-modal-wrap")
          ).filter((w) => {
            const r = w.getBoundingClientRect();
            const st = getComputedStyle(w);
            return r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden";
          });
          const activeModal = modals[modals.length - 1];
          if (activeModal) {
            return (
              activeModal.querySelector(
                cfg.coverFileInputSelector || 'input[name="media"][type="file"]'
              ) || activeModal.querySelector('input[type="file"]')
            );
          }
          return null;
        }, BJH_COVER_SELECTORS);
        const el =
          retryHandle && typeof retryHandle.asElement === "function"
            ? retryHandle.asElement()
            : null;
        if (el && typeof el.uploadFile === "function") return el;
      }
    } catch (_) {
      /* 由外层按缺失处理 */
    }
  }
  return null;
}

/**
 * 百家号自定义封面（双槽位：横版 16:9 + 竖版 3:4）：
 * 1) 横版 16:9：有 coverPathH 优先用 coverPathH（已是 1920×1080 直接透传，否则归一/补边为 1920×1080），
 *    无 coverPathH 用 coverPath 生成 1920×1080；上传到第 1 个 cover-container，确认弹窗并等横版落成。
 * 2) 竖版 3:4：当提供了 coverPath 时，归一为 1080×1440 后上传到第 2 个 cover-container，
 *    确认弹窗并等第 2 个槽位 img 相对上传前更新（避免保留平台按横版自动裁切的错图）。
 * 任一步失败抛「阶段=…」，不点发布、不带 noRetry。
 */
export async function setBjhCustomCover(page, paths, options) {
  const coverPath = String((paths && paths.coverPath) || "").trim();
  const coverPathH = String(
    (paths && (paths.horizontalCoverPath || paths.coverPathH)) || ""
  ).trim();
  const readyTimeoutMs =
    options && options.readyTimeoutMs != null
      ? options.readyTimeoutMs
      : BJH_CUSTOM_COVER_READY_TIMEOUT_MS;
  const intervalMs =
    options && options.intervalMs != null ? options.intervalMs : 500;
  const modalAppearMs =
    options && options.modalAppearMs != null
      ? options.modalAppearMs
      : BJH_COVER_MODAL_APPEAR_MS;
  let stage = "生成封面";
  try {
    const resolved = await resolveBjh16x9CoverFile({ coverPath, coverPathH });
    if (!resolved.ok || !resolved.coverPath) {
      throw new Error(resolved.reason || "生成 16:9 封面失败");
    }
    const uploadPath = path.resolve(resolved.coverPath);
    console.log(
      `[bjh][cover] 上传横版自定义封面(16:9) source=${resolved.sourceKind} generated=${!!resolved.generated} file=${uploadPath}`
    );

    stage = "上传封面";
    // 真机 2026-12-02：简介里的话题联想下拉（# 善有善报 # …）浮在封面弹窗上，
    // 「确定」点了弹窗不关。先让输入框失焦、按 Esc 收起下拉（此时还没有弹窗）。
    await dismissBjhFloatingPopups(page);
    const input = await findBjhCoverBoxInput(page, 0);
    if (!input || typeof input.uploadFile !== "function") {
      throw new Error("未找到横版封面 input[name=media]");
    }
    await input.uploadFile(uploadPath);

    stage = "等待封面对话框";
    await page.waitForSelector(BJH_COVER_SELECTORS.modalSelector, {
      visible: true,
      timeout: modalAppearMs,
    });

    stage = "确认封面";
    await confirmBjhCoverModal(page, {
      logTag: "封面",
      onStage: (s) => {
        if (s === "closed") stage = "封面对话框关闭";
      },
    });

    stage = "横版封面落成";
    const horizontalState = await waitForBjhHorizontalCover(page, {
      timeoutMs: readyTimeoutMs,
      intervalMs,
      createError: () => createBjhCustomCoverFailedError(stage),
    });

    // 若未提供竖版封面 coverPath（只传了 coverPathH），仅设横版即返回
    if (!coverPath) {
      return horizontalState;
    }

    // 第 2 步：上传 3:4 竖版封面到第 2 个 cover-container
    stage = "准备竖版封面";
    const verticalResolved = await resolveBjh3x4CoverFile({ coverPath });
    if (!verticalResolved.ok || !verticalResolved.coverPath) {
      throw new Error(verticalResolved.reason || "准备 3:4 竖版封面失败");
    }
    const verticalUploadPath = path.resolve(verticalResolved.coverPath);

    stage = "上传竖版封面";
    const verticalInput = await findBjhCoverBoxInput(page, 1);
    if (!verticalInput || typeof verticalInput.uploadFile !== "function") {
      if (!coverPathH) {
        // 仅传单张 coverPath 且页面/测试环境没有第 2 个封面槽位时，不阻断已有横版流程
        console.log("[bjh][cover] 未检测到第 2 个竖版封面槽位，保持已落成的横版封面");
        return horizontalState;
      }
      throw new Error("未找到竖版封面(3:4)第 2 个 input[name=media]");
    }

    // 记录上传竖版前第 2 个槽位已有 src（横版确认后平台会自动回填一张裁切图到第 2 槽位）
    const checkVerticalFn = buildBjhPageFn(
      bjhVerticalCoverReadyState.toString(),
      "return fn(document, cfg);"
    );
    let beforeVerticalSrc = "";
    try {
      const beforeVertical = await page.evaluate(checkVerticalFn, BJH_COVER_SELECTORS);
      beforeVerticalSrc = (beforeVertical && beforeVertical.primarySrc) || "";
    } catch (_) {
      beforeVerticalSrc = "";
    }

    console.log(
      `[bjh][cover] 上传竖版自定义封面(3:4) normalized=${!!verticalResolved.normalized} file=${verticalUploadPath}`
    );
    await dismissBjhFloatingPopups(page);
    await verticalInput.uploadFile(verticalUploadPath);

    stage = "等待竖版封面对话框";
    let verticalModalAppeared = false;
    let verticalDirectUpdated = false;
    const modalDeadline = Date.now() + Math.max(0, modalAppearMs);
    while (true) {
      if (await page.evaluate(isBjhCoverModalOpen)) {
        verticalModalAppeared = true;
        break;
      }
      try {
        const curV = await page.evaluate(checkVerticalFn, BJH_COVER_SELECTORS);
        if (
          curV &&
          curV.ready &&
          curV.primarySrc &&
          curV.primarySrc !== beforeVerticalSrc
        ) {
          verticalDirectUpdated = true;
          break;
        }
      } catch (_) {
        /* 忽略瞬态查询异常 */
      }
      if (Date.now() >= modalDeadline) break;
      await page.waitForTimeout(200);
    }

    if (verticalModalAppeared) {
      stage = "确认竖版封面";
      await confirmBjhCoverModal(page, {
        logTag: "竖版封面",
        onStage: (s) => {
          if (s === "closed") stage = "竖版封面对话框关闭";
        },
      });
    } else if (verticalDirectUpdated) {
      console.log("[bjh][cover] 竖版封面上传后直接落成（未弹出裁剪框）");
    } else {
      throw new Error("上传竖版封面后未见封面裁剪弹窗，且槽位图片未更新");
    }

    stage = "竖版封面落成";
    const verticalState = await waitForBjhVerticalCover(page, {
      previousSrc: beforeVerticalSrc,
      timeoutMs: readyTimeoutMs,
      intervalMs,
      createError: () => createBjhCustomCoverFailedError(stage),
    });

    return {
      ...horizontalState,
      verticalReady: !!verticalState.ready,
      verticalSrc: verticalState.primarySrc || "",
    };
  } catch (e) {
    if (e && e.bjhCoverNotReady) throw e;
    console.warn(
      `[bjh][cover] 自定义封面失败 阶段=${stage}: ${(e && e.message) || e}`
    );
    throw createBjhCustomCoverFailedError(stage);
  }
}

/**
 * 发布/存草稿前设置封面。有自定义图走上传；没有则点智能推荐。
 * 失败不点提交按钮。
 */
export async function ensureBjhCoverBeforeSubmit(page, data) {
  const provided = readBjhProvidedCover(data);
  if (provided.coverPath || provided.coverPathH) {
    console.log(
      `[bjh][cover] 使用自定义封面 coverPathH=${provided.coverPathH ? "yes" : "no"} coverPath=${
        provided.coverPath ? "yes" : "no"
      }`
    );
    return setBjhCustomCover(page, provided);
  }
  return waitForBjhSmartRecommendCover(page);
}

export default async function (page, data, window, event) {
  // 发布模式下一旦派发过点击，后续任何异常都无法排除已发出 → 外层不得整体重试（宁漏勿重）
  let bjhClickDispatched = false;
  const text = buildPlatformVideoTextDetailed("百家号", data.data || {});
  const wantDesc = text.description || text.ksFillText || text.title || "";
  const bjhRuleAdjustments = mergeRuleAdjustments(
    data.ruleAdjustments || (data.data && data.data.ruleAdjustments),
    text.adjustments
  );
  const bjhAdjSummary = formatRuleAdjustmentsSummary(bjhRuleAdjustments);
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;
  // 使用try-catch包装所有可能出错的操作
  try {
    await page.waitForTimeout(2000);
    // 百家号新版页面把上传 input 挂到了 .pages-videoV2-index 下；
    // 兼容老版 .video-main-container：用 OR 选择器一起等。
    const UPLOAD_SELECTORS = [
      '.pages-videoV2-index input[type="file"]',
      '.video-main-container input[type="file"]',
    ];
    const combinedSelector = UPLOAD_SELECTORS.join(", ");
    await page.waitForSelector(combinedSelector, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const uploadInputs = await page.$$(combinedSelector);
    if (!uploadInputs.length) throw new Error("未找到百家号上传 input");
    const uploadFileHandle = uploadInputs[0];
    await uploadFileHandle.uploadFile(path.resolve(data.filePath));
    console.log(`[bjh] 已通过 ${combinedSelector} 上传文件`);
  } catch (err) {
    console.error("文件上传失败:", err);
    // 不抛出错误，继续执行后续步骤
  }

  // 表单填写（作品描述 + 创作声明）与提交统一纳入顶层失败上报，
  // 确保描述写入/校验等确定性失败立即带 noRetry:true 中止，不触发外层 5 次重复上传。
  try {
    console.log("[bjh] 等待发布表单就绪...");
    // 上传完成后页面会重渲染，先等"创作声明" input 出现，作为表单完整渲染的信号
    try {
      await page.waitForSelector('input[placeholder="请选择创作声明"]', {
        visible: true,
        timeout: 60 * 1000,
      });
      console.log("[bjh] 发布表单已就绪（声明 input 已出现）");
    } catch (_) {
      console.warn("[bjh] 等待声明 input 超时，按当前 DOM 继续尝试找作品描述框");
    }
    // 再等一拍，避免 transition 过程中 DOM 还在变
    await page.waitForTimeout(800);

    // 打印页面上所有 input / textarea / contenteditable，便于定位表单真实选择器
    const fieldDump = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll("input")].map((el) => ({
        tag: "input",
        id: el.id || "",
        placeholder: el.placeholder || "",
        type: el.type || "",
        maxlength: el.getAttribute("maxlength") || "",
        readonly: el.readOnly,
      }));
      const textareas = [...document.querySelectorAll("textarea")].map(
        (el) => ({
          tag: "textarea",
          id: el.id || "",
          placeholder: el.placeholder || "",
          maxlength: el.getAttribute("maxlength") || "",
          readonly: el.readOnly,
          class: el.className || "",
        })
      );
      const editables = [
        ...document.querySelectorAll('[contenteditable="true"]'),
      ].map((el) => ({
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        class: el.className || "",
        placeholder:
          el.getAttribute("data-placeholder") ||
          el.getAttribute("placeholder") ||
          "",
        text: (el.textContent || "").slice(0, 60),
      }));
      return { inputs, textareas, editables };
    });
    console.log("[bjh] inputs:", JSON.stringify(fieldDump.inputs));
    console.log("[bjh] textareas:", JSON.stringify(fieldDump.textareas));
    console.log("[bjh] contenteditable:", JSON.stringify(fieldDump.editables));

    try {
      await page.waitForSelector(BJH_DESC_SELECTOR, { timeout: 20 * 1000 });
    } catch (_) {
      throw createBjhDeterministicError(
        "未找到百家号作品描述 contenteditable 编辑器（确定性失败：页面可能改版，不再重试）",
        "BJH_DESC_EDITOR_MISSING"
      );
    }

    await fillBjhDescription(page, wantDesc);
    console.log("[bjh] 作品描述已写入并通过严格校验");

    // 作品描述填完后立即选择创作声明（必须声明）
    try {
      console.log("选择创作声明");
      await selectBjhCreativeStatement(page, data);
    } catch (e) {
      console.warn("百家号创作声明选择未完成:", e?.message || e);
    }

    // 等待 .upload-step-progress  .progress-container.uploading 消失
    // 用 pollPageUntil 替代 waitForSelector，避免 puppeteer 默认 protocolTimeout
    // (约 180s) 在弱网/大文件下把 CDP Runtime.callFunctionOn 提前砍掉。
    await pollPageUntil(
      page,
      () =>
        !document.querySelector(
          ".upload-step-progress .progress-container.uploading"
        ),
      WAIT_UPLOAD_PROCESSING_MS,
      2000,
      "等待百家号视频上传完成超时"
    );
    await page.waitForTimeout(1000);

    const actionText = isDraftMode ? "存草稿" : "发布";

    // 草稿 / 发布 二选一点击，不能两个都点（先点存草稿会改变页面状态，发布按钮就摸不到了）
    try {
      await waitForBjhActionButtonReady(page, actionText);
    } catch (waitErr) {
      const btnState = await getBjhActionButtonState(page, actionText);
      console.log(`[bjh] ${actionText}按钮状态:`, JSON.stringify(btnState));
      if (btnState.found && btnState.disabled) {
        throw new Error(
          `${actionText}按钮不可用（视频质量不足或未满足发布条件），请在本页查看原因`
        );
      }
      throw waitErr;
    }

    // 基于操作区容器左上角的固定偏移量点击：
    //   存草稿：left 500px, top 30px
    //   发布：  left 700px, top 30px
    const opRoot = await page.$(".op-list.op-list-wrap-videoV2");
    const box = opRoot ? await opRoot.boundingBox() : null;
    if (!box)
      throw new Error(
        "未找到百家号操作区容器或无 boundingBox (.op-list .op-list-wrap-videoV2)"
      );
    console.log(
      "[bjh] 操作区 box=",
      JSON.stringify({ x: box.x, y: box.y, w: box.width, h: box.height })
    );

    const cx = box.x + (isDraftMode ? 500 : 700);
    const cy = box.y + 30;

    // 点击前先等视频缩略图区的进度条消失，有则表示视频仍在上传中，等待最长 5 分钟。
    // 2026-12-01 真机校准：#cover-tabs-container 是视频缩略图，不是封面。封面看 .form-cover。
    const videoThumbSel = BJH_COVER_SELECTORS.videoThumbContainerSelector;
    const progressSel = BJH_COVER_SELECTORS.progressSelector;
    console.log(
      `[bjh] 检查视频是否仍在上传（${videoThumbSel} ${progressSel}）...`
    );
    await pollPageUntil(
      page,
      "(function(){" +
        "var container = document.querySelector(" +
        JSON.stringify(videoThumbSel) +
        ");" +
        "if (!container) return true;" +
        "return !container.querySelector(" +
        JSON.stringify(progressSel) +
        ");" +
        "})()",
      5 * 60 * 1000,
      2000,
      "等待百家号视频上传进度条消失超时"
    ).catch((e) =>
      console.warn("[bjh] 进度条等待超时，强行继续:", e?.message || e)
    );
    console.log("[bjh] 视频上传进度条已消失，开始设置封面");
    // 封面未就绪就不点发布/存草稿。这里抛普通 Error（bjhCoverNotReady），不打 noRetry：
    // 尚未点击，外层可按现有规则重试。与下面 bjhClickDispatched=true 之后的宁漏勿重区分开。
    await ensureBjhCoverBeforeSubmit(page, data);

    // 2026-11-22 线上事故：成功提示图标不是 info-circle 时被当失败，循环连点「发布」，
    // 同一视频被发了 5 次。规则（宁漏勿重）：发布与存草稿都只点一次，点过之后任何失败
    // 都不在本窗口重点、也不让外层重开窗口（catch 里带 noRetry），交用户核对后手动补发。
    const urlBefore = readPageUrl(page);
    // 视频解析完成后百家号可能把文件名回填进作品描述：先终检并清空重写，再等旧提示消失，
    // 最后只读复核；若等待期间又被回填，清空重写后再等一次提示消失，确保点击前内容完全一致。
    await ensureBjhDescription(page, wantDesc);
    const waitToastHidden = () =>
      page
        .waitForSelector(".cheetah-message.cheetah-message-top", {
          hidden: true,
          timeout: 8000,
        })
        .then(() => true)
        .catch(() => false);
    let staleToastBefore = !(await waitToastHidden());
    const descSnapNow = await readBjhDescSnapshot(page).catch(() => ({
      found: false,
      rawText: "",
      normText: "",
      counterText: "",
    }));
    if (normBjhDesc(wantDesc) && !bjhDescOk(descSnapNow.rawText, wantDesc)) {
      console.warn(
        `[bjh][desc] 等待提示期间作品描述变为 ${JSON.stringify(
          descSnapNow.normText
        )}（计数器=${JSON.stringify(
          descSnapNow.counterText || "未读到"
        )}），重新清空写入`
      );
      await ensureBjhDescription(page, wantDesc);
      staleToastBefore = !(await waitToastHidden());
      const descSnapFinal = await readBjhDescSnapshot(page).catch(() => ({
        found: false,
        rawText: "",
        normText: "",
        counterText: "",
      }));
      if (!bjhDescOk(descSnapFinal.rawText, wantDesc)) {
        throw createBjhDeterministicError(
          `百家号作品描述点击前再次被页面改写（确定性失败，不再重试）：当前="${
            descSnapFinal.normText
          }"，期望="${normBjhDesc(wantDesc)}"，计数器="${
            descSnapFinal.counterText || "未读到"
          }"，已停止${isDraftMode ? "存草稿" : "发布"}`,
          "BJH_DESC_REWRITTEN_BEFORE_CLICK"
        );
      }
    }
    if (staleToastBefore) console.warn("[bjh] 点击前旧提示未消失，点击后读到的提示可能是残留");

    bjhClickDispatched = true;
    await page.mouse.click(cx, cy, { delay: 80 });
    console.log(
      `[bjh] 点击「${actionText}」at (${Math.round(cx)}, ${Math.round(cy)})（只点一次）`
    );

    // 未匹配话题弹窗：先点「自动匹配」；若页面仍停在编辑页（地址未变、无成功提示、发布按钮仍在），
    // 说明发布被弹窗拦下、并未发出，此时补点一次「发布」；再弹则点「不处理」照原文发布。最多补点一次。
    if (!isDraftMode) {
      const dlg1 = await clickBjhUnmatchedTopicDialog(page, "自动匹配", 3000);
      if (dlg1.found) {
        console.warn(`[bjh] 出现「未匹配的话题/@内容」弹窗，点击「自动匹配」 clicked=${dlg1.clicked}`);
        if (!dlg1.clicked) {
          throw createBjhDeterministicError(
            "百家号弹出「作品描述中存在未匹配的话题/@内容」，但没找到「自动匹配」按钮，未发布；请到页面手动处理",
            "BJH_UNMATCHED_TOPIC"
          );
        }
        let navigated = false;
        let successToast = false;
        const waitEnd = Date.now() + 8000;
        while (Date.now() < waitEnd) {
          await new Promise((r) => setTimeout(r, 500));
          if (readPageUrl(page) !== urlBefore) { navigated = true; break; }
          successToast = await page
            .evaluate(function () {
              var el = document.querySelector(".cheetah-message.cheetah-message-top");
              return !!el && /成功/.test(el.innerText || el.textContent || "");
            })
            .catch(() => false);
          if (successToast) break;
        }
        const stillOnForm =
          !navigated &&
          !successToast &&
          (await page
            .evaluate(function (x, y) {
              var el = document.elementFromPoint(x, y);
              var btn = el && el.closest ? el.closest("button") : null;
              return !!btn && /发布/.test(btn.innerText || btn.textContent || "");
            }, cx, cy)
            .catch(() => false));
        console.log(
          `[bjh] 自动匹配后: navigated=${navigated} successToast=${successToast} stillOnForm=${stillOnForm}`
        );
        if (stillOnForm) {
          const descAfter = await readBjhDescSnapshot(page).catch(() => null);
          console.log(
            `[bjh] 自动匹配后作品描述=${JSON.stringify(descAfter?.normText || "")} 计数器=${JSON.stringify(descAfter?.counterText || "")}`
          );
          await page.mouse.click(cx, cy, { delay: 80 });
          console.log(`[bjh] 自动匹配后补点「发布」一次`);
          const dlg2 = await clickBjhUnmatchedTopicDialog(page, "不处理", 3000);
          if (dlg2.found) {
            console.warn(`[bjh] 补点后仍弹未匹配话题弹窗，点击「不处理」 clicked=${dlg2.clicked}`);
            if (!dlg2.clicked) {
              throw createBjhDeterministicError(
                "百家号补点发布后仍弹「未匹配的话题/@内容」且找不到「不处理」按钮，未发布；请到页面手动处理",
                "BJH_UNMATCHED_TOPIC"
              );
            }
          }
        }
      }
    }

    let msg = null;
    try {
      const appeared = await page
        .waitForSelector(".cheetah-message.cheetah-message-top", {
          visible: true,
          timeout: 10000,
        })
        .then(() => true)
        .catch(() => false);
      if (appeared) {
        msg = await page.evaluate(function () {
          var el = document.querySelector(".cheetah-message.cheetah-message-top");
          if (!el) return null;
          var icon = el.querySelector('span[role="img"]');
          return {
            type: icon ? icon.getAttribute("aria-label") || "unknown" : "unknown",
            text: (el.innerText || el.textContent || "").trim().slice(0, 120),
          };
        });
      }
    } catch (readErr) {
      console.log(`[bjh] 读取提示出错（多半页面已跳转），视为已点击: ${readErr?.message || readErr}`);
      msg = null;
    }

    if (msg) console.log(`[bjh] 消息提示: type=${msg.type} text="${msg.text}"`);
    else console.log(`[bjh] 未读到提示，视为已点击`);
    if (msg && msg.type === "close-circle" && !/成功/.test(msg.text)) {
      const preValidation =
        !staleToastBefore &&
        /^(请|未)先?(添加|上传|填写|选择|设置|输入|完成)|不能为空|不能少于|不能超过/.test(
          msg.text || ""
        );
      throw new Error(
        preValidation
          ? `百家号点击「${actionText}」后出现校验提示：${msg.text}。未自动重试；请先到百家号后台核对是否已${isDraftMode ? "存成草稿" : "发出"}，确认没有再处理后手动重发`
          : `百家号点击「${actionText}」后出现失败提示：${msg.text || msg.type}。为防重复${isDraftMode ? "存草稿" : "发布"}未自动重试，请先到百家号后台核对是否已${isDraftMode ? "存成" : "发出"}再决定是否重发`
      );
    }

    console.log(
      isDraftMode ? "✅ 百家号视频已保存草稿" : "✅ 百家号视频上传成功"
    );
    const bjhBaseSuccessMsg = isDraftMode ? "保存草稿成功" : "上传成功";
    await replyPublishOutcome({
      page,
      data,
      window,
      event,
      urlBefore,
      isDraftMode,
      successMessage: bjhAdjSummary
        ? `${bjhBaseSuccessMsg}（规则调整：${bjhAdjSummary}）`
        : bjhBaseSuccessMsg,
      extraPayload:
        bjhRuleAdjustments.length > 0
          ? {
              ruleAdjustments: bjhRuleAdjustments,
              ruleAdjustmentsSummary: bjhAdjSummary,
            }
          : {},
    });
  } catch (err) {
    const failMessage = err?.message || "上传失败";
    const noRetry = bjhClickDispatched || isBjhNoRetryError(err);
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: failMessage,
      closeWindow: false,
      extraPayload:
        // 1) 发布/存草稿一旦派发过点击，任何失败（含「请添加横版封面」等校验提示）都不整体重试（宁漏勿重）；
        // 2) 作品描述写入/校验等确定性失败同样标记 noRetry，避免外层 5 次重复上传视频。
        // 3) 点击前封面闸门失败（bjhCoverNotReady）不在这里：没点过，noRetry 保持 false，允许外层重试。
        noRetry ? { noRetry: true } : {},
    });
    console.error("百家号发布失败:", err);
  }
}
