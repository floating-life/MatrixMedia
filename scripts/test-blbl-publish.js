"use strict";

/**
 * 哔哩哔哩发布前分区 / 标题终检 / 16:9 布局。
 * 手写最小 DOM 桩，不启动浏览器。
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "test/.cache/blbl-publish");
fs.mkdirSync(outDir, { recursive: true });

function bundle(entry, name) {
  const outfile = path.join(outDir, name);
  buildSync({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    external: ["electron"],
  });
  delete require.cache[outfile];
  return require(outfile);
}

const blbl = bundle("src/main/services/upLoad/blbl.js", "blbl.js");
const cover = bundle("src/main/services/coverCompat.js", "cover.js");
const publishArgs = bundle("src/main/cli/parsePublishArgs.js", "parsePublishArgs.js");
const textSanitize = bundle("src/shared/textSanitize.js", "textSanitize.js");

class MiniEl {
  constructor(tag) {
    this.tagName = String(tag || "div").toUpperCase();
    this.attrs = {};
    this.children = [];
    this.parentElement = null;
    this._text = "";
    this._value = "";
    this.rect = { x: 0, y: 0, left: 0, top: 0, width: 120, height: 24 };
    this.onClick = null;
  }
  append(child) {
    child.parentElement = this;
    this.children.push(child);
    return this;
  }
  get className() {
    return String(this.attrs.class || "");
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent || "").join("");
  }
  set textContent(value) {
    this._text = String(value == null ? "" : value);
  }
  get value() {
    return this._value;
  }
  set value(value) {
    this._value = String(value == null ? "" : value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name)
      ? this.attrs[name]
      : null;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  click() {
    if (typeof this.onClick === "function") this.onClick();
  }
  matchesSingle(simple) {
    const raw = String(simple || "").trim();
    if (!raw) return false;
    let rest = raw;
    const tagM = rest.match(/^([a-zA-Z][\w-]*)/);
    if (tagM) {
      if (this.tagName.toLowerCase() !== tagM[1].toLowerCase()) return false;
      rest = rest.slice(tagM[0].length);
    }
    for (const m of rest.matchAll(/\.([\w-]+)/g)) {
      const cls = this.className.split(/\s+/).filter(Boolean);
      if (!cls.includes(m[1])) return false;
    }
    rest = rest.replace(/\.[\w-]+/g, "");
    const attrRe = /\[([\w-]+)(?:([*^$]?)=["']?([^"'\]]*)["']?)?\]/g;
    for (const m of rest.matchAll(attrRe)) {
      const attr = this.getAttribute(m[1]);
      if (m[2] == null) {
        if (attr == null) return false;
      } else if (m[2] === "") {
        if (String(attr || "") !== m[3]) return false;
      } else if (m[2] === "*") {
        if (!String(attr || "").includes(m[3])) return false;
      }
    }
    return true;
  }
  matches(sel) {
    return String(sel || "")
      .split(",")
      .some((part) => this.matchesCompound(part.trim()));
  }
  matchesCompound(sel) {
    if (!sel) return false;
    const bits = sel.replace(/\s*>\s*/g, " > ").split(/\s+/).filter(Boolean);
    const steps = [];
    let comb = " ";
    for (const bit of bits) {
      if (bit === ">") {
        comb = ">";
        continue;
      }
      steps.push({ comb, simple: bit });
      comb = " ";
    }
    if (!steps.length || !this.matchesSingle(steps[steps.length - 1].simple)) {
      return false;
    }
    let node = this;
    for (let i = steps.length - 1; i > 0; i--) {
      const relation = steps[i].comb;
      const simple = steps[i - 1].simple;
      if (relation === ">") {
        node = node.parentElement;
        if (!node || !node.matchesSingle(simple)) return false;
      } else {
        let parent = node.parentElement;
        let found = null;
        while (parent) {
          if (parent.matchesSingle(simple)) {
            found = parent;
            break;
          }
          parent = parent.parentElement;
        }
        if (!found) return false;
        node = found;
      }
    }
    return true;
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

function el(tag, props) {
  const node = new MiniEl(tag);
  if (props && props.class) node.attrs.class = props.class;
  if (props && props.placeholder) node.attrs.placeholder = props.placeholder;
  if (props && props.title) node.attrs.title = props.title;
  if (props && props.text) node._text = props.text;
  return node;
}

