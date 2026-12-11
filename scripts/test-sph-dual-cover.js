"use strict";

/**
 * 视频号双封面（3:4 个人主页卡片 + 4:3 分享卡片）+ 竖屏单封面模式 + 多平台分封面覆盖单测：
 * 1. inspectSphCoverSlots：
 *    - 竖屏视频真实 DOM（单槽位「个人主页和分享卡片(3:4)」）→ mode="single", hasHorizontalSlot=false
 *    - 横屏视频双槽位 DOM（左 3:4 无 .cover-img-vertical + 右 .horizon-cover-wrap）→ mode="dual"
 *    - 横屏视频左槽位改名 / CSS background-image → 仍能精确定位并读到 src，不误点横槽位
 * 2. applySphDualCovers：
 *    - 竖屏单槽位：仅上传 3:4，干净跳过 4:3（不抛 slot-not-found、不触发横封面上传）
 *    - 横屏双槽位：左 3:4（无 .cover-img-vertical）+ 右 4:3 依次上传并校验 src 变化；
 *      双弹窗共存时优先选当前可见弹窗里的 file input
 * 3. parsePublishRequests：多平台目标可分别覆写 cover / horizontalCover（sph 3:4+4:3，bjh 3:4+16:9）
 * 4. sph.js 源码回归：verifyPublishOutcome 不再引用作用域外的 text.title
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "test/.cache/sph-dual-cover");
fs.mkdirSync(outDir, { recursive: true });

const sphOut = path.join(outDir, "sph.cjs");
buildSync({
  entryPoints: [path.join(root, "src/main/services/upLoad/sph.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: sphOut,
  external: ["electron"],
});
delete require.cache[sphOut];
const sph = require(sphOut);

const parseOut = path.join(outDir, "parse.cjs");
buildSync({
  entryPoints: [path.join(root, "src/main/cli/parsePublishArgs.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: parseOut,
  external: ["electron"],
});
delete require.cache[parseOut];
const { parseMultiPublishRequest } = require(parseOut);

class MiniEl {
  constructor(tag = "div") {
    this.tagName = String(tag || "div").toUpperCase();
    this.attrs = {};
    this.children = [];
    this.parentElement = null;
    this._text = "";
    this.rect = { x: 0, y: 0, left: 0, top: 0, width: 100, height: 100 };
    this.style = { display: "block", visibility: "visible", backgroundImage: "" };
    this.disabled = false;
  }
  append(...kids) {
    for (const k of kids) {
      if (!k) continue;
      k.parentElement = this;
      this.children.push(k);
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
  get accept() {
    return String(this.attrs.accept || "");
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent || "").join("");
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  setAttribute(name, val) {
    this.attrs[name] = String(val);
  }
  removeAttribute(name) {
    delete this.attrs[name];
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  click() {
    this.clicked = (this.clicked || 0) + 1;
    if (typeof this.onClick === "function") this.onClick(this);
  }
  asElement() {
    return this;
  }
  matchesSingle(simple) {
    const raw = String(simple || "").trim();
    if (!raw) return false;
    if (raw === "*") return true;
    // 支持简单后代/子代选择器（按空格或 > 拆分）
    if (/\s+>\s+/.test(raw)) {
      const parts = raw.split(/\s+>\s+/);
      if (!this.matchesSingle(parts[parts.length - 1])) return false;
      return Boolean(
        this.parentElement &&
          this.parentElement.matchesSingle(parts.slice(0, -1).join(" > "))
      );
    }
    if (/\s+/.test(raw)) {
      const parts = raw.split(/\s+/);
      if (!this.matchesSingle(parts[parts.length - 1])) return false;
      const ancestorSel = parts.slice(0, -1).join(" ");
      let p = this.parentElement;
      while (p) {
        if (p.matchesSingle(ancestorSel)) return true;
        p = p.parentElement;
      }
      return false;
    }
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
    for (const m of rest.matchAll(/\.([\w-]+)/g)) {
      const cls = this.className.split(/\s+/).filter(Boolean);
      if (!cls.includes(m[1])) return false;
    }
    rest = rest.replace(/\.([\w-]+)/g, "");
    const attrRe = /\[([\w-]+)(?:([*^$]?)=["']([^"']*)["'](?:\s+[iI])?)?\]/g;
    for (const m of rest.matchAll(attrRe)) {
      const attr = m[1] === "class" ? this.className : this.getAttribute(m[1]);
      if (m[2] == null) {
        if (attr == null || attr === "") return false;
      } else if (m[2] === "*") {
        if (!String(attr || "").toLowerCase().includes(m[3].toLowerCase())) return false;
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
  const n = new MiniEl(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "text") n._text = v;
    else if (k === "w") n.rect.width = v;
    else if (k === "h") n.rect.height = v;
    else if (k === "bg") n.style.backgroundImage = v;
    else if (k === "onClick") n.onClick = v;
    else if (k === "uploadFile") n.uploadFile = v;
    else n.attrs[k] = String(v);
  }
  for (const c of children) n.append(c);
  return n;
}

function makeShadowPage(shadowRoot) {
  const host = el("wujie-app", { class: "wujie_iframe" });
  host.shadowRoot = shadowRoot;
  const doc = el("document", {}, [host]);

  function withDom(fn) {
    const prevDoc = global.document;
    const prevStyle = global.getComputedStyle;
    global.document = doc;
    global.getComputedStyle = (node) => ({
      display: (node && node.style && node.style.display) || "block",
      visibility: (node && node.style && node.style.visibility) || "visible",
      backgroundImage: (node && node.style && node.style.backgroundImage) || "none",
    });
    try {
      return fn();
    } finally {
      if (prevDoc === undefined) delete global.document;
      else global.document = prevDoc;
      if (prevStyle === undefined) delete global.getComputedStyle;
      else global.getComputedStyle = prevStyle;
    }
  }

  return {
    async evaluate(fn, ...args) {
      return withDom(() => (typeof fn === "string" ? eval(fn) : fn(...args)));
    },
    async evaluateHandle(fn, ...args) {
      const node = withDom(() => fn(...args));
      return {
        asElement: () => node || null,
      };
    },
    async waitForFunction(fn, opts, ...args) {
      const ok = withDom(() => fn(...args));
      if (!ok) throw new Error("waitForFunction failed");
      return true;
    },
    async waitForTimeout() {},
    keyboard: { async press() {} },
  };
}

function testInspectSphCoverSlots() {
  // 1) 竖屏视频真实 DOM：只有单槽位「个人主页和分享卡片(3:4)」
  const verticalRoot = el("root", {}, [
    el("div", { class: "cover-preview-wrap", w: 445, h: 98 }, [
      el("div", { class: "vertical-cover-wrap img-popover-wrap", w: 74, h: 98 }, [
        el("div", { class: "vertical-img-wrap", w: 74, h: 98 }, [
          el("img", {
            class: "vertical-img-size cover-img-vertical",
            src: "https://finder.video.qq.com/default-v.jpg",
            w: 74,
            h: 98,
          }),
        ]),
        el("div", { class: "cover-tips", text: "个人主页和分享卡片(3:4)", w: 74, h: 36 }),
      ]),
    ]),
  ]);
  const vInfo = sph.inspectSphCoverSlots(
    verticalRoot,
    sph.SPH_VERTICAL_COVER_SELECTORS,
    sph.SPH_HORIZONTAL_COVER_SELECTORS
  );
  assert.strictEqual(vInfo.mode, "single");
  assert.strictEqual(vInfo.hasVerticalSlot, true);
  assert.strictEqual(vInfo.hasHorizontalSlot, false);
  assert.strictEqual(vInfo.isCombinedSingleSlot, true);
  assert.strictEqual(vInfo.verticalSrc, "https://finder.video.qq.com/default-v.jpg");

  // 2) 横屏视频双槽位 DOM：左 3:4 槽位不含 .cover-img-vertical + 右 .horizon-cover-wrap
  const dualRoot = el("root", {}, [
    el("div", { class: "cover-preview-wrap", w: 445, h: 120 }, [
      el("div", { class: "vertical-cover-wrap img-popover-wrap", w: 74, h: 98 }, [
        el("img", {
          class: "cover-img-plain",
          src: "https://finder.video.qq.com/default-home-34.jpg",
          w: 74,
          h: 98,
        }),
        el("div", { class: "cover-tips", text: "个人主页卡片(3:4)", w: 74, h: 24 }),
      ]),
      el("div", { class: "horizon-cover-wrap img-popover-wrap", w: 130, h: 98 }, [
        el("img", {
          class: "cover-img-horizon",
          src: "https://finder.video.qq.com/default-share-43.jpg",
          w: 130,
          h: 98,
        }),
        el("div", { class: "cover-tips", text: "分享卡片(4:3)", w: 130, h: 24 }),
      ]),
    ]),
  ]);
  const dInfo = sph.inspectSphCoverSlots(
    dualRoot,
    sph.SPH_VERTICAL_COVER_SELECTORS,
    sph.SPH_HORIZONTAL_COVER_SELECTORS
  );
  assert.strictEqual(dInfo.mode, "dual");
  assert.strictEqual(dInfo.hasVerticalSlot, true);
  assert.strictEqual(dInfo.hasHorizontalSlot, true);
  assert.strictEqual(dInfo.verticalSrc, "https://finder.video.qq.com/default-home-34.jpg");
  assert.strictEqual(dInfo.horizontalSrc, "https://finder.video.qq.com/default-share-43.jpg");

  // 3) 横屏视频左槽位改名且用 CSS background-image
  const renamedRoot = el("root", {}, [
    el("div", { class: "cover-preview-wrap", w: 445, h: 120 }, [
      el("div", { class: "profile-card-box", w: 74, h: 98 }, [
        el("div", {
          class: "thumb-bg",
          w: 74,
          h: 98,
          bg: 'url("https://finder.video.qq.com/bg-home-34.jpg")',
        }),
        el("div", { class: "cover-tips", text: "个人主页卡片", w: 74, h: 24 }),
      ]),
      el("div", { class: "horizon-cover-wrap", w: 130, h: 98 }, [
        el("img", { src: "https://finder.video.qq.com/share-43.jpg", w: 130, h: 98 }),
      ]),
    ]),
  ]);
  const rInfo = sph.inspectSphCoverSlots(
    renamedRoot,
    sph.SPH_VERTICAL_COVER_SELECTORS,
    sph.SPH_HORIZONTAL_COVER_SELECTORS
  );
  assert.strictEqual(rInfo.mode, "dual");
  assert.strictEqual(rInfo.hasVerticalSlot, true);
  assert.strictEqual(rInfo.hasHorizontalSlot, true);
  assert.strictEqual(rInfo.verticalSrc, "https://finder.video.qq.com/bg-home-34.jpg");
  console.log("✓ inspectSphCoverSlots 正确区分竖屏单槽位与横屏双槽位（含非 .cover-img-vertical 与背景图）");
}

async function testApplySphDualCovers() {
  const tmp = fs.mkdtempSync(path.join(outDir, "covers-"));
  const c34 = path.join(tmp, "cover_3x4.png");
  const c43 = path.join(tmp, "cover_4x3.png");
  fs.writeFileSync(c34, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(c43, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  // 1) 竖屏单槽位：即使同时传了 3:4 与 4:3，只上传 3:4，干净跳过 4:3
  {
    const uploads = [];
    const vImg = el("img", {
      class: "vertical-img-size cover-img-vertical",
      src: "https://finder.video.qq.com/old-v.jpg",
      w: 74,
      h: 98,
    });
    const dlg = el("div", { class: "weui-desktop-dialog", w: 0, h: 0 });
    const uploadTab = el("span", { text: "上传封面", w: 80, h: 24 });
    const fileInput = el("input", {
      type: "file",
      accept: "image/jpeg,image/png",
      uploadFile: async (p) => {
        uploads.push({ slot: "v", path: p });
      },
    });
    const confirmBtn = el("button", {
      class: "weui-desktop-btn",
      text: "确认",
      w: 80,
      h: 32,
      onClick() {
        dlg.rect.width = 0;
        dlg.rect.height = 0;
        vImg.attrs.src = "https://finder.video.qq.com/new-v-3x4.jpg";
      },
    });
    dlg.append(
      el("div", { text: "编辑封面", w: 120, h: 24 }),
      uploadTab,
      el("div", { class: "single-cover-uploader-wrap" }, [fileInput]),
      confirmBtn
    );
    const vSlot = el(
      "div",
      {
        class: "vertical-cover-wrap img-popover-wrap",
        w: 74,
        h: 98,
        onClick() {
          dlg.rect.width = 640;
          dlg.rect.height = 480;
        },
      },
      [
        el("div", { class: "vertical-img-wrap", w: 74, h: 98 }, [vImg]),
        el("div", { class: "cover-tips", text: "个人主页和分享卡片(3:4)", w: 74, h: 36 }),
      ]
    );
    const rootNode = el("root", {}, [
      el("div", { class: "cover-preview-wrap", w: 445, h: 98 }, [vSlot, dlg]),
    ]);
    const page = makeShadowPage(rootNode);
    const res = await sph.applySphDualCovers(page, {
      coverPath: c34,
      coverPathH: c43,
      detectTimeoutMs: 0,
      waitAfterUploadMs: 0,
      pollTimeoutMs: 500,
      coverCompatImpl: {
        normalizeCoverForUpload: async (p) => p,
      },
    });
    assert.strictEqual(res.mode, "single");
    assert.strictEqual(res.verticalApplied, true);
    assert.strictEqual(res.horizontalApplied, false);
    assert.strictEqual(res.skippedHorizontal, true);
    assert.strictEqual(uploads.length, 1);
    assert.strictEqual(path.resolve(uploads[0].path), path.resolve(c34));
  }

  // 2) 横屏双槽位：左 3:4（无 .cover-img-vertical）+ 右 4:3（.horizon-cover-wrap），双弹窗共存时命中可见弹窗的 input
  {
    const uploads = [];
    const vImg = el("img", {
      class: "cover-img-horizon-style", // 故意不含 .cover-img-vertical，复现横屏视频真实 DOM
      src: "https://finder.video.qq.com/old-home.jpg",
      w: 74,
      h: 98,
    });
    const hImg = el("img", {
      class: "cover-img-horizon",
      src: "https://finder.video.qq.com/old-share.jpg",
      w: 130,
      h: 98,
    });

    const vDlg = el("div", { class: "weui-desktop-dialog", w: 0, h: 0 });
    const vInput = el("input", {
      type: "file",
      accept: "image/jpeg,image/png",
      uploadFile: async (p) => uploads.push({ dialog: "v", path: p }),
    });
    const vConfirm = el("button", {
      class: "weui-desktop-btn",
      text: "确认",
      w: 80,
      h: 32,
      onClick() {
        vDlg.rect.width = 0;
        vDlg.rect.height = 0;
        vImg.attrs.src = "https://finder.video.qq.com/new-home-3x4.jpg";
      },
    });
    vDlg.append(
      el("div", { text: "编辑个人主页卡片", w: 160, h: 24 }),
      el("span", { text: "上传封面", w: 80, h: 24 }),
      el("div", { class: "single-cover-uploader-wrap" }, [vInput]),
      vConfirm
    );

    const hDlg = el("div", { class: "weui-desktop-dialog", w: 0, h: 0 });
    const hInput = el("input", {
      type: "file",
      accept: "image/jpeg,image/png",
      uploadFile: async (p) => uploads.push({ dialog: "h", path: p }),
    });
    const hConfirm = el("button", {
      class: "weui-desktop-btn",
      text: "确认",
      w: 80,
      h: 32,
      onClick() {
        hDlg.rect.width = 0;
        hDlg.rect.height = 0;
        hImg.attrs.src = "https://finder.video.qq.com/new-share-4x3.jpg";
      },
    });
    hDlg.append(
      el("div", { text: "编辑分享卡片", w: 160, h: 24 }),
      el("span", { text: "上传封面", w: 80, h: 24 }),
      el("div", { class: "single-cover-uploader-wrap" }, [hInput]),
      hConfirm
    );

    const vSlot = el(
      "div",
      {
        class: "vertical-cover-wrap img-popover-wrap",
        w: 74,
        h: 98,
        onClick() {
          vDlg.rect.width = 640;
          vDlg.rect.height = 480;
        },
      },
      [vImg, el("div", { class: "cover-tips", text: "个人主页卡片(3:4)", w: 74, h: 24 })]
    );
    const hSlot = el(
      "div",
      {
        class: "horizon-cover-wrap img-popover-wrap",
        w: 130,
        h: 98,
        onClick() {
          hDlg.rect.width = 640;
          hDlg.rect.height = 480;
        },
      },
      [hImg, el("div", { class: "cover-tips", text: "分享卡片(4:3)", w: 130, h: 24 })]
    );

    // 故意把 vDlg 放在 hDlg 前面，校验打开 hDlg 时不会误拿隐藏的 vInput
    const rootNode = el("root", {}, [
      el("div", { class: "cover-preview-wrap", w: 445, h: 120 }, [vSlot, hSlot, vDlg, hDlg]),
    ]);
    const page = makeShadowPage(rootNode);
    const res = await sph.applySphDualCovers(page, {
      coverPath: c34,
      coverPathH: c43,
      detectTimeoutMs: 0,
      waitAfterUploadMs: 0,
      pollTimeoutMs: 500,
      coverCompatImpl: {
        resolveDualCoversForUpload: async ({ coverPath, coverPathH }) => ({
          verticalPath: coverPath,
          horizontalPath: coverPathH,
          horizontalAutoGenerated: false,
          horizontalGenWarning: "",
        }),
      },
    });
    assert.strictEqual(res.mode, "dual");
    assert.strictEqual(res.verticalApplied, true);
    assert.strictEqual(res.horizontalApplied, true);
    assert.strictEqual(res.skippedHorizontal, false);
    assert.deepStrictEqual(
      uploads.map((u) => [u.dialog, path.basename(u.path)]),
      [
        ["v", "cover_3x4.png"],
        ["h", "cover_4x3.png"],
      ]
    );
    assert.strictEqual(vImg.src, "https://finder.video.qq.com/new-home-3x4.jpg");
    assert.strictEqual(hImg.src, "https://finder.video.qq.com/new-share-4x3.jpg");
  }

  // 3) 横屏双槽位 + 真实复现「使用此素材作为封面？」ant-popover 气泡 + 两步确认（裁剪确定→预览确认）
  {
    const uploads = [];
    const vImg = el("img", {
      class: "vertical-img-size cover-img-horizontal",
      src: "https://finder.video.qq.com/old-home-2.jpg",
      w: 74,
      h: 98,
    });
    const hImg = el("img", {
      class: "horizon-img-size",
      src: "https://finder.video.qq.com/old-share-2.jpg",
      w: 128,
      h: 98,
    });

    const vDlg = el("div", { class: "weui-desktop-dialog", w: 0, h: 0 });
    const vInput = el("input", {
      type: "file",
      accept: "image/jpeg,image/png",
      uploadFile: async (p) => uploads.push({ dialog: "v", path: p }),
    });
    const vConfirm = el("button", {
      class: "weui-desktop-btn",
      text: "确认",
      w: 80,
      h: 32,
      onClick() {
        vDlg.rect.width = 0;
        vDlg.rect.height = 0;
        vImg.attrs.src = "https://finder.video.qq.com/new-home-3x4-2.jpg";
      },
    });
    vDlg.append(
      el("div", { text: "编辑个人主页卡片", w: 160, h: 24 }),
      el("span", { text: "上传封面", w: 80, h: 24 }),
      el("div", { class: "single-cover-uploader-wrap" }, [vInput]),
      vConfirm
    );

    const hDlg = el("div", { class: "weui-desktop-dialog", w: 0, h: 0 });
    const hInput = el("input", {
      type: "file",
      accept: "image/jpeg,image/png",
      uploadFile: async (p) => uploads.push({ dialog: "h", path: p }),
    });
    const hFinalConfirm = el("button", {
      class: "weui-desktop-btn",
      text: "确认",
      w: 0,
      h: 0,
      onClick() {
        hDlg.rect.width = 0;
        hDlg.rect.height = 0;
        hImg.attrs.src = "https://finder.video.qq.com/new-share-4x3-2.jpg";
      },
    });
    const hCropConfirm = el("button", {
      class: "weui-desktop-btn",
      text: "确定",
      w: 80,
      h: 32,
      onClick() {
        // 模拟两步弹窗：点「确定」后进入效果预览页，隐藏「确定」、露出「确认」
        hCropConfirm.rect.width = 0;
        hCropConfirm.rect.height = 0;
        hFinalConfirm.rect.width = 80;
        hFinalConfirm.rect.height = 32;
      },
    });
    hDlg.append(
      el("div", { text: "编辑分享卡片", w: 160, h: 24 }),
      el("span", { text: "上传封面", w: 80, h: 24 }),
      el("div", { class: "single-cover-uploader-wrap" }, [hInput]),
      hCropConfirm,
      hFinalConfirm
    );

    // 微信视频号「使用此素材作为封面？」气泡（初始隐藏）
    const reusePopover = el("div", {
      class: "ant-popover ant-popover-placement-right ant-popover-hidden",
      w: 0,
      h: 0,
    });
    const useMaterialBtn = el(
      "button",
      {
        class: "ant-btn ant-btn-primary",
        w: 90,
        h: 32,
        onClick() {
          throw new Error("严禁点击「使用素材」按钮");
        },
      },
      [el("span", { text: "使用素材", w: 60, h: 20 })]
    );
    const directEditBtn = el(
      "button",
      {
        class: "ant-btn",
        w: 90,
        h: 32,
        onClick() {
          reusePopover.attrs.class = "ant-popover ant-popover-placement-right ant-popover-hidden";
          reusePopover.rect.width = 0;
          reusePopover.rect.height = 0;
          hDlg.rect.width = 640;
          hDlg.rect.height = 480;
        },
      },
      [el("span", { text: "直接编辑", w: 60, h: 20 })]
    );
    reusePopover.append(
      el("div", { class: "ant-popover-inner", w: 260, h: 220 }, [
        el("div", { text: "使用此素材作为封面？", w: 200, h: 24 }),
        directEditBtn,
        useMaterialBtn,
      ])
    );

    const vSlot = el(
      "div",
      {
        class: "vertical-cover-wrap img-popover-wrap",
        w: 74,
        h: 98,
        onClick() {
          vDlg.rect.width = 640;
          vDlg.rect.height = 480;
        },
      },
      [vImg, el("div", { class: "cover-tips", text: "个人主页卡片3:4", w: 74, h: 24 })]
    );
    const hSlot = el(
      "div",
      {
        class: "horizon-cover-wrap img-popover-wrap",
        w: 128,
        h: 98,
        onClick() {
          // 复现 2026-12-11 真机行为：点击 4:3 槽位先弹出「使用此素材作为封面？」气泡，不直接开弹窗
          hSlot.attrs.class = "horizon-cover-wrap img-popover-wrap ant-popover-open";
          reusePopover.attrs.class = "ant-popover ant-popover-placement-right";
          reusePopover.rect.width = 280;
          reusePopover.rect.height = 240;
        },
      },
      [hImg, el("div", { class: "cover-tips", text: "分享卡片4:3", w: 128, h: 24 })]
    );

    const rootNode = el("root", {}, [
      el("div", { class: "cover-preview-wrap", w: 445, h: 120 }, [vSlot, hSlot, vDlg, hDlg]),
      reusePopover,
    ]);
    const page = makeShadowPage(rootNode);
    const res = await sph.applySphDualCovers(page, {
      coverPath: c34,
      coverPathH: c43,
      detectTimeoutMs: 0,
      waitAfterUploadMs: 0,
      pollTimeoutMs: 500,
      dialogTimeoutMs: 500,
      dialogIntervalMs: 0,
      coverCompatImpl: {
        resolveDualCoversForUpload: async ({ coverPath, coverPathH }) => ({
          verticalPath: coverPath,
          horizontalPath: coverPathH,
          horizontalAutoGenerated: false,
          horizontalGenWarning: "",
        }),
      },
    });
    assert.strictEqual(res.mode, "dual");
    assert.strictEqual(res.verticalApplied, true);
    assert.strictEqual(res.horizontalApplied, true);
    assert.strictEqual(directEditBtn.clicked, 1, "应自动点击气泡里的「直接编辑」");
    assert.strictEqual(useMaterialBtn.clicked || 0, 0, "不得点击「使用素材」");
    assert.strictEqual(hCropConfirm.clicked, 1, "两步弹窗应先点裁剪「确定」");
    assert.strictEqual(hFinalConfirm.clicked, 1, "两步弹窗应补点预览「确认」");
    assert.deepStrictEqual(
      uploads.map((u) => [u.dialog, path.basename(u.path)]),
      [
        ["v", "cover_3x4.png"],
        ["h", "cover_4x3.png"],
      ]
    );
    assert.strictEqual(vImg.src, "https://finder.video.qq.com/new-home-3x4-2.jpg");
    assert.strictEqual(hImg.src, "https://finder.video.qq.com/new-share-4x3-2.jpg");
  }

  // 4) 兜底场景：气泡无 popover 类名（纯自定义浮层）也能命中「直接编辑」
  {
    const hDlg = el("div", { class: "weui-desktop-dialog", w: 0, h: 0 }, [
      el("div", { text: "编辑分享卡片", w: 160, h: 24 }),
    ]);
    const editNode = el("div", {
      class: "custom-btn",
      text: "直接编辑",
      w: 80,
      h: 32,
      onClick() {
        tipCard.rect.width = 0;
        tipCard.rect.height = 0;
        hDlg.rect.width = 640;
        hDlg.rect.height = 480;
      },
    });
    const tipCard = el("div", { class: "reuse-tip-card", w: 260, h: 200 }, [
      el("div", { text: "使用此素材作为封面？", w: 200, h: 24 }),
      editNode,
      el("div", { class: "custom-btn", text: "使用素材", w: 80, h: 32 }),
    ]);
    const rootNode = el("root", {}, [hDlg, tipCard]);
    const page = makeShadowPage(rootNode);
    const waitRes = await sph.waitForSphCoverDialog(page, sph.SPH_HORIZONTAL_COVER_SELECTORS, {
      timeoutMs: 500,
      intervalMs: 0,
      logPrefix: "[sph][cover-h]",
    });
    assert.strictEqual(waitRes.ok, true);
    assert.strictEqual(waitRes.clickedDirectEditCount, 1);
    assert.strictEqual(editNode.clicked, 1);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("✓ applySphDualCovers 竖屏跳过 4:3 / 横屏双槽位各自上传（含「使用此素材作为封面？」气泡点「直接编辑」与两步确认）");
}

function testPerPlatformCoverOverride() {
  const res = parseMultiPublishRequest({
    file: "/tmp/demo.mp4",
    title: "测试标题",
    cover: "/tmp/fallback_4x3.png",
    platforms: [
      {
        platform: "sph",
        phone: "赛博老司机",
        cover: "/tmp/cover_3x4.png",
        horizontalCover: "/tmp/cover_4x3.png",
      },
      {
        platform: "bjh",
        phone: "赛博老司机",
        coverPath: "/tmp/cover_3x4.png",
        horizontalCoverPath: "/tmp/cover_16x9.png",
      },
      {
        platform: "tt",
        phone: "赛博老司机",
      },
    ],
  });
  assert.strictEqual(res.ok, true, res.error || "parseMultiPublishRequest 应通过");
  assert.strictEqual(res.value.length, 3);
  const byPt = Object.fromEntries(res.value.map((x) => [x.platform, x]));
  assert.strictEqual(byPt["视频号"].cover, "/tmp/cover_3x4.png");
  assert.strictEqual(byPt["视频号"].horizontalCover, "/tmp/cover_4x3.png");
  assert.strictEqual(byPt["百家号"].cover, "/tmp/cover_3x4.png");
  assert.strictEqual(byPt["百家号"].horizontalCover, "/tmp/cover_16x9.png");
  assert.strictEqual(byPt["头条"].cover, "/tmp/fallback_4x3.png");
  assert.strictEqual(byPt["头条"].horizontalCover, null);

  // target 显式传空串可清除顶层继承的 horizontalCover
  const cleared = parseMultiPublishRequest({
    file: "/tmp/demo.mp4",
    title: "测试标题",
    cover: "/tmp/cover_3x4.png",
    horizontalCover: "/tmp/cover_4x3.png",
    platforms: [
      { platform: "sph", phone: "赛博老司机" },
      { platform: "bjh", phone: "赛博老司机", horizontalCover: "" },
    ],
  });
  assert.strictEqual(cleared.ok, true);
  const cByPt = Object.fromEntries(cleared.value.map((x) => [x.platform, x]));
  assert.strictEqual(cByPt["视频号"].horizontalCover, "/tmp/cover_4x3.png");
  assert.strictEqual(cByPt["百家号"].horizontalCover, null);
  console.log("✓ parseMultiPublishRequest 支持按平台覆写 cover / horizontalCover（别名不互相遮蔽）");
}

function testSphVerifyTitleScopeFix() {
  const src = fs.readFileSync(path.join(root, "src/main/services/upLoad/sph.js"), "utf8");
  assert.ok(
    !src.includes("verifySphPublishLanded(page, text.title"),
    "sph.js 不得在第二个 try 块里引用未定义的 text.title"
  );
  assert.ok(src.includes("sphVerifyShortTitle"), "应保存短标题供 post_list 核验");
  console.log("✓ sph.js 直接发布核验不再引用作用域外的 text.title");
}

(async () => {
  testInspectSphCoverSlots();
  await testApplySphDualCovers();
  testPerPlatformCoverOverride();
  testSphVerifyTitleScopeFix();
  console.log("test-sph-dual-cover: ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
