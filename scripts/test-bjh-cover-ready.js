"use strict";

/**
 * 百家号发布前横版封面就绪闸门。
 * 覆盖：无 img / img src 空 / 有效 img / 进度条仍在。
 * 另覆盖 data: 空图、背景图，以及超时错误允许外层重试（不是 noRetry）。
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

const NOT_READY = "百家号横版封面未生成（等待 90s），未点击发布，可安全重发";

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
  for (const child of children) node.append(child);
  return node;
}

function docWith(container) {
  return el("document", {}, container ? [container] : []);
}

function ready(container) {
  return bjh.bjhCoverReadyState(docWith(container), bjh.BJH_COVER_SELECTORS);
}

function testFourCases() {
  const missingImg = ready(
    el("div", { id: "cover-tabs-container" }, [el("div", { text: "请添加横版封面" })])
  );
  assert.strictEqual(missingImg.ready, false);
  assert.strictEqual(missingImg.reason, "no-cover");
  assert.strictEqual(missingImg.containerFound, true);
  assert.strictEqual(missingImg.imgs.length, 0);

  const emptySrc = ready(
    el("div", { id: "cover-tabs-container" }, [el("img", { src: "", w: 160, h: 90 })])
  );
  assert.strictEqual(emptySrc.ready, false, "src 为空不能算封面就绪");
  assert.strictEqual(emptySrc.reason, "no-cover");
  assert.strictEqual(emptySrc.imgs[0].usable, false);

  const good = ready(
    el("div", { id: "cover-tabs-container" }, [
      el("img", { src: "https://pic.baidu.com/horizontal.jpg", w: 160, h: 90 }),
    ])
  );
  assert.strictEqual(good.ready, true);
  assert.strictEqual(good.reason, "img");
  assert.strictEqual(good.imgs[0].src, "https://pic.baidu.com/horizontal.jpg");

  const progressing = ready(
    el("div", { id: "cover-tabs-container" }, [
      el("div", { class: "cheetah-progress-inner", w: 220, h: 6 }),
      el("img", { src: "https://pic.baidu.com/too-early.jpg", w: 160, h: 90 }),
    ])
  );
  assert.strictEqual(progressing.ready, false, "进度条仍在时不能放行");
  assert.strictEqual(progressing.reason, "progress");
  console.log("✓ 无 img / src 空 / 有效 img / 进度条仍在");
}

function testEmptyDataAndBackground() {
  const dataEmpty = ready(
    el("div", { id: "cover-tabs-container" }, [
      el("img", {
        src: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        w: 160,
        h: 90,
      }),
    ])
  );
  assert.strictEqual(dataEmpty.ready, false, "data: 空图不能算封面就绪");

  const blankData = ready(
    el("div", { id: "cover-tabs-container" }, [el("img", { src: "data:,", w: 160, h: 90 })])
  );
  assert.strictEqual(blankData.ready, false);

  const background = ready(
    el("div", { id: "cover-tabs-container" }, [
      el("div", {
        w: 320,
        h: 180,
        backgroundImage: 'url("https://pic.baidu.com/bg-cover.jpg")',
      }),
    ])
  );
  assert.strictEqual(background.ready, true);
  assert.strictEqual(background.reason, "background");
  assert.strictEqual(background.backgroundSet, true);

  const missing = bjh.bjhCoverReadyState(docWith(null), bjh.BJH_COVER_SELECTORS);
  assert.strictEqual(missing.ready, false);
  assert.strictEqual(missing.reason, "container-missing");
  assert.strictEqual(missing.containerFound, false);
  console.log("✓ data: 空图不放行，背景图算就绪，容器缺失不放行");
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
    el("div", { id: "cover-tabs-container", class: "cover-area" }, [
      el("img", { src: "https://pic.baidu.com/ready.jpg", w: 160, h: 90 }),
    ])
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
  assert.ok(src.includes("待真机校准"));
  assert.strictEqual(bjh.BJH_COVER_SELECTORS.containerSelector, "#cover-tabs-container");
  assert.strictEqual(bjh.BJH_COVER_SELECTORS.progressSelector, ".cheetah-progress-inner");
  assert.ok(bjh.BJH_COVER_NOT_READY_MESSAGE === NOT_READY);
  console.log("✓ 封面区选择器已集中并标注待真机校准");
}

(async () => {
  testFourCases();
  testEmptyDataAndBackground();
  await testWaitAllowsRetry();
  testSelectorComment();
  console.log("test-bjh-cover-ready: ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
