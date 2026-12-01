"use strict";

/**
 * 哔哩哔哩发布前分区 / 标题终检 / 自定义封面（4:3 弹窗）/ 16:9 布局。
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
    this.style = { backgroundImage: "" };
    this.dispatched = [];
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
  dispatchEvent(ev) {
    this.dispatched.push(ev);
  }
  matchesSingle(simple) {
    const raw = String(simple || "").trim();
    if (!raw) return false;
    let rest = raw;
    const idM = rest.match(/#([\w-]+)/);
    if (idM) {
      if (this.getAttribute("id") !== idM[1]) return false;
      rest = rest.replace(/#[\w-]+/, "");
    }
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
  if (props && props.id) node.attrs.id = props.id;
  if (props && props.type) node.attrs.type = props.type;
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

function installMouseEvent() {
  if (typeof global.MouseEvent === "function") return;
  global.MouseEvent = class MouseEvent {
    constructor(type, init) {
      this.type = type;
      this.bubbles = !!(init && init.bubbles);
      this.cancelable = !!(init && init.cancelable);
    }
  };
}

function cover43Tree(panelClass) {
  const doc = new MiniEl("div");
  const panels = el("div", { class: "cover-editor-panel-canvas" });
  const panel = el("div", { class: panelClass });
  const canvas = el("canvas", { id: "editor_4_3" });
  panel.append(el("div", { text: "首页推荐封面（4:3）" }));
  panel.append(canvas);
  panels.append(panel);
  doc.append(panels);
  return { doc, canvas };
}

/**
 * 封面弹窗桩。空画布 / 已有画布、同步确认、签名不变都可以配。
 * waitForTimeout 不真的睡觉，轮询次数由调用方的回合数决定。
 */
