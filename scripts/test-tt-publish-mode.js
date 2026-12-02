"use strict";

/**
 * 头条上传完成判定。
 * 进度条到 100% 时状态区仍可能是「上传中…」，这时不能点发布。
 * 覆盖：上传中...100% 未完成、上传成功完成、仅 100% 无状态文本完成、处理中未完成。
 * 超时错误不带 noRetry（还没点发布，外层可以重试）。
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const mode = require(path.join(root, "src/main/services/upLoad/ttPublishMode.js"));

const STILL_PROCESSING = "头条视频仍在处理（上传中），未点击发布，可安全重发";

function ready(snapshot) {
  return mode.isToutiaoUploadReady(snapshot);
}

function testBusyAt100() {
  assert.strictEqual(
    ready({ width: "100%", style: "width: 100%;", statusText: "上传中...100%" }),
    false,
    "上传中...100% 不能当上传完成"
  );
  assert.strictEqual(
    ready({
      width: "100%",
      style: "width:100%",
      statusText: "上传中... 100%  已上传: 107.1MB/107.1MB 剩余时间: 0s",
    }),
    false,
    "真机文案「上传中... 100% 已上传」不能点发布"
  );
  assert.strictEqual(
    ready({ ariaValueNow: "100", statusText: "上传中…100%" }),
    false
  );
  assert.strictEqual(
    ready({ width: "100%", statusText: "处理中" }),
    false,
    "处理中不能当上传完成"
  );
  assert.strictEqual(ready({ width: "100%", statusText: "转码中" }), false);
  assert.strictEqual(ready({ statusText: "处理中" }), false);
  console.log("✓ 上传中 / 处理中 / 转码中，即使 100% 也未完成");
}

function testDoneCopy() {
  assert.strictEqual(ready({ statusText: "上传成功" }), true);
  assert.strictEqual(ready({ width: "40%", statusText: "上传成功" }), true);
  assert.strictEqual(ready({ width: "100%", statusText: "上传完成" }), true);
  assert.strictEqual(ready({ statusText: "上传 成功" }), true);
  assert.strictEqual(ready({ width: "100%", statusText: "转码完成" }), true);
  console.log("✓ 上传成功 / 上传完成等完成文案视为完成");
}

function testLegacyProgressOnly() {
  assert.strictEqual(ready({ width: "100%" }), true, "仅 100% 且无状态文本应完成");
  assert.strictEqual(ready({ style: "width: 100%;", statusText: "" }), true);
  assert.strictEqual(ready({ style: "width: 100%;", statusText: "   " }), true);
  assert.strictEqual(ready({ textContent: "100%" }), true);
  assert.strictEqual(ready({ ariaValueNow: "100", statusText: null }), true);
  assert.strictEqual(
    ready({ progress: { width: "100%" }, statusText: undefined }),
    true
  );
  assert.strictEqual(ready({ width: "80%", statusText: "" }), false);
  assert.strictEqual(ready({}), false);
  assert.strictEqual(mode.isToutiaoProgressComplete({ width: "100%" }), true);
  assert.strictEqual(
    mode.isToutiaoProgressComplete({ style: "width: 100.0%;" }),
    true
  );
  console.log("✓ 仅 100% 且无状态文本完成（兼容旧版）；未到 100% 未完成");
}

function testTimeoutAllowsRetry() {
  const err = mode.createToutiaoUploadStillProcessingError();
  assert.strictEqual(err.message, STILL_PROCESSING);
  assert.strictEqual(mode.TOUTIAO_UPLOAD_STILL_PROCESSING_MESSAGE, STILL_PROCESSING);
  assert.strictEqual(err.name, "TimeoutError");
  assert.notStrictEqual(err.noRetry, true);
  assert.strictEqual(err.noRetry, undefined);

  const html = "x".repeat(2000);
  assert.strictEqual(mode.truncateToutiaoUploadCardHtml(html).length, 1500);
  assert.strictEqual(mode.truncateToutiaoUploadCardHtml(html).startsWith("x"), true);
  assert.strictEqual(mode.truncateToutiaoUploadCardHtml(null), "");
  console.log("✓ 超时文案可安全重发，且不带 noRetry；卡片 HTML 截断 1500 字");
}

function testSourceContract() {
  const ttSrc = fs.readFileSync(
    path.join(root, "src/main/services/upLoad/tt.js"),
    "utf8"
  );
  assert.ok(ttSrc.includes("待真机校准"), "状态文本采集选择器须标注待真机校准");
  assert.ok(ttSrc.includes("WAIT_UPLOAD_PROCESSING_MS"));
  assert.ok(ttSrc.includes("isToutiaoUploadReady"));
  assert.ok(ttSrc.includes("createToutiaoUploadStillProcessingError"));
  assert.ok(ttSrc.includes("truncateToutiaoUploadCardHtml"));
  assert.ok(ttSrc.includes("cardOuterHTML"));
  const callWait = ttSrc.indexOf("await waitForToutiaoUploadProgressComplete");
  const callClick = ttSrc.indexOf("await clickToutiaoFooterAction");
  assert.ok(callWait > 0 && callClick > callWait, "上传等待必须在点击发布之前");
  assert.ok(ttSrc.includes("replyPublishOutcome"), "点击发布之后的回执路径保持不变");
  assert.ok(!ttSrc.includes("等待头条上传进度到 100% 超时"));
  const waitStart = ttSrc.indexOf("async function waitForToutiaoUploadProgressComplete");
  const waitEnd = ttSrc.indexOf("async function openToutiaoCoverDialog");
  const waitSrc = ttSrc.slice(waitStart, waitEnd);
  assert.ok(waitSrc.includes("Date.now() + WAIT_UPLOAD_PROCESSING_MS"));
  assert.ok(!waitSrc.includes("noRetry"), "上传等待超时不得标记 noRetry");
  console.log("✓ tt.js 在点击发布前等待，超时打印卡片 HTML，不改点击后的重试规则");
}

function testSubmitAction() {
  const decide = mode.resolveToutiaoSubmitAction;
  assert.strictEqual(decide({ requestedDraft: true, hasDraftButton: true }), "draft");
  assert.strictEqual(decide({ requestedDraft: true, hasDraftButton: false }), "abort");
  assert.strictEqual(decide({ requestedDraft: false, hasDraftButton: true }), "publish");
  assert.strictEqual(decide({ requestedDraft: false, hasDraftButton: false }), "publish");
  assert.strictEqual(decide({ requestedDraft: 1, hasDraftButton: 0 }), "abort");
  assert.strictEqual(decide({}), "publish");

  assert.strictEqual(
    mode.shouldSaveToutiaoDraft({ requestedDraft: true, hasTagSelector: true }),
    true
  );
  assert.strictEqual(
    mode.shouldSaveToutiaoDraft({ requestedDraft: true, hasTagSelector: false }),
    false
  );
  assert.strictEqual(
    mode.shouldSaveToutiaoDraft({ requestedDraft: false, hasTagSelector: true }),
    false
  );
  assert.strictEqual(
    mode.shouldSaveToutiaoDraft({ requestedDraft: false, hasTagSelector: false }),
    false
  );
  assert.strictEqual(
    mode.shouldSaveToutiaoDraft({
      requestedDraft: true,
      hasDraftButton: true,
      hasTagSelector: false,
    }),
    true
  );

  const err = mode.createToutiaoDraftAbortError();
  assert.strictEqual(
    err.message,
    "头条竖屏视频页面无「存草稿」按钮，已按草稿模式停止，未发布"
  );
  assert.strictEqual(err.message, mode.TOUTIAO_DRAFT_ABORT_MESSAGE);
  assert.strictEqual(err.noRetry, true);
  assert.strictEqual(err.toutiaoDraftAbort, true);

  const ttSrc = fs.readFileSync(
    path.join(root, "src/main/services/upLoad/tt.js"),
    "utf8"
  );
  assert.ok(ttSrc.includes("resolveToutiaoSubmitAction"));
  assert.ok(ttSrc.includes("createToutiaoDraftAbortError"));
  assert.ok(ttSrc.includes("toutiaoDraftAbort"));
  assert.ok(ttSrc.includes("noRetry: true"));
  assert.ok(!ttSrc.includes("直接走发布"));
  const abortAt = ttSrc.indexOf('submitAction === "abort"');
  const clickAt = ttSrc.indexOf("await clickToutiaoFooterAction");
  assert.ok(abortAt > 0 && clickAt > abortAt, "中止必须发生在任何提交点击之前");
  const abortSlice = ttSrc.slice(abortAt, clickAt);
  assert.ok(abortSlice.includes("throw createToutiaoDraftAbortError"));
  assert.ok(!abortSlice.includes("clickToutiaoFooterAction"));
  assert.ok(ttSrc.includes("replyPublishFailure"), "失败回执负责截图留证");
  console.log("✓ 要草稿但没有存草稿按钮时中止；四种提交动作都覆盖");
}

function testUploadFailed() {
  const redFull = {
    width: "100%",
    style: "background-color: rgb(248, 89, 89); width: 100%;",
    statusText: "上传失败 济公J08.mp4 继续上传 重新上传 删除",
  };
  const redZero = {
    width: "0%",
    style: "background-color: rgb(248, 89, 89); width: 0%;",
    statusText: "上传失败 buffett-ai_1080p_v2.mp4 继续上传 修改视频 删除",
  };
  assert.strictEqual(ready(redFull), false, "满宽红条+上传失败不能当完成");
  assert.strictEqual(mode.isToutiaoUploadFailed(redFull), true);
  assert.strictEqual(ready(redZero), false);
  assert.strictEqual(mode.isToutiaoUploadFailed(redZero), true);
  assert.strictEqual(
    ready({ width: "100%", statusText: "上传失败 上传成功" }),
    false,
    "失败标记优先于完成标记"
  );
  assert.strictEqual(mode.isToutiaoUploadFailed({ statusText: "上传成功" }), false);
  assert.strictEqual(ready({ width: "100%", statusText: "上传成功" }), true);
  assert.strictEqual(mode.isToutiaoUploadFailed({}), false);
  const err = mode.createToutiaoUploadFailedError("已页内重传 2 次");
  assert.strictEqual(err.name, "ToutiaoUploadFailedError");
  assert.ok(err.message.includes("头条上传失败"));
  assert.ok(!err.noRetry, "还没点发布，失败错误不打 noRetry");

  const ttSrc = fs.readFileSync(
    path.join(root, "src/main/services/upLoad/tt.js"),
    "utf8"
  );
  assert.ok(ttSrc.includes("waitForToutiaoUploadProgressComplete(page, { filePath: data.filePath })"));
  const guardAt = ttSrc.indexOf("await assertToutiaoUploadStillReady(page)");
  const clickAt = ttSrc.indexOf("await clickToutiaoFooterAction");
  assert.ok(guardAt > 0 && clickAt > guardAt, "点击发布/存草稿前必须复核上传状态");
  console.log("✓ 上传失败（满宽或 0%）不当完成；失败优先；点击前复核");
}

testBusyAt100();
testUploadFailed();
testDoneCopy();
testLegacyProgressOnly();
testTimeoutAllowsRetry();
testSourceContract();
testSubmitAction();
console.log("test-tt-publish-mode: ok");
