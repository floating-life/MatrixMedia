"use strict";

/**
 * 百家号发布前封面闸门（2026-12-01 真机校准：封面在 .form-cover，不是视频缩略图）。
 * 覆盖：第 1 个 cover-container 无 img / src 空 / data: / placeholder / 有效 img，
 * 竖版有图不能代替横版，视频缩略图区不能放行。
 * 智能推荐只点非 placeholder 的第 1 张。自定义封面失败带阶段、不带 noRetry。
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "test/.cache/bjh-cover-ready");
fs.mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, "bjh.cjs");
buildSync({
  entryPoints: [path.join(root, "src/main/services/upLoad/bjh.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  external: ["electron"],
});
delete require.cache[outfile];
const bjh = require(outfile);

const NOT_READY = "百家号封面未就绪（等待 90s），未点击发布，可安全重发";
const PICPROXY = "https://baijiahao.baidu.com/bjh/picproxy?param=horizontal";

class MiniEl {
  constructor(tag = "div") {
    this.tagName = String(tag || "div").toUpperCase();
    this.attrs = {};
    this.children = [];
    this.parentElement = null;
    this._text = "";
    this.rect = { x: 0, y: 0, left: 0, top: 0, width: 160, height: 90 };
    this.style = { backgroundImage: "" };
  }
  append(...kids) {
    for (const kid of kids) {
      if (!kid) continue;
      kid.parentElement = this;
      this.children.push(kid);
    }
    return this;
  }
  get className() {
    return String(this.attrs.class || "");
  }
  get id() {
    return String(this.attrs.id || "");
  }
  get src() {
    return this.getAttribute("src") == null ? "" : String(this.attrs.src);
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent || "").join("");
  }
  get outerHTML() {
    const attrs = [];
    if (this.id) attrs.push(`id="${this.id}"`);
    if (this.className) attrs.push(`class="${this.className}"`);
    if (this.getAttribute("src") != null) attrs.push(`src="${this.attrs.src}"`);
    if (this.style.backgroundImage) {
      attrs.push(`style="background-image: ${this.style.backgroundImage}"`);
    }
    const tag = this.tagName.toLowerCase();
    return `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>${this.textContent}</${tag}>`;
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  click() {
    this.clicked = (this.clicked || 0) + 1;
    if (typeof this.onClick === "function") this.onClick(this);
  }
  matchesSingle(simple) {
    const raw = String(simple || "").trim();
    if (!raw || raw === "*") return Boolean(raw);
    let rest = raw;
    const tagM = rest.match(/^([a-zA-Z][\w-]*)/);
    if (tagM) {
      if (this.tagName.toLowerCase() !== tagM[1].toLowerCase()) return false;
      rest = rest.slice(tagM[0].length);
    }
    if (rest.startsWith("#")) {
      const idM = rest.match(/^#([\w-]+)/);
      if (!idM || this.id !== idM[1]) return false;
      rest = rest.slice(idM[0].length);
    }
    for (const m of rest.matchAll(/\.((?:[\w-]+)+)/g)) {
      const cls = this.className.split(/\s+/).filter(Boolean);
      if (!cls.includes(m[1])) return false;
    }
    rest = rest.replace(/\.((?:[\w-]+)+)/g, "");
    const attrRe = /\[([\w-]+)(?:([*^$]?)=["']([^"']*)["'])?\]/g;
    for (const m of rest.matchAll(attrRe)) {
      const attr = m[1] === "class" ? this.className : this.getAttribute(m[1]);
      if (m[2] == null) {
        if (attr == null || attr === "") return false;
      } else if (m[2] === "*") {
        if (!String(attr || "").includes(m[3])) return false;
      } else if (m[2] === "^") {
        if (!String(attr || "").startsWith(m[3])) return false;
      } else if (m[2] === "") {
        if (String(attr || "") !== m[3]) return false;
      }
    }
    rest = rest.replace(attrRe, "");
    return rest.trim() === "";
  }
  matches(sel) {
    return String(sel || "")
      .split(",")
      .some((part) => this.matchesSingle(part.trim()));
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const child of n.children) {
        if (child.matches(sel)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}

function el(tag, props = {}, children = []) {
  const node = new MiniEl(tag);
  if (props.class) node.attrs.class = props.class;
  if (props.id) node.attrs.id = props.id;
  if (Object.prototype.hasOwnProperty.call(props, "src")) node.attrs.src = props.src;
  node._text = props.text || "";
  if (props.w != null || props.h != null) {
    node.rect = {
      ...node.rect,
      width: props.w == null ? node.rect.width : props.w,
      height: props.h == null ? node.rect.height : props.h,
    };
  }
  if (props.backgroundImage) node.style.backgroundImage = props.backgroundImage;
  if (typeof props.onClick === "function") node.onClick = props.onClick;
  for (const child of children) node.append(child);
  return node;
}

function formCover(children) {
  return el("div", { class: "form-item-line-content-cover form-cover" }, [
    el("div", { class: "form-label", text: "设置封面" }),
    el("div", { class: "form-inner-wrap" }, [
      el("div", { class: "coverWrap_main" }, children),
    ]),
    el("div", { class: "qualityTip_x", text: "优质横竖版封面，有助于获得更多流量" }),
  ]);
}

function coverBox(children) {
  return el("div", { class: "cover-container_box" }, children);
}

function docWith(container) {
  return el("document", {}, container ? [container] : []);
}

function ready(container) {
  return bjh.bjhCoverReadyState(docWith(container), bjh.BJH_COVER_SELECTORS);
}

function horizontalForm({ horizontal = [], vertical = [], smart = [] } = {}) {
  return formCover([
    coverBox(horizontal),
    coverBox(vertical),
    el("div", { class: "smartRecomCovers_list", text: "智能推荐封面" }, smart),
  ]);
}

function testFourCases() {
  const missingImg = ready(horizontalForm());
  assert.strictEqual(missingImg.ready, false);
  assert.strictEqual(missingImg.reason, "no-cover");
  assert.strictEqual(missingImg.formFound, true);
  assert.strictEqual(missingImg.containerFound, true);
  assert.strictEqual(missingImg.imgs.length, 0);

  const emptySrc = ready(
    horizontalForm({ horizontal: [el("img", { src: "", w: 221, h: 130 })] })
  );
  assert.strictEqual(emptySrc.ready, false, "src 为空不能算封面就绪");
  assert.strictEqual(emptySrc.reason, "empty-src");
  assert.strictEqual(emptySrc.imgs[0].usable, false);

  const good = ready(
    horizontalForm({
      horizontal: [el("img", { src: PICPROXY, w: 221, h: 130 })],
    })
  );
  assert.strictEqual(good.ready, true);
  assert.strictEqual(good.reason, "img");
  assert.strictEqual(good.imgs[0].src, PICPROXY);
  assert.strictEqual(good.verticalReady, false);

  const onlyVertical = ready(
    horizontalForm({
      vertical: [
        el("img", {
          src: "https://baijiahao.baidu.com/bjh/picproxy?param=vertical",
          w: 93,
          h: 130,
        }),
      ],
    })
  );
  assert.strictEqual(onlyVertical.ready, false, "只有竖版图不能放行");
  assert.strictEqual(onlyVertical.verticalReady, true);

  const both = ready(
    horizontalForm({
      horizontal: [el("img", { src: PICPROXY, w: 720, h: 405 })],
      vertical: [
        el("img", {
          src: "https://baijiahao.baidu.com/bjh/picproxy?param=vertical",
          w: 535,
          h: 713,
        }),
      ],
    })
  );
  assert.strictEqual(both.ready, true);
  assert.strictEqual(both.verticalReady, true);
  console.log("✓ 无 img / src 空 / 横版有效 img / 仅竖版不放行");
}

function testEmptyDataPlaceholderAndThumb() {
  const dataEmpty = ready(
    horizontalForm({
      horizontal: [
        el("img", {
          src: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
          w: 221,
          h: 130,
        }),
      ],
    })
  );
  assert.strictEqual(dataEmpty.ready, false, "data: 不能算封面就绪");
  assert.strictEqual(dataEmpty.reason, "data-uri");

  const blankData = ready(
    horizontalForm({
      horizontal: [el("img", { src: "data:,", w: 221, h: 130 })],
    })
  );
  assert.strictEqual(blankData.ready, false);

  const longData = ready(
    horizontalForm({
      horizontal: [
        el("img", {
          src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          w: 221,
          h: 130,
        }),
      ],
    })
  );
  assert.strictEqual(longData.ready, false, "任何 data: 都不算自定义封面已落成");

  const placeholder = ready(
    horizontalForm({
      horizontal: [
        el("img", {
          class: "placeholder",
          src: "https://baijiahao.baidu.com/bjh/picproxy?param=loading",
          w: 221,
          h: 130,
        }),
      ],
    })
  );
  assert.strictEqual(placeholder.ready, false);
  assert.strictEqual(placeholder.reason, "placeholder");

  const placeholderThenReal = ready(
    horizontalForm({
      horizontal: [
        el("img", { class: "placeholder", src: "https://example.com/p.png", w: 10, h: 10 }),
        el("img", { src: PICPROXY, w: 221, h: 130 }),
      ],
    })
  );
  assert.strictEqual(placeholderThenReal.ready, true);

  const backgroundOnly = ready(
    horizontalForm({
      horizontal: [
        el("div", {
          w: 221,
          h: 130,
          backgroundImage: 'url("https://baijiahao.baidu.com/bjh/picproxy?param=bg")',
        }),
      ],
    })
  );
  assert.strictEqual(backgroundOnly.ready, false, "只有背景图不算封面就绪");

  const thumb = ready(
    el("div", { id: "cover-tabs-container" }, [
      el("img", { src: "blob:https://baijiahao.baidu.com/video-thumb", w: 160, h: 90 }),
      el("div", { class: "cheetah-progress-inner", w: 0, h: 0 }),
    ])
  );
  assert.strictEqual(thumb.ready, false, "视频缩略图区不能当成封面");
  assert.strictEqual(thumb.reason, "form-missing");

  const missing = bjh.bjhCoverReadyState(docWith(null), bjh.BJH_COVER_SELECTORS);
  assert.strictEqual(missing.ready, false);
  assert.strictEqual(missing.reason, "form-missing");
  assert.strictEqual(missing.formFound, false);
  console.log("✓ data: / placeholder / 背景图 / 视频缩略图都不放行");
}

function testSmartRecommendPick() {
  let clickedSrc = "";
  const placeholder = el("img", {
    class: "placeholder",
    src: "",
    w: 80,
    h: 45,
  });
  const first = el("img", {
    src: "https://baijiahao.baidu.com/bjh/picproxy?param=smart1",
    w: 160,
    h: 90,
    onClick() {
      clickedSrc = first.src;
    },
  });
  const second = el("img", {
    src: "https://baijiahao.baidu.com/bjh/picproxy?param=smart2",
    w: 160,
    h: 90,
  });
  const doc = docWith(
    horizontalForm({ smart: [placeholder, first, second] })
  );
  const state = bjh.bjhSmartRecommendState(doc, bjh.BJH_COVER_SELECTORS);
  assert.strictEqual(state.ready, true);
  assert.strictEqual(state.imgs[0].usable, false);
  assert.strictEqual(state.imgs[1].usable, true);

  const loading = bjh.bjhSmartRecommendState(
    docWith(horizontalForm({ smart: [placeholder] })),
    bjh.BJH_COVER_SELECTORS
  );
  assert.strictEqual(loading.ready, false);

  const clicked = bjh.clickBjhSmartRecommendCover(doc, bjh.BJH_COVER_SELECTORS);
  assert.strictEqual(clicked.clicked, true);
  assert.strictEqual(clicked.index, 1, "必须跳过 placeholder，点第 1 张真图");
  assert.strictEqual(clickedSrc, first.src);
  assert.strictEqual(second.clicked || 0, 0);
  console.log("✓ 智能推荐跳过 placeholder，只点第 1 张真图");
}

function makePage(doc) {
  return {
    async evaluate(fn, ...args) {
      const prevDoc = global.document;
      const prevStyle = global.getComputedStyle;
      global.document = doc;
      global.getComputedStyle = (node) => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
        backgroundImage: (node && node.style && node.style.backgroundImage) || "none",
      });
      try {
        return fn(...args);
      } finally {
        if (prevDoc === undefined) delete global.document;
        else global.document = prevDoc;
        if (prevStyle === undefined) delete global.getComputedStyle;
        else global.getComputedStyle = prevStyle;
      }
    },
    async waitForTimeout() {},
  };
}

async function testWaitAllowsRetry() {
  const err = bjh.createBjhCoverNotReadyError();
  assert.strictEqual(err.message, NOT_READY);
  assert.notStrictEqual(err.noRetry, true);
  assert.notStrictEqual(err.bjhDeterministic, true);
  assert.strictEqual(bjh.isBjhNoRetryError(err), false);
  assert.strictEqual(
    bjh.isBjhNoRetryError(bjh.createBjhDeterministicError("描述失败")),
    true
  );

  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.join(" "));
  let caught = null;
  try {
    await bjh.waitForBjhHorizontalCover(makePage(docWith(null)), {
      timeoutMs: 0,
      intervalMs: 0,
    });
  } catch (e) {
    caught = e;
  } finally {
    console.warn = origWarn;
  }
  assert.ok(caught, "封面未就绪必须抛错，不能静默放行");
  assert.strictEqual(caught.message, NOT_READY);
  assert.strictEqual(bjh.isBjhNoRetryError(caught), false);
  assert.ok(logs.some((line) => line.includes("outerHTML")));
  assert.ok(logs.some((line) => line.includes("img 列表")));

  const readyDoc = docWith(
    horizontalForm({
      horizontal: [el("img", { src: PICPROXY, w: 221, h: 130 })],
    })
  );
  const state = await bjh.waitForBjhHorizontalCover(makePage(readyDoc), {
    timeoutMs: 0,
    intervalMs: 0,
  });
  assert.strictEqual(state.ready, true);
  assert.strictEqual(state.reason, "img");
  console.log("✓ 超时错误允许重试，且打印封面区诊断；已有封面立即通过");
}

function testSelectorComment() {
  const src = fs.readFileSync(path.join(root, "src/main/services/upLoad/bjh.js"), "utf8");
  assert.ok(src.includes("2026-12-01 真机校准"));
  assert.ok(src.includes("form-item-line-content-cover"));
  assert.ok(src.includes("smartRecomCovers"));
  assert.ok(src.includes('input[name="media"]'));
  assert.ok(src.includes("横版封面预览"));
  assert.ok(!src.includes("待真机校准"));
  assert.strictEqual(bjh.BJH_COVER_SELECTORS.formCoverSelector, ".form-cover");
  assert.strictEqual(
    bjh.BJH_COVER_SELECTORS.videoThumbContainerSelector,
    "#cover-tabs-container"
  );
  assert.strictEqual(bjh.BJH_COVER_SELECTORS.progressSelector, ".cheetah-progress-inner");
  assert.strictEqual(bjh.BJH_COVER_SELECTORS.modalSelector, ".cheetah-modal-wrap");
  assert.strictEqual(bjh.BJH_COVER_SELECTORS.modalConfirmText, "确定");
  assert.ok(bjh.BJH_COVER_NOT_READY_MESSAGE === NOT_READY);
  assert.ok(!bjh.bjhCoverReadyState.toString().includes("cover-tabs-container"));
  assert.ok(src.includes("ensureBjhCoverBeforeSubmit"));
  const ensureAt = src.indexOf("await ensureBjhCoverBeforeSubmit");
  const clickAt = src.indexOf("bjhClickDispatched = true");
  assert.ok(ensureAt > 0 && clickAt > ensureAt, "封面必须在点击发布之前");
  assert.ok(
    src.includes('videoThumbContainerSelector: "#cover-tabs-container"'),
    "视频上传进度仍盯缩略图区"
  );
  assert.ok(src.includes("JSON.stringify(videoThumbSel)"));
  assert.ok(src.includes("等待百家号视频上传进度条消失超时"));
  console.log("✓ 封面选择器已按 2026-12-01 真机 DOM 集中，视频进度等待仍在");
}

function testCustomCoverErrorShape() {
  const err = bjh.createBjhCustomCoverFailedError("横版封面落成");
  assert.strictEqual(
    err.message,
    "百家号自定义封面设置失败（阶段=横版封面落成），未点击发布，可安全重发"
  );
  assert.strictEqual(err.bjhCoverNotReady, true);
  assert.notStrictEqual(err.noRetry, true);
  assert.strictEqual(bjh.isBjhNoRetryError(err), false);
  console.log("✓ 自定义封面失败文案带阶段，且允许外层重试");
}

function installDocument(doc) {
  const prevDoc = global.document;
  const prevStyle = global.getComputedStyle;
  global.document = doc;
  global.getComputedStyle = (node) => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
    backgroundImage: (node && node.style && node.style.backgroundImage) || "none",
  });
  return () => {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
    if (prevStyle === undefined) delete global.getComputedStyle;
    else global.getComputedStyle = prevStyle;
  };
}

async function testSetCustomCoverAndSmartWait() {
  const tmp = fs.mkdtempSync(path.join(root, "test/.cache/bjh-cover-file-"));
  const coverH = path.join(tmp, "cover-h.jpg");
  const coverV = path.join(tmp, "cover-v.jpg");
  fs.writeFileSync(coverH, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  fs.writeFileSync(coverV, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const resolvedH = await bjh.resolveBjh16x9CoverFile({ coverPathH: coverH, coverPath: coverV });
  assert.strictEqual(resolvedH.ok, true);
  assert.strictEqual(resolvedH.sourceKind, "coverPathH");
  assert.ok(fs.existsSync(resolvedH.coverPath));
  const resolvedV = await bjh.resolveBjh16x9CoverFile({ coverPath: coverV });
  assert.strictEqual(resolvedV.ok, true);
  assert.strictEqual(resolvedV.sourceKind, "coverPath");

  const btnStuckRef = {};
  const hImg = el("img", { src: "", w: 221, h: 130 });
  const modal = el("div", { class: "cheetah-modal-wrap", w: 0, h: 0 });
  const confirmBtn = el("button", {
    class: "cheetah-btn cheetah-btn-primary",
    text: "确定",
    onClick() {
      modal.rect = { ...modal.rect, width: 0, height: 0 };
      hImg.attrs.src = PICPROXY;
    },
  });
  modal.append(el("span", { text: "封面截取" }), confirmBtn);
  const form = horizontalForm({ horizontal: [hImg] });
  const doc = el("document", {}, [form, modal]);
  let uploaded = "";
  let publishClicks = 0;

  const page = {
    async $$(sel) {
      if (String(sel).includes('name="media"')) {
        return [
          {
            async uploadFile(file) {
              uploaded = file;
              modal.rect = { x: 0, y: 0, left: 0, top: 0, width: 640, height: 420 };
            },
          },
        ];
      }
      return [];
    },
    async waitForSelector(sel, opts = {}) {
      const timeout = opts.timeout == null ? 0 : opts.timeout;
      const deadline = Date.now() + timeout;
      while (true) {
        const node = doc.querySelector(sel);
        const box = node && node.getBoundingClientRect();
        const shown = !!(box && box.width > 0 && box.height > 0);
        if (opts.hidden) {
          if (!shown) return null;
        } else if (shown) return node;
        if (Date.now() >= deadline) throw new Error(`timeout ${sel}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    async evaluate(fn, ...args) {
      const restore = installDocument(doc);
      try {
        return fn(...args);
      } finally {
        restore();
      }
    },
    async waitForTimeout() {},
    keyboard: { async press() {} },
    async waitForFunction(fn, opts = {}) {
      const deadline = Date.now() + (opts.timeout || 0);
      while (true) {
        if (await this.evaluate(fn)) return true;
        if (Date.now() >= deadline) throw new Error("timeout waitForFunction");
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    mouse: {
      // 真实点击按坐标命中封面弹窗「确定」；命中不到才记为误点（如发布按钮）。
      async click(x, y) {
        for (const btn of [confirmBtn, btnStuckRef.btn].filter(Boolean)) {
          const r = btn.getBoundingClientRect();
          if (x === r.x + r.width / 2 && y === r.y + r.height / 2) {
            btn.click();
            return;
          }
        }
        publishClicks += 1;
      },
    },
  };

  const state = await bjh.setBjhCustomCover(
    page,
    { coverPathH: coverH },
    { readyTimeoutMs: 1000, intervalMs: 0 }
  );
  assert.strictEqual(state.ready, true);
  assert.strictEqual(state.reason, "img");
  assert.ok(uploaded && fs.existsSync(uploaded));
  assert.strictEqual(confirmBtn.clicked, 1);
  assert.strictEqual(publishClicks, 0, "设置封面时不能点发布");

  const hImgStuck = el("img", { src: "", w: 221, h: 130 });
  const modalStuck = el("div", { class: "cheetah-modal-wrap", w: 0, h: 0 });
  const btnStuck = el("button", {
    class: "cheetah-btn cheetah-btn-primary",
    text: "确定",
    onClick() {
      modalStuck.rect = { ...modalStuck.rect, width: 0, height: 0 };
    },
  });
  btnStuck.rect = { x: 300, y: 300, left: 300, top: 300, width: 80, height: 30 };
  btnStuckRef.btn = btnStuck;
  modalStuck.append(el("span", { text: "封面截取" }), btnStuck);
  const stuckDoc = el("document", {}, [
    horizontalForm({ horizontal: [hImgStuck] }),
    modalStuck,
  ]);
  const stuckPage = {
    ...page,
    async $$(sel) {
      if (String(sel).includes('name="media"')) {
        return [
          {
            async uploadFile() {
              modalStuck.rect = { x: 0, y: 0, left: 0, top: 0, width: 640, height: 420 };
            },
          },
        ];
      }
      return [];
    },
    async evaluate(fn, ...args) {
      const restore = installDocument(stuckDoc);
      try {
        return fn(...args);
      } finally {
        restore();
      }
    },
    async waitForSelector(sel, opts = {}) {
      const timeout = opts.timeout == null ? 0 : opts.timeout;
      const deadline = Date.now() + timeout;
      while (true) {
        const node = stuckDoc.querySelector(sel);
        const box = node && node.getBoundingClientRect();
        const shown = !!(box && box.width > 0 && box.height > 0);
        if (opts.hidden) {
          if (!shown) return null;
        } else if (shown) return node;
        if (Date.now() >= deadline) throw new Error(`timeout ${sel}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
  let stageErr = null;
  try {
    await bjh.setBjhCustomCover(
      stuckPage,
      { coverPath: coverV },
      { readyTimeoutMs: 0, intervalMs: 0 }
    );
  } catch (e) {
    stageErr = e;
  }
  assert.ok(stageErr);
  assert.strictEqual(
    stageErr.message,
    "百家号自定义封面设置失败（阶段=横版封面落成），未点击发布，可安全重发"
  );
  assert.strictEqual(bjh.isBjhNoRetryError(stageErr), false);

  let missingInput = null;
  try {
    await bjh.setBjhCustomCover(
      { ...page, async $$() { return []; } },
      { coverPathH: coverH }
    );
  } catch (e) {
    missingInput = e;
  }
  assert.ok(missingInput);
  assert.strictEqual(
    missingInput.message,
    "百家号自定义封面设置失败（阶段=上传封面），未点击发布，可安全重发"
  );

  const smartImg = el("img", {
    src: "https://baijiahao.baidu.com/bjh/picproxy?param=smart1",
    w: 160,
    h: 90,
  });
  const smartHorizontal = el("img", { src: "", w: 221, h: 130 });
  smartImg.onClick = () => {
    smartHorizontal.attrs.src = PICPROXY;
  };
  const smartDoc = docWith(
    horizontalForm({
      horizontal: [smartHorizontal],
      smart: [
        el("img", { class: "placeholder", src: "", w: 40, h: 40 }),
        smartImg,
      ],
    })
  );
  const smartPage = {
    async evaluate(fn, ...args) {
      const restore = installDocument(smartDoc);
      try {
        return fn(...args);
      } finally {
        restore();
      }
    },
    async waitForTimeout() {},
    mouse: { async click() { publishClicks += 1; } },
  };
  const picked = await bjh.waitForBjhSmartRecommendCover(smartPage, {
    timeoutMs: 1000,
    intervalMs: 0,
  });
  assert.strictEqual(picked.ready, true);
  assert.strictEqual(smartImg.clicked, 1);
  assert.strictEqual(publishClicks, 0);

  let smartTimeout = null;
  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.join(" "));
  try {
    await bjh.waitForBjhSmartRecommendCover(makePage(docWith(horizontalForm())), {
      timeoutMs: 0,
      intervalMs: 0,
    });
  } catch (e) {
    smartTimeout = e;
  } finally {
    console.warn = origWarn;
  }
  assert.strictEqual(smartTimeout && smartTimeout.message, NOT_READY);
  assert.strictEqual(bjh.isBjhNoRetryError(smartTimeout), false);
  assert.ok(logs.some((line) => line.includes("outerHTML")));
  console.log("✓ 自定义封面上传后点确定；未落成与没输入框都带阶段；智能推荐超时可重试");
}

async function testDualCoverHorizontalAndVertical() {
  const tmp = fs.mkdtempSync(path.join(root, "test/.cache/bjh-dual-cover-"));
  const cover169 = path.join(tmp, "cover-16x9.jpg");
  const cover34 = path.join(tmp, "cover-3x4.jpg");
  fs.writeFileSync(cover169, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  fs.writeFileSync(cover34, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const PIC_H = "https://baijiahao.baidu.com/bjh/picproxy?param=custom_16x9";
  const PIC_AUTO_V = "https://baijiahao.baidu.com/bjh/picproxy?param=auto_cropped_from_16x9";
  const PIC_CUSTOM_V = "https://baijiahao.baidu.com/bjh/picproxy?param=custom_3x4";

  // 1) 双封面完整链路：上传 16:9 后平台同时回填竖版槽位为 auto_cropped，随后上传 3:4 覆盖竖版槽位
  {
    const hImg = el("img", { src: "", w: 221, h: 130 });
    const vImg = el("img", { src: "", w: 93, h: 130 });
    const modal = el("div", { class: "cheetah-modal-wrap", w: 0, h: 0 });
    let activeSlot = "";
    const uploaded = [];
    const confirmBtn = el("button", {
      class: "cheetah-btn cheetah-btn-primary",
      text: "确定",
      w: 80,
      h: 32,
      onClick() {
        modal.rect = { ...modal.rect, width: 0, height: 0 };
        if (activeSlot === "h") {
          hImg.attrs.src = PIC_H;
          // 还原 2026-12-01 真机行为：上传横版封面后，平台自动往第 2 个槽位回填裁切图
          vImg.attrs.src = PIC_AUTO_V;
        } else if (activeSlot === "v") {
          vImg.attrs.src = PIC_CUSTOM_V;
        }
      },
    });
    modal.append(el("span", { text: "封面截取" }), confirmBtn);
    const doc = el("document", {}, [
      horizontalForm({ horizontal: [hImg], vertical: [vImg] }),
      modal,
    ]);
    const page = {
      async $$(sel) {
        if (String(sel).includes('name="media"')) {
          return [
            {
              async uploadFile(file) {
                activeSlot = "h";
                uploaded.push({ slot: "h", file });
                modal.rect = { x: 0, y: 0, left: 0, top: 0, width: 640, height: 420 };
              },
            },
            {
              async uploadFile(file) {
                activeSlot = "v";
                uploaded.push({ slot: "v", file });
                modal.rect = { x: 0, y: 0, left: 0, top: 0, width: 640, height: 420 };
              },
            },
          ];
        }
        return [];
      },
      async waitForSelector(sel, opts = {}) {
        const node = doc.querySelector(sel);
        const box = node && node.getBoundingClientRect();
        if (box && box.width > 0 && box.height > 0) return node;
        throw new Error(`timeout ${sel}`);
      },
      async evaluate(fn, ...args) {
        const restore = installDocument(doc);
        try {
          return fn(...args);
        } finally {
          restore();
        }
      },
      async waitForTimeout() {},
      keyboard: { async press() {} },
      async waitForFunction(fn) {
        if (await this.evaluate(fn)) return true;
        throw new Error("timeout waitForFunction");
      },
      mouse: {
        async click(x, y) {
          const r = confirmBtn.getBoundingClientRect();
          if (x === r.x + r.width / 2 && y === r.y + r.height / 2) confirmBtn.click();
        },
      },
    };

    const state = await bjh.setBjhCustomCover(
      page,
      { coverPathH: cover169, coverPath: cover34 },
      { readyTimeoutMs: 1000, intervalMs: 0, modalAppearMs: 500 }
    );
    assert.strictEqual(state.ready, true);
    assert.strictEqual(state.verticalReady, true);
    assert.strictEqual(state.verticalSrc, PIC_CUSTOM_V);
    assert.strictEqual(confirmBtn.clicked, 2);
    assert.deepStrictEqual(
      uploaded.map((u) => [u.slot, path.basename(u.file)]),
      [
        ["h", "cover-16x9.jpg"],
        ["v", "cover-3x4.jpg"],
      ]
    );
  }

  // 2) 竖版确认后槽位 src 未相对自动回填旧图变化 → 必须报错（阶段=竖版封面落成），不得静默放行
  {
    const hImg = el("img", { src: "", w: 221, h: 130 });
    const vImg = el("img", { src: "", w: 93, h: 130 });
    const modal = el("div", { class: "cheetah-modal-wrap", w: 0, h: 0 });
    let activeSlot = "";
    const confirmBtn = el("button", {
      class: "cheetah-btn cheetah-btn-primary",
      text: "确定",
      w: 80,
      h: 32,
      onClick() {
        modal.rect = { ...modal.rect, width: 0, height: 0 };
        if (activeSlot === "h") {
          hImg.attrs.src = PIC_H;
          vImg.attrs.src = PIC_AUTO_V;
        }
        // activeSlot === "v" 时故意不改 vImg.src
      },
    });
    modal.append(el("span", { text: "竖版封面预览" }), confirmBtn);
    const doc = el("document", {}, [
      horizontalForm({ horizontal: [hImg], vertical: [vImg] }),
      modal,
    ]);
    const stuckVPage = {
      async $$(sel) {
        if (String(sel).includes('name="media"')) {
          return [
            {
              async uploadFile() {
                activeSlot = "h";
                modal.rect = { x: 0, y: 0, left: 0, top: 0, width: 640, height: 420 };
              },
            },
            {
              async uploadFile() {
                activeSlot = "v";
                modal.rect = { x: 0, y: 0, left: 0, top: 0, width: 640, height: 420 };
              },
            },
          ];
        }
        return [];
      },
      async waitForSelector(sel) {
        return doc.querySelector(sel);
      },
      async evaluate(fn, ...args) {
        const restore = installDocument(doc);
        try {
          return fn(...args);
        } finally {
          restore();
        }
      },
      async waitForTimeout() {},
      keyboard: { async press() {} },
      async waitForFunction(fn) {
        if (await this.evaluate(fn)) return true;
        throw new Error("timeout");
      },
      mouse: {
        async click(x, y) {
          const r = confirmBtn.getBoundingClientRect();
          if (x === r.x + r.width / 2 && y === r.y + r.height / 2) confirmBtn.click();
        },
      },
    };
    let caught = null;
    try {
      await bjh.setBjhCustomCover(
        stuckVPage,
        { coverPathH: cover169, coverPath: cover34 },
        { readyTimeoutMs: 0, intervalMs: 0, modalAppearMs: 500 }
      );
    } catch (e) {
      caught = e;
    }
    assert.ok(caught);
    assert.strictEqual(
      caught.message,
      "百家号自定义封面设置失败（阶段=竖版封面落成），未点击发布，可安全重发"
    );
    assert.strictEqual(bjh.isBjhNoRetryError(caught), false);
  }

  // 3) 显式同时传了横+竖封面但缺少第 2 个 input → 报「阶段=上传竖版封面」
  {
    const hImg = el("img", { src: "", w: 221, h: 130 });
    const modal = el("div", { class: "cheetah-modal-wrap", w: 0, h: 0 });
    const confirmBtn = el("button", {
      class: "cheetah-btn cheetah-btn-primary",
      text: "确定",
      w: 80,
      h: 32,
      onClick() {
        modal.rect = { ...modal.rect, width: 0, height: 0 };
        hImg.attrs.src = PIC_H;
      },
    });
    modal.append(el("span", { text: "封面截取" }), confirmBtn);
    const doc = el("document", {}, [horizontalForm({ horizontal: [hImg] }), modal]);
    const singleInputPage = {
      async $$() {
        return [
          {
            async uploadFile() {
              modal.rect = { x: 0, y: 0, left: 0, top: 0, width: 640, height: 420 };
            },
          },
        ];
      },
      async waitForSelector(sel) {
        return doc.querySelector(sel);
      },
      async evaluate(fn, ...args) {
        const restore = installDocument(doc);
        try {
          return fn(...args);
        } finally {
          restore();
        }
      },
      async waitForTimeout() {},
      keyboard: { async press() {} },
      async waitForFunction(fn) {
        if (await this.evaluate(fn)) return true;
        throw new Error("timeout");
      },
      mouse: {
        async click(x, y) {
          const r = confirmBtn.getBoundingClientRect();
          if (x === r.x + r.width / 2 && y === r.y + r.height / 2) confirmBtn.click();
        },
      },
    };
    let caught = null;
    try {
      await bjh.setBjhCustomCover(
        singleInputPage,
        { coverPathH: cover169, coverPath: cover34 },
        { readyTimeoutMs: 500, intervalMs: 0, modalAppearMs: 500 }
      );
    } catch (e) {
      caught = e;
    }
    assert.ok(caught);
    assert.strictEqual(
      caught.message,
      "百家号自定义封面设置失败（阶段=上传竖版封面），未点击发布，可安全重发"
    );
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("✓ 百家号 16:9 横版 + 3:4 竖版双槽位上传、覆盖自动回填图与失败阶段校验通过");
}

(async () => {
  testFourCases();
  testEmptyDataPlaceholderAndThumb();
  testSmartRecommendPick();
  await testWaitAllowsRetry();
  testSelectorComment();
  testCustomCoverErrorShape();
  await testSetCustomCoverAndSmartWait();
  await testDualCoverHorizontalAndVertical();
  console.log("test-bjh-cover-ready: ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