function createPage(options) {
  const opts = options || {};
  const doc = new MiniEl("div");
  const human = el("div", { class: "video-human-type" });
  const container = el("div", { class: "select-container" });
  const controller = el("div", { class: "select-controller" });
  const label = el("p", {
    class: "select-item-cont",
    text: opts.categoryText || "请选择分区",
  });
  controller.append(label);
  container.append(controller);
  human.append(container);
  const list = el("div", { class: "drop-list-v2-container human-type-list" });
  for (const name of opts.categories || ["游戏", "人工智能", "知识"]) {
    const item = el("div", { class: "drop-list-v2-item", title: name });
    item.append(el("p", { class: "item-cont-main", text: name }));
    item.onClick = () => {
      label.textContent = name;
    };
    list.append(item);
  }
  human.append(list);
  doc.append(human);

  const titleWrap = el("div", { class: "input-instance" });
  const titleInput = el("input", { placeholder: "请输入稿件标题" });
  titleInput.value = opts.titleValue || "";
  titleWrap.append(titleInput);
  doc.append(titleWrap);

  const page = {
    doc,
    titleWrites: 0,
    timeouts: [],
    publishClicks: 0,
    async waitForSelector(sel) {
      const node = doc.querySelector(sel);
      if (!node) throw new Error("未找到 " + sel);
      return node;
    },
    async waitForTimeout(ms) {
      page.timeouts.push(ms);
    },
    async click(sel) {
      if (String(sel).includes("submit")) page.publishClicks += 1;
      const node = doc.querySelector(sel);
      if (node) node.click();
      return node;
    },
    async $(sel) {
      return doc.querySelector(sel);
    },
    async evaluate(fn, arg) {
      const prev = global.document;
      global.document = doc;
      try {
        return fn(arg);
      } finally {
        if (prev === undefined) delete global.document;
        else global.document = prev;
      }
    },
    keyboard: {
      async press(key) {
        if (key === "Backspace") titleInput.value = "";
      },
      async type(text) {
        page.titleWrites += 1;
        titleInput.value = String(text);
        if (opts.rewriteTitleTo != null) titleInput.value = opts.rewriteTitleTo;
      },
    },
  };
  return page;
}

