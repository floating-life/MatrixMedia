"use strict";

/**
 * 抖音横版封面入口定位（2026-12-01 真机 DOM）。
 * 覆盖：按真实结构选中右侧方块，而不是 cover-tip，也不是竖封面槽；
 * slotContainer 为 coverControl，且能取到 img src。
 * 另覆盖：孤立 cover-tip 不作为点击目标；命中落在 coverControl 内时改点方块。
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "test/.cache/dy-horizontal-cover");
fs.mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, "dy.cjs");
buildSync({
  entryPoints: [path.join(root, "src/main/services/upLoad/dy.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  external: ["electron"],
});
delete require.cache[outfile];
const dy = require(outfile);

class MiniEl {
  constructor(tag = "div") {
    this.tagName = String(tag || "div").toUpperCase();
    this.attrs = {};
    this.children = [];
    this.parentElement = null;
    this._text = "";
    this.rect = { x: 0, y: 0, left: 0, top: 0, width: 140, height: 80 };
    this.style = { backgroundImage: "" };
    this.hidden = false;
    this.disabled = false;
    this.onClick = null;
    this.uploadedFiles = [];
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
    return String(this.attrs.src || "");
  }
  set src(value) {
    this.attrs.src = String(value || "");
  }
  get accept() {
    return String(this.attrs.accept || "");
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent || "").join("");
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }
  removeAttribute(name) {
    delete this.attrs[name];
  }
  getBoundingClientRect() {
    if (this.hidden) return { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };
    return { ...this.rect };
  }
  click() {
    if (typeof this.onClick === "function") this.onClick();
  }
  uploadFile(filePath) {
    this.uploadedFiles.push(filePath);
  }
  asElement() {
    return this;
  }
  contains(other) {
    for (const child of this.children) {
      if (child === other || (child.contains && child.contains(other))) return true;
    }
    return false;
  }
  matchesSingle(simple) {
    const s = String(simple || "").trim();
    if (!s || s === "*") return Boolean(s);
    let rest = s;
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
    for (const m of rest.matchAll(/\.([\w-]+)/g)) {
      const cls = this.className.split(/\s+/).filter(Boolean);
      if (!cls.includes(m[1])) return false;
    }
    rest = rest.replace(/\.[\w-]+/g, "");
    const attrRe = /\[([\w-]+)(?:([*^$]?)=["']?([^"'\]]*)["']?(?:\s+[iI])?)?\]/g;
    for (const m of rest.matchAll(attrRe)) {
      const rawVal = this.getAttribute(m[1]);
      const ci = /\s+[iI]\]$/.test(m[0]);
      const val = ci && rawVal != null ? String(rawVal).toLowerCase() : rawVal;
      const needle = ci && m[3] != null ? String(m[3]).toLowerCase() : m[3];
      if (m[2] === undefined && m[3] === undefined) {
        if (val === null) return false;
      } else if (m[2] === "") {
        if (val !== needle) return false;
      } else if (m[2] === "*") {
        if (!String(val || "").includes(needle)) return false;
      } else if (m[2] === "^") {
        if (!String(val || "").startsWith(needle)) return false;
      } else if (m[2] === "$") {
        if (!String(val || "").endsWith(needle)) return false;
      }
    }
    rest = rest.replace(attrRe, "");
    return rest.trim() === "";
  }
  matches(sel) {
    return String(sel || "")
      .split(",")
      .some((part) => {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        if (!tokens.length) return false;
        const check = (node, idx) => {
          if (!node || !node.matchesSingle(tokens[idx])) return false;
          if (idx === 0) return true;
          let parent = node.parentElement;
          while (parent) {
            if (check(parent, idx - 1)) return true;
            parent = parent.parentElement;
          }
          return false;
        };
        return check(this, tokens.length - 1);
      });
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
  closest(sel) {
    for (let n = this; n; n = n.parentElement) {
      if (n.matches && n.matches(sel)) return n;
    }
    return null;
  }
}

function el(tag, props = {}, children = []) {
  const node = new MiniEl(tag);
  if (props.class) node.attrs.class = props.class;
  if (props.id) node.attrs.id = props.id;
  if (props.type) node.attrs.type = props.type;
  if (props.accept) node.attrs.accept = props.accept;
  if (Object.prototype.hasOwnProperty.call(props, "src")) node.attrs.src = props.src;
  node._text = props.text || "";
  const left = props.left || 0;
  const top = props.top || 0;
  node.rect = {
    x: left,
    y: top,
    left,
    top,
    width: props.w == null ? 140 : props.w,
    height: props.h == null ? 80 : props.h,
  };
  for (const child of children) node.append(child);
  return node;
}

function coverSlot({ tip, imgSrc, left }) {
  const img = el("img", { src: imgSrc, w: 120, h: 90, left });
  const title = el("div", { class: "title-wA45Xd", text: "选择封面", w: 72, h: 22, left });
  const square = el("div", { class: "cover-Jg3T4p", w: 148, h: 112, left }, [
    el("div", { class: "background-OpVteV filter-k_CjvJ", w: 148, h: 112, left }, [img]),
    el("div", { class: "filter-k_CjvJ", w: 148, h: 28, left }, [title]),
  ]);
  const tipEl = el("div", { class: "cover-tip-YkBvmu", text: tip, w: 88, h: 22, left, top: 120 });
  const control = el("div", { class: "coverControl-CjlzqC", w: 168, h: 190, left }, [
    square,
    el("div", { class: "controlContainer-psV7_j", w: 168, h: 28, left, top: 120 }, [tipEl]),
  ]);
  return { control, square, tipEl, img, title };
}

function locate(doc) {
  return dy.locateDyHorizontalCoverTarget(doc, dy.DY_HORIZONTAL_COVER_SELECTORS);
}

function testRealDomPicksHorizontalSquare() {
  const vertical = coverSlot({
    tip: "竖封面3:4",
    imgSrc: "https://p3-sign.douyinpic.com/vertical.jpg",
    left: 16,
  });
  const horizontal = coverSlot({
    tip: "横封面4:3",
    imgSrc: "https://p3-sign.douyinpic.com/horizontal.jpg",
    left: 240,
  });
  const doc = el("document", {}, [vertical.control, horizontal.control]);
  const found = locate(doc);

  assert.strictEqual(found.ok, true, "应定位到横封面方块");
  assert.strictEqual(found.strategy, "cover-tip-square");
  assert.strictEqual(found.target, horizontal.square, "点击目标必须是右侧 cover- 方块");
  assert.notStrictEqual(found.target, horizontal.tipEl, "不能点横封面文字标签");
  assert.notStrictEqual(found.target, horizontal.title, "不能点「选择封面」文字");
  assert.notStrictEqual(found.target, vertical.square, "不能点竖封面槽");
  assert.notStrictEqual(found.target, vertical.tipEl);
  assert.strictEqual(found.slotContainer, horizontal.control, "slotContainer 必须是横槽 coverControl");
  assert.ok(String(found.target.className).startsWith("cover-"));
  assert.ok(!String(found.target.className).includes("cover-tip"));
  assert.strictEqual(found.slotSrcBefore, "https://p3-sign.douyinpic.com/horizontal.jpg");
  assert.strictEqual(found.slotContainer.querySelector("img").src, found.slotSrcBefore);
  assert.notStrictEqual(found.slotSrcBefore, vertical.img.src);
  console.log("✓ 真实 DOM：选中右侧方块，slotContainer 为 coverControl 且能取到 img src");
}

function testBareCoverTipIsNotClicked() {
  const doc = el("document", {}, [
    el("div", { class: "cover-tip-YkBvmu", text: "横封面4:3", w: 88, h: 24 }),
  ]);
  const found = locate(doc);
  assert.strictEqual(found.ok, false, "没有所属 coverControl 时不能把 cover-tip 当点击目标");
  assert.ok(!found.target);
  console.log("✓ 孤立 cover-tip 不作为点击目标");
}

function testHitInsideCoverControlRetargetsToSquare() {
  const img = el("img", { src: "https://cdn.example/from-square.jpg", w: 120, h: 90 });
  const square = el("div", { class: "cover-Jg3T4p", w: 148, h: 112 }, [img]);
  const keywordHit = el("div", {
    class: "horizontal-cover-slot",
    text: "设置横封面",
    w: 148,
    h: 36,
  });
  const control = el("div", { class: "coverControl-Abc", w: 180, h: 200 }, [keywordHit, square]);
  const doc = el("document", {}, [control]);
  const found = locate(doc);

  assert.strictEqual(found.ok, true);
  assert.strictEqual(found.target, square, "coverControl 内的命中必须改点方块");
  assert.notStrictEqual(found.target, keywordHit);
  assert.strictEqual(found.slotContainer, control);
  assert.strictEqual(found.slotSrcBefore, "https://cdn.example/from-square.jpg");
  assert.ok(!String(found.target.className).includes("cover-tip"));
  console.log("✓ 兜底命中落在 coverControl 内时改点方块");
}

function makePage(doc) {
  return {
    async evaluate(fn, ...args) {
      const prevDoc = global.document;
      const prevStyle = global.getComputedStyle;
      global.document = doc;
      global.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
      try {
        return fn(...args);
      } finally {
        if (prevDoc === undefined) delete global.document;
        else global.document = prevDoc;
        if (prevStyle === undefined) delete global.getComputedStyle;
        else global.getComputedStyle = prevStyle;
      }
    },
    async evaluateHandle(fn, ...args) {
      return this.evaluate(fn, ...args);
    },
    async waitForSelector(sel) {
      const hit = doc.querySelector(sel);
      if (!hit || hit.hidden) {
        throw new Error(`Waiting for selector ${sel} failed: timeout 15000ms exceeded`);
      }
      return hit;
    },
    async waitForTimeout() {},
  };
}

function buildUploadDom({ openOnSquare, openOnTitle }) {
  const horizontal = coverSlot({
    tip: "横封面4:3",
    imgSrc: "https://p3-sign.douyinpic.com/before.jpg",
    left: 240,
  });
  const vertical = coverSlot({
    tip: "竖封面3:4",
    imgSrc: "https://p3-sign.douyinpic.com/vertical.jpg",
    left: 16,
  });
  const modal = el(
    "div",
    {
      class: "dy-creator-content-modal-wrap",
      text: "设置横封面 上传封面 点击上传文件或拖拽文件到这里",
      w: 480,
      h: 360,
    },
    [
      el("input", { type: "file", accept: "image/*", w: 40, h: 24 }),
      el("button", { text: "完成", w: 72, h: 32 }),
    ]
  );
  modal.hidden = true;
  const fileInput = modal.children.find((child) => child.tagName === "INPUT");
  const confirm = modal.children.find((child) => child.tagName === "BUTTON");
  const open = () => {
    modal.hidden = false;
  };
  if (openOnSquare) horizontal.square.onClick = open;
  if (openOnTitle) horizontal.title.onClick = open;
  confirm.onClick = () => {
    modal.hidden = true;
    horizontal.img.src = "https://p3-sign.douyinpic.com/after.jpg";
  };
  const doc = el("document", {}, [vertical.control, horizontal.control, modal]);
  return { doc, horizontal, fileInput, modal };
}

async function testSquareMissThenTitleOpensModal() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-dy-hcover-"));
  const coverFile = path.join(tmpDir, "h.jpg");
  fs.writeFileSync(coverFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  const { doc, horizontal, fileInput } = buildUploadDom({
    openOnSquare: false,
    openOnTitle: true,
  });
  try {
    await dy.uploadDyHorizontalCover(makePage(doc), coverFile, {
      waitAfterUploadMs: 0,
      pollTimeoutMs: 30,
      settleMs: 0,
    });
    assert.strictEqual(fileInput.uploadedFiles.length, 1);
    assert.strictEqual(horizontal.img.src, "https://p3-sign.douyinpic.com/after.jpg");
    console.log("✓ 方块 15s 无弹窗时改点「选择封面」后继续上传");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testNoModalAbortsWithoutPublish() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-dy-hcover-"));
  const coverFile = path.join(tmpDir, "h.jpg");
  fs.writeFileSync(coverFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  const { doc } = buildUploadDom({ openOnSquare: false, openOnTitle: false });
  let caught = null;
  try {
    await dy.uploadDyHorizontalCover(makePage(doc), coverFile, {
      waitAfterUploadMs: 0,
      pollTimeoutMs: 30,
      settleMs: 0,
    });
  } catch (err) {
    caught = err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  assert.ok(caught, "两次都没有弹窗必须抛错");
  assert.ok(caught.message.includes("等待横封面弹窗"), caught.message);
  assert.ok(caught.message.includes("已中止"), caught.message);
  assert.ok(caught.message.includes("未发布"), caught.message);
  console.log("✓ 方块和「选择封面」都没有弹窗时按原样中止，未发布");
}

function testSelectorsDocumented() {
  const src = fs.readFileSync(path.join(root, "src/main/services/upLoad/dy.js"), "utf8");
  assert.ok(src.includes("2026-12-01 真机校准"));
  assert.ok(src.includes("coverControl-*"));
  assert.ok(src.includes("cover-tip-*"));
  assert.strictEqual(
    dy.DY_HORIZONTAL_COVER_SELECTORS.coverControlSelector,
    '[class*="coverControl"]'
  );
  assert.ok(Array.isArray(dy.DY_HORIZONTAL_COVER_SELECTORS.horizontalTipKeywords));
  console.log("✓ 选择器注释已标 2026-12-01 真机校准");
}

(async () => {
  testRealDomPicksHorizontalSquare();
  testBareCoverTipIsNotClicked();
  testHitInsideCoverControlRetargetsToSquare();
  testSelectorsDocumented();
  await testSquareMissThenTitleOpensModal();
  await testNoModalAbortsWithoutPublish();
  console.log("test-dy-horizontal-cover: ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