function createCoverPage(options) {
  const opts = options || {};
  const doc = new MiniEl("div");
  const page = {
    doc,
    trace: [],
    uploads: [],
    timeouts: [],
    publishClicks: 0,
    syncClicks: 0,
    decoyClicks: 0,
    submitClicks: 0,
    canvas: null,
    dialog: null,
  };
  const main = el("div", { class: "cover-main" });
  if (opts.initialBackground) {
    const img = el("div", { class: "cover-img", text: "封面设置" });
    img.style.backgroundImage = opts.initialBackground;
    img.setAttribute("src", "data:image/png;base64,old-src");
    img.onClick = () => page.trace.push("entry:img");
    main.append(img);
  } else {
    const empty = el("div", { class: "cover-empty" });
    empty.onClick = () => page.trace.push("entry:empty");
    const icon = el("img", { class: "add-icon" });
    icon.setAttribute("src", "data:image/png;base64,add");
    main.append(empty);
    main.append(icon);
  }
  doc.append(main);

  const decoy = el("button", {
    class: "bcc-button bcc-button--primary",
    text: "确认同步",
  });
  decoy.onClick = () => {
    page.decoyClicks += 1;
  };
  doc.append(decoy);

  const dialog = el("div", { class: "cover-editor bcc-dialog__wrap" });
  dialog.rect = { x: 0, y: 0, left: 0, top: 0, width: 800, height: 600 };
  page.dialog = dialog;
  if (opts.emptyCanvas) {
    const empty16 = el("div", {
      class: "cover-editor-panel-canvas-empty ratio_16_9",
    });
    empty16.append(el("input", { type: "file" }));
    const empty43 = el("div", {
      class: "cover-editor-panel-canvas-empty ratio_4_3",
    });
    empty43.append(el("input", { type: "file" }));
    dialog.append(empty16);
    dialog.append(empty43);
  } else {
    const panels = el("div", { class: "cover-editor-panel-canvas" });
    const panel43 = el("div", { class: opts.inactive43 ? "inactive" : "active" });
    const canvas = el("canvas", { id: "editor_4_3" });
    canvas.dispatchEvent = (ev) => {
      canvas.dispatched.push(ev);
      if (ev && ev.type === "mousedown") page.trace.push("activate");
    };
    panel43.append(el("div", { text: "首页推荐封面（4:3）" }));
    panel43.append(canvas);
    const panel169 = el("div", { class: opts.inactive43 ? "active" : "inactive" });
    panel169.append(el("div", { text: "个人空间封面（16:9）" }));
    panel169.append(el("canvas", { id: "editor_16_9" }));
    panels.append(panel43);
    panels.append(panel169);
    dialog.append(panels);
    const upload = el("div", { class: "cover-upload" });
    upload.append(el("input", { type: "file" }));
    dialog.append(upload);
    page.canvas = canvas;
  }
  const actions = el("div", { class: "cover-editor-content-right-bottom" });
  const submit = el("div", { class: "button submit", text: "完成" });
  actions.append(submit);
  dialog.append(actions);
  doc.append(dialog);

  const syncWrap = el("div", { class: "bcc-dialog" });
  const syncContent = el("div", {
    class: "sync-confirm-content",
    text: "未修改可能导致不同场景封面展示不一致。是否将「4:3封面」的改动同步到「16:9封面」？",
  });
  syncContent.rect = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };
  const syncBtn = el("button", {
    class: "bcc-button bcc-button--primary",
    text: "确认同步",
  });
  syncBtn.onClick = () => {
    page.syncClicks += 1;
    page.trace.push("sync");
  };
  syncWrap.append(syncContent);
  syncWrap.append(syncBtn);
  doc.append(syncWrap);

  const publishWrap = el("div", { class: "submit-container" });
  const publish = el("button", { class: "submit-add", text: "立即投稿" });
  publish.onClick = () => {
    page.publishClicks += 1;
    page.trace.push("publish");
  };
  publishWrap.append(publish);
  doc.append(publishWrap);

  function applySuccess() {
    dialog.rect = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };
    let img = main.querySelector(".cover-img");
    if (!img) {
      img = el("div", { class: "cover-img", text: "封面设置" });
      main.append(img);
    }
    img.setAttribute("src", "data:image/png;base64,not-signature");
    img.style.backgroundImage =
      opts.nextBackground ||
      'url("https://archive.biliimg.com/bfs/archive/applied.jpg")';
  }

  submit.onClick = () => {
    page.submitClicks += 1;
    page.trace.push("submit");
    if (opts.sync && page.submitClicks === 1) {
      syncContent.rect = { x: 0, y: 0, left: 0, top: 0, width: 320, height: 80 };
      return;
    }
    if (opts.stuck) return;
    applySuccess();
  };

  page.waitForSelector = async (sel) => {
    const node = doc.querySelector(sel);
    if (!node) throw new Error("未找到 " + sel);
    return node;
  };
  page.waitForTimeout = async (ms) => {
    page.timeouts.push(ms);
  };
  page.click = async (sel) => {
    const node = doc.querySelector(sel);
    if (node && typeof node.click === "function") node.click();
    return node;
  };
  page.$ = async (sel) => {
    const node = doc.querySelector(sel);
    if (!node) return null;
    node.uploadFile = async (file) => {
      page.uploads.push({
        selector: sel,
        file,
        parentClass: node.parentElement ? node.parentElement.className : "",
      });
      page.trace.push("upload");
    };
    return node;
  };
  page.evaluate = async (fn, arg) => {
    const prev = global.document;
    global.document = doc;
    try {
      return fn(arg);
    } finally {
      if (prev === undefined) delete global.document;
      else global.document = prev;
    }
  };
  page.evaluateHandle = async (fn) => {
    const prev = global.document;
    global.document = doc;
    let found = null;
    try {
      found = typeof fn === "function" ? fn(doc) : null;
    } finally {
      if (prev === undefined) delete global.document;
      else global.document = prev;
    }
    return {
      asElement() {
        return found;
      },
      dispose() {},
    };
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
  assert.ok(src.includes("2026-12-01 真机校准第 2 轮"));
  assert.ok(!/resolveBlbl16x9Cover\s*\(/.test(src), "blbl 不再调用 1920×1080 合成");
  assert.ok(src.includes("resolveDualCoversForUpload"));
  assert.ok(!/noRetry\s*:\s*true/.test(src), "点击前失败不得标记 noRetry");
  console.log("click order passed");

  installMouseEvent();
  assert.strictEqual(
    blbl.BLBL_SELECTORS.coverEmpty43Input,
    '.cover-editor-panel-canvas-empty.ratio_4_3 input[type="file"]'
  );
  assert.strictEqual(
    blbl.BLBL_SELECTORS.coverUploadInput,
    '.cover-editor .cover-upload input[type="file"]'
  );
  assert.strictEqual(blbl.BLBL_SELECTORS.coverCanvas43, "#editor_4_3");
  assert.strictEqual(blbl.BLBL_SELECTORS.coverSync, ".sync-confirm-content");
  assert.strictEqual(blbl.BLBL_COVER_DIALOG_SETTLE_MS, 1500);
  assert.strictEqual(blbl.BLBL_COVER_UPLOAD_SETTLE_MS, 4000);
  assert.strictEqual(blbl.BLBL_COVER_SYNC_TIMEOUT_MS, 10000);
  assert.strictEqual(blbl.BLBL_COVER_CANVAS_TIMEOUT_MS, 15000);

  const sigDoc = new MiniEl("div");
  const sigMain = el("div", { class: "cover-main" });
  const sigImg = el("div", { class: "cover-img", text: "封面设置" });
  sigImg.setAttribute("src", "https://archive.biliimg.com/bfs/archive/from-src.jpg");
  sigMain.style.backgroundImage = 'url("https://parent.example/ignored.jpg")';
  sigMain.append(sigImg);
  sigDoc.append(sigMain);
  const sigEmpty = new MiniEl("div");
  const emptyMain = el("div", { class: "cover-main" });
  const addIcon = el("img", { class: "add-icon" });
  addIcon.setAttribute("src", "data:image/png;base64,add");
  emptyMain.append(el("div", { class: "cover-empty" }));
  emptyMain.append(addIcon);
  sigEmpty.append(emptyMain);
  assert.strictEqual(blbl.readBlblMainCoverSignature(sigEmpty), "");
  assert.strictEqual(blbl.readBlblMainCoverSignature(sigDoc), "");
  sigImg.style.backgroundImage = "none";
  assert.strictEqual(blbl.readBlblMainCoverSignature(sigDoc), "");
  sigImg.style.backgroundImage =
    'url("https://archive.biliimg.com/bfs/archive/from-bg.jpg")';
  assert.strictEqual(
    blbl.readBlblMainCoverSignature(sigDoc),
    'url("https://archive.biliimg.com/bfs/archive/from-bg.jpg")'
  );
  console.log("cover signature reads backgroundImage");

  const inactive = cover43Tree("inactive");
  const switched = blbl.ensureBlblCover43Active(inactive.doc);
  assert.strictEqual(switched.switched, true);
  assert.deepStrictEqual(
    inactive.canvas.dispatched.map((ev) => ev.type),
    ["mousedown", "mouseup", "click"]
  );
  assert.ok(inactive.canvas.dispatched.every((ev) => ev.bubbles === true));
  const active = cover43Tree("active");
  const stayed = blbl.ensureBlblCover43Active(active.doc);
  assert.strictEqual(stayed.switched, false);
  assert.strictEqual(active.canvas.dispatched.length, 0);
  console.log("cover 4:3 activate uses mousedown");

  const entryEmpty = new MiniEl("div");
  const entryMain = el("div", { class: "cover-main" });
  entryMain.append(el("div", { class: "cover-empty" }));
  entryEmpty.append(entryMain);
  assert.strictEqual(blbl.blblCoverOpenKind(entryEmpty), "empty");
  const entrySet = new MiniEl("div");
  const setMain = el("div", { class: "cover-main" });
  setMain.append(el("div", { class: "cover-empty" }));
  setMain.append(el("div", { class: "cover-img", text: "封面设置" }));
  entrySet.append(setMain);
  assert.strictEqual(blbl.blblCoverOpenKind(entrySet), "img");
  console.log("cover open entry passed");

  const appliedBg = 'url("https://archive.biliimg.com/bfs/archive/applied.jpg")';
  const noSync = createCoverPage({ inactive43: true, nextBackground: appliedBg });
  const noSyncSig = await blbl.applyBlblCustomCover(noSync, "/tmp/cover-4x3.jpg");
  assert.strictEqual(noSyncSig, appliedBg);
  assert.ok(!noSyncSig.includes("data:image"));
  assert.strictEqual(
    noSync.doc.querySelector(".cover-main .cover-img").getAttribute("src"),
    "data:image/png;base64,not-signature"
  );
  assert.strictEqual(noSync.dialog.rect.width, 0);
  assert.strictEqual(noSync.syncClicks, 0);
  assert.strictEqual(noSync.decoyClicks, 0);
  assert.strictEqual(noSync.submitClicks, 1);
  assert.strictEqual(noSync.publishClicks, 0);
  assert.deepStrictEqual(noSync.trace, ["entry:empty", "activate", "upload", "submit"]);
  assert.strictEqual(noSync.uploads.length, 1);
  assert.strictEqual(noSync.uploads[0].selector, blbl.BLBL_SELECTORS.coverUploadInput);
  assert.strictEqual(noSync.uploads[0].file, "/tmp/cover-4x3.jpg");
  assert.deepStrictEqual(
    noSync.canvas.dispatched.map((ev) => ev.type),
    ["mousedown", "mouseup", "click"]
  );
  assert.strictEqual(noSync.timeouts.filter((ms) => ms === 1500).length, 1);
  assert.strictEqual(noSync.timeouts.filter((ms) => ms === 4000).length, 1);
  assert.strictEqual(noSync.timeouts.filter((ms) => ms === 500).length, 0);
  console.log("cover closes without sync confirm");

  const withSync = createCoverPage({ sync: true, nextBackground: appliedBg });
  const syncSig = await blbl.applyBlblCustomCover(withSync, "/tmp/cover-4x3.jpg");
  assert.strictEqual(syncSig, appliedBg);
  assert.strictEqual(withSync.syncClicks, 1);
  assert.strictEqual(withSync.decoyClicks, 0);
  assert.strictEqual(withSync.submitClicks, 2);
  assert.strictEqual(withSync.publishClicks, 0);
  assert.deepStrictEqual(withSync.trace, [
    "entry:empty",
    "upload",
    "submit",
    "sync",
    "submit",
  ]);
  assert.strictEqual(withSync.timeouts.filter((ms) => ms === 500).length, 0);
  console.log("cover sync confirm then submit again");

  const existing = createCoverPage({
    initialBackground: 'url("https://archive.biliimg.com/bfs/archive/old.jpg")',
    nextBackground: appliedBg,
  });
  const existingSig = await blbl.applyBlblCustomCover(existing, "/tmp/cover-4x3.jpg");
  assert.strictEqual(existingSig, appliedBg);
  assert.ok(existing.trace.includes("entry:img"));
  assert.ok(!existing.trace.includes("entry:empty"));
  assert.strictEqual(existing.publishClicks, 0);
  console.log("existing cover clicks cover-img");

  const stuck = createCoverPage({ stuck: true });
  const logged = [];
  const origError = console.error;
  console.error = (...args) => {
    logged.push(args.map((item) => String(item)).join(" "));
  };
  let passedCoverGate = false;
  try {
    await assert.rejects(
      async () => {
        await blbl.applyBlblCustomCover(stuck, "/tmp/cover-4x3.jpg");
        passedCoverGate = true;
        stuck.publishClicks += 1;
      },
      (err) => {
        assert.strictEqual(
          err.message,
          "哔哩哔哩自定义封面设置失败（阶段=确认封面生效）"
        );
        assert.strictEqual(err.noRetry, undefined);
        return true;
      }
    );
  } finally {
    console.error = origError;
  }
  assert.strictEqual(passedCoverGate, false);
  assert.strictEqual(stuck.publishClicks, 0);
  assert.ok(!stuck.trace.includes("publish"));
  assert.ok(logged.some((line) => line.includes("当前签名=(空)")));
  assert.strictEqual(stuck.timeouts.filter((ms) => ms === 4000).length, 1);
  assert.strictEqual(
    stuck.timeouts.filter((ms) => ms === blbl.BLBL_COVER_SYNC_INTERVAL_MS).length,
    Math.round(blbl.BLBL_COVER_SYNC_TIMEOUT_MS / blbl.BLBL_COVER_SYNC_INTERVAL_MS)
  );
  assert.strictEqual(
    stuck.timeouts.filter((ms) => ms === blbl.BLBL_COVER_CANVAS_INTERVAL_MS).length,
    1 + Math.round(blbl.BLBL_COVER_CANVAS_TIMEOUT_MS / blbl.BLBL_COVER_CANVAS_INTERVAL_MS)
  );
  console.log("unchanged cover signature blocks publish");

  const emptyCanvas = createCoverPage({ emptyCanvas: true, nextBackground: appliedBg });
  const emptySig = await blbl.applyBlblCustomCover(emptyCanvas, "/tmp/cover-4x3.jpg");
  assert.strictEqual(emptySig, appliedBg);
  assert.strictEqual(emptyCanvas.uploads.length, 1);
  assert.strictEqual(
    emptyCanvas.uploads[0].selector,
    blbl.BLBL_SELECTORS.coverEmpty43Input
  );
  assert.ok(emptyCanvas.uploads[0].parentClass.includes("ratio_4_3"));
  assert.ok(!emptyCanvas.uploads[0].parentClass.includes("ratio_16_9"));
  assert.ok(!emptyCanvas.trace.includes("activate"));
  assert.strictEqual(emptyCanvas.publishClicks, 0);
  console.log("empty canvas uses ratio_4_3 input");

  const missingCover = createCoverPage();
  await assert.rejects(
    () =>
      blbl.handleBlblCover(missingCover, {
        data: { coverPath: "/tmp/mm-r39-no-such-vertical.jpg" },
      }),
    (err) => {
      assert.strictEqual(err.message, "哔哩哔哩自定义封面设置失败（阶段=生成4:3）");
      assert.strictEqual(err.noRetry, undefined);
      return true;
    }
  );
  assert.deepStrictEqual(missingCover.uploads, []);
  assert.strictEqual(missingCover.publishClicks, 0);
  assert.ok(!missingCover.trace.includes("entry:empty"));
  console.log("missing vertical cover fails before upload");

  const noCustom = createCoverPage();
  await blbl.handleBlblCover(noCustom, { data: {} });
  assert.deepStrictEqual(noCustom.uploads, []);
  assert.strictEqual(noCustom.publishClicks, 0);
  assert.ok(!noCustom.trace.includes("publish"));
  console.log("no cover keeps auto frame path");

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