async function main() {
  assert.strictEqual(blbl.BLBL_DEFAULT_CATEGORY, "人工智能");
  assert.strictEqual(blbl.resolveBlblCategory({}), "人工智能");
  assert.strictEqual(blbl.resolveBlblCategory({ data: {} }), "人工智能");
  assert.strictEqual(
    blbl.resolveBlblCategory({ data: { blblCategory: "   " } }),
    "人工智能"
  );
  assert.strictEqual(
    blbl.resolveBlblCategory({ publishOptions: { blblCategory: "知识" } }),
    "知识"
  );
  assert.strictEqual(
    blbl.resolveBlblCategory({
      data: { blblCategory: "科技" },
      publishOptions: { blblCategory: "知识" },
    }),
    "科技"
  );
  console.log("default category passed");

  const baseArgs = ["-p", "blbl", "--phone", "13800138000", "-f", "./v.mp4", "-t", "标题"];
  const missing = publishArgs.parsePublishArgs(baseArgs);
  assert.strictEqual(missing.ok, true, missing.error);
  assert.strictEqual(missing.value.blblCategory, null);
  assert.deepStrictEqual(missing.value.publishOptions, {});
  assert.strictEqual(blbl.resolveBlblCategory({ publishOptions: missing.value.publishOptions }), "人工智能");

  const named = publishArgs.parsePublishArgs([...baseArgs, "--blbl-category", "知识"]);
  assert.strictEqual(named.ok, true, named.error);
  assert.strictEqual(named.value.blblCategory, "知识");
  assert.strictEqual(named.value.publishOptions.blblCategory, "知识");

  const dyIgnored = publishArgs.parsePublishArgs([
    "-p",
    "dy",
    "--phone",
    "13800138000",
    "-f",
    "./v.mp4",
    "-t",
    "标题",
    "--blbl-category",
    "人工智能",
  ]);
  assert.strictEqual(dyIgnored.ok, true, dyIgnored.error);
  assert.deepStrictEqual(dyIgnored.value.publishOptions, {});

  const missingValue = publishArgs.parsePublishArgs([...baseArgs, "--blbl-category"]);
  assert.strictEqual(missingValue.ok, false);
  assert.ok(publishArgs.publishHelpText().includes("--blbl-category"));

  const httpArgv = publishArgs.publishBodyToArgv({
    platform: "blbl",
    phone: "13800138000",
    file: "./v.mp4",
    title: "标题",
    blblCategory: "知识",
  });
  assert.ok(httpArgv.includes("--blbl-category"));
  assert.ok(httpArgv.includes("知识"));
  const httpParsed = publishArgs.parsePublishArgs(httpArgv);
  assert.strictEqual(httpParsed.ok, true, httpParsed.error);
  assert.strictEqual(httpParsed.value.publishOptions.blblCategory, "知识");
  console.log("cli/http category args passed");

  const xlsxRows = textSanitize.normalizeBatchXlsxRows([
    { 文件名: "a.mp4", 标题: "甲", B站分区: " 知识 " },
    { 文件名: "b.mp4", 标题: "乙" },
    { fileName: "c.mp4", blblCategory: "科技" },
  ]);
  assert.strictEqual(xlsxRows[0].blblCategory, "知识");
  assert.strictEqual(xlsxRows[1].blblCategory, "");
  assert.strictEqual(xlsxRows[2].blblCategory, "科技");
  console.log("xlsx B站分区 passed");

  const picked = createPage({ categoryText: "游戏" });
  const pickedCategory = await blbl.applyBlblCategory(
    picked,
    blbl.resolveBlblCategory({})
  );
  assert.strictEqual(pickedCategory, "人工智能");
  assert.strictEqual(
    picked.doc.querySelector("p.select-item-cont").textContent.replace(/\s+/g, ""),
    "人工智能"
  );
  const clicked = picked.doc
    .querySelectorAll("div.drop-list-v2-item")
    .find((node) => node.getAttribute("title") === "人工智能");
  assert.ok(clicked);
  assert.strictEqual(picked.publishClicks, 0);
  console.log("select 人工智能 passed");

  const missingCat = createPage({ categoryText: "游戏" });
  await assert.rejects(
    () => blbl.applyBlblCategory(missingCat, "影视"),
    (err) => {
      assert.strictEqual(err.message, "哔哩哔哩分区设置失败：目标=影视，当前=游戏");
      assert.strictEqual(err.noRetry, undefined);
      return true;
    }
  );
  assert.strictEqual(
    missingCat.timeouts.filter((ms) => ms === 400).length,
    2,
    "找不到分区应再试 1 次"
  );
  assert.strictEqual(missingCat.publishClicks, 0);
  console.log("missing category passed");

  const rewritten = createPage({
    categoryText: "游戏",
    rewriteTitleTo: "mm-e2e-test",
  });
  let passedGate = false;
  await assert.rejects(
    async () => {
      await blbl.applyBlblCategory(rewritten, "人工智能");
      await blbl.ensureBlblTitle(rewritten, "我的标题");
      await blbl.finalCheckBlblTitle(rewritten, "我的标题", "mm-e2e-test");
      await blbl.assertBlblCategoryFinal(rewritten, "人工智能");
      passedGate = true;
      rewritten.publishClicks += 1;
    },
    (err) => {
      assert.strictEqual(
        err.message,
        "哔哩哔哩标题被页面改写（当前=mm-e2e-test），未点击发布"
      );
      assert.strictEqual(err.noRetry, undefined);
      return true;
    }
  );
  assert.strictEqual(passedGate, false);
  assert.strictEqual(rewritten.publishClicks, 0);
  assert.strictEqual(
    rewritten.titleWrites,
    blbl.BLBL_TITLE_EXTRA_RETRIES + 2,
    "写入重试 2 次后再加终检重填 1 次"
  );
  assert.strictEqual(
    rewritten.timeouts.filter((ms) => ms === blbl.BLBL_TITLE_RETRY_DELAY_MS).length,
    blbl.BLBL_TITLE_EXTRA_RETRIES
  );
  console.log("title rewritten before click passed");

  assert.strictEqual(blbl.isBlblFilenameRewrite("mm-e2e-test", "mm-e2e-test"), true);
  assert.strictEqual(blbl.isBlblFilenameRewrite("mm-e2e-test.mp4", "mm-e2e-test"), true);
  assert.strictEqual(blbl.isBlblFilenameRewrite("我的标题", "mm-e2e-test"), false);
  assert.strictEqual(
    blbl.resolveBlblFileStem({ filePath: "/tmp/z10-getu-final-78s-bgm-v4.mp4" }),
    "z10-getu-final-78s-bgm-v4"
  );

  const src = fs.readFileSync(
    path.join(root, "src/main/services/upLoad/blbl.js"),
    "utf8"
  );
  const finalAt = src.indexOf("await finalCheckBlblTitle(page, text.title, fileStem)");
  const clickAt = src.indexOf("await page.click(BLBL_SELECTORS.submitAdd");
  assert.ok(finalAt > 0 && clickAt > finalAt, "终检必须在点击发布之前");
  assert.ok(src.includes("2026-12-01 真机校准"));
  assert.ok(!/noRetry\s*:\s*true/.test(src), "点击前失败不得标记 noRetry");
  console.log("click order passed");

  assert.deepStrictEqual(cover.compute16x9CoverLayout(1440, 1080), {
    targetW: 1920,
    targetH: 1080,
    fgW: 1440,
    fgH: 1080,
    fgX: 240,
    fgY: 0,
    bgCrop: { x: 0, y: 135, width: 1440, height: 810 },
    blurW: 48,
    blurH: 27,
  });
  assert.deepStrictEqual(cover.compute16x9CoverLayout(1080, 1440), {
    targetW: 1920,
    targetH: 1080,
    fgW: 810,
    fgH: 1080,
    fgX: 555,
    fgY: 0,
    bgCrop: { x: 0, y: 416, width: 1080, height: 608 },
    blurW: 48,
    blurH: 27,
  });
  assert.strictEqual(cover.computeHorizontalFromVerticalLayout(1080, 1440).blurW, 36);
  assert.strictEqual(cover.computeHorizontalFromVerticalLayout(1080, 1440).targetW, 1440);
  console.log("16:9 layout passed");

  console.log("test-blbl-publish passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
