"use strict";

/**
 * 验证「点击发布后 5 秒页面地址未变化 → 发布异常」的判定与结果映射：
 * 1. replyPublishOutcome：地址未变化时上报 publishAbnormal，变化时上报成功
 * 2. 存草稿模式不做地址校验
 * 3. resolvePublishCompletion：publishAbnormal 降级为 abnormal，不计成功
 */

const path = require("path");
const fs = require("fs");
const assert = require("assert");
const { buildSync } = require("esbuild");

const root = path.join(__dirname, "..");
const outDir = path.join(root, "test/.cache");
fs.mkdirSync(outDir, { recursive: true });

const outcomeBundle = path.join(outDir, "publishOutcome.cjs");
const resultBundle = path.join(outDir, "publishResult.cjs");

buildSync({
  entryPoints: [path.join(root, "src/main/services/upLoad/publishOutcome.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: outcomeBundle,
  external: ["electron"],
});
buildSync({
  entryPoints: [path.join(root, "src/shared/publishResult.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: resultBundle,
});

const {
  replyPublishOutcome,
  waitForPublishSignal,
  PUBLISH_UNCONFIRMED_MESSAGE,
} = require(outcomeBundle);
const { resolvePublishCompletion } = require(resultBundle);

function createPage(urls) {
  let i = 0;
  return {
    url: () => urls[Math.min(i, urls.length - 1)],
    waitForTimeout: async () => {
      i += 1;
    },
  };
}

function createEvent() {
  const calls = [];
  return {
    calls,
    reply: (channel, payload) => calls.push({ channel, payload }),
  };
}

/** 带正文文本的页面 mock：waitForTimeout 推进 url 序列，evaluate 返回固定文本 */
function createTextPage(urls, text) {
  let i = 0;
  return {
    url: () => urls[Math.min(i, urls.length - 1)],
    waitForTimeout: async () => {
      i += 1;
    },
    evaluate: async () => text || "",
  };
}

/**
 * 弹层与整页正文分离的页面 mock：evaluate 返回 { full, overlay }，
 * 与 readPageTextSignals 的真实返回结构一致。
 * - full：整页正文（可能含常驻静态 UI 文案，阻断提示不应从这里命中）
 * - overlay：弹层节点文本（toast / 弹窗）
 */
function createSignalPage(urls, full, overlay) {
  const page = createTextPage(urls, full);
  page.evaluate = async () => ({
    full: full || "",
    overlay: overlay || "",
  });
  return page;
}

(async () => {
  // 1. 地址未变化 → 发布异常
  {
    const page = createPage(["https://x.com/publish", "https://x.com/publish"]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.publishAbnormal, true);
    assert.strictEqual(payload.outcome, "publish_abnormal");
    assert.ok(payload.message.includes("发布异常"));
  }

  // 2. 地址已跳到成功页 → 正常成功
  {
    // S12：抖音成功落地页白名单为作品管理页
    const page = createPage([
      "https://creator.douyin.com/creator-micro/content/post/video",
      "https://creator.douyin.com/creator-micro/content/manage",
    ]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://creator.douyin.com/creator-micro/content/post/video",
      waitMs: 0,
      successMessage: "上传成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.publishAbnormal, undefined);
    assert.strictEqual(payload.message, "上传成功");
  }

  // 2a. 成功信号 + 平台侧核验通过 → publishVerified，不报异常
  {
    // S12：抖音成功落地页白名单为作品管理页
    const page = createPage([
      "https://creator.douyin.com/creator-micro/content/post/video",
      "https://creator.douyin.com/creator-micro/content/manage",
    ]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://creator.douyin.com/creator-micro/content/post/video",
      waitMs: 0,
      successMessage: "上传成功",
      verifyPublishOutcome: async () => ({
        verified: true,
        evidence: "作品列表已出现新作品「测试」（id 1）",
        workUrl: "https://www.douyin.com/video/1",
      }),
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.publishAbnormal, undefined);
    assert.strictEqual(payload.publishVerified, true);
    assert.strictEqual(payload.publishWorkUrl, "https://www.douyin.com/video/1");
    assert.strictEqual(payload.message, "上传成功");
  }

  // 2b. 成功信号 + 平台侧核验未过 → 疑似假成功：发布异常语义（needs_attention，不重试）
  {
    const page = createPage([
      "https://creator.douyin.com/creator-micro/content/post/video",
      "https://creator.douyin.com/creator-micro/content/manage",
    ]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://creator.douyin.com/creator-micro/content/post/video",
      waitMs: 0,
      successMessage: "上传成功",
      verifyPublishOutcome: async () => ({
        verified: false,
        evidence: "列表最新作品为「旧作」，非本次发布",
      }),
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.publishAbnormal, true);
    assert.strictEqual(payload.outcome, "publish_abnormal");
    assert.strictEqual(payload.needsAttention, true);
    assert.ok(payload.message.includes("未核验到新作品"), payload.message);
    assert.strictEqual(
      payload.publishVerifyEvidence,
      "列表最新作品为「旧作」，非本次发布"
    );
  }

  // 2c. 成功信号未命中（地址未变化）→ 核验钩子不得被调用
  {
    const page = createPage(["https://x.com/publish", "https://x.com/publish"]);
    const event = createEvent();
    let hookCalls = 0;
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
      verifyPublishOutcome: async () => {
        hookCalls += 1;
        return { verified: true };
      },
    });
    assert.strictEqual(hookCalls, 0, "成功信号未命中时不应跑平台核验");
    assert.strictEqual(event.calls[0].payload.publishAbnormal, true);
  }

  // 2d. 平台侧核验过程抛异常 → 仍走 needs_attention/publish_abnormal，绝不报成功也不触发重试
  {
    const page = createPage([
      "https://cp.kuaishou.com/article/publish/video",
      "https://cp.kuaishou.com/article/manage/video",
    ]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "快手", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://cp.kuaishou.com/article/publish/video",
      waitMs: 0,
      verifyPublishOutcome: async () => {
        throw new Error("network timeout");
      },
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.publishAbnormal, true);
    assert.strictEqual(payload.outcome, "publish_abnormal");
    assert.strictEqual(payload.needsAttention, true);
    assert.ok(String(payload.publishVerifyEvidence || "").includes("network timeout"));
  }

  // 2e. 平台侧核验明确返回 failed → 抛错交由上层失败回执（仅明确失败文案才允许重试）
  {
    const page = createPage([
      "https://creator.douyin.com/creator-micro/content/post/video",
      "https://creator.douyin.com/creator-micro/content/manage",
    ]);
    const event = createEvent();
    await assert.rejects(
      () =>
        replyPublishOutcome({
          page,
          data: { pt: "抖音", closeWindowAfterPublish: false },
          window: null,
          event,
          urlBefore: "https://creator.douyin.com/creator-micro/content/post/video",
          waitMs: 0,
          verifyPublishOutcome: async () => ({
            verified: false,
            outcome: "failed",
            evidence: "平台返回发布失败：内容违规",
          }),
        }),
      /发布失败：平台返回发布失败：内容违规/
    );
    assert.strictEqual(event.calls.length, 0);
  }

  // 2f. 抖音严格白名单：跳到非作品管理页地址不算成功信号，不跑核验直接 abnormal/needs_attention
  {
    const page = createPage(["https://x.com/publish", "https://x.com/success"]);
    const event = createEvent();
    let hookCalls = 0;
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
      verifyPublishOutcome: async () => {
        hookCalls += 1;
        return { verified: true };
      },
    });
    assert.strictEqual(hookCalls, 0);
    assert.strictEqual(event.calls[0].payload.publishAbnormal, true);
    assert.strictEqual(event.calls[0].payload.needsAttention, true);
  }

  // 3. 存草稿无任何信号：不再无条件报成功，标记待人工核对（#42）
  {
    const page = createPage(["https://x.com/publish", "https://x.com/publish"]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      isDraftMode: true,
      waitMs: 0,
      successMessage: "保存草稿成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, undefined);
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.draftVerified, false);
    assert.strictEqual(payload.needsAttention, true);
    assert.strictEqual(payload.outcome, "draft_unverified");
    assert.ok(payload.message.includes("未能确认草稿是否保存成功"));
    // 草稿模式记录「点击后地址是否变化」用于排查，但不判定异常（#42）
    assert.strictEqual(payload.draftUrlUnchanged, true);
  }

  // 3b. 草稿模式点击后地址变了：视为确认成功
  {
    const page = createPage(["https://x.com/publish", "https://x.com/drafts"]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      isDraftMode: true,
      waitMs: 50,
      successMessage: "保存草稿成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, undefined);
    assert.strictEqual(payload.draftVerified, true);
    assert.strictEqual(payload.needsAttention, undefined);
    assert.strictEqual(payload.message, "保存草稿成功");
    assert.strictEqual(payload.draftUrlUnchanged, false);
  }

  // 3c. 草稿模式页面出现「保存成功」提示：确认成功
  {
    const page = createTextPage(
      ["https://x.com/publish", "https://x.com/publish"],
      "视频已上传 保存成功 可在草稿箱查看"
    );
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      isDraftMode: true,
      waitMs: 0,
      successMessage: "保存草稿成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.draftVerified, true);
    assert.strictEqual(payload.message, "保存草稿成功");
  }

  // 3d. 草稿模式页面出现「保存失败」提示：抛错走失败上报，不回执成功
  {
    const page = createTextPage(
      ["https://x.com/publish", "https://x.com/publish"],
      "保存失败，请稍后重试"
    );
    const event = createEvent();
    let thrown = null;
    try {
      await replyPublishOutcome({
        page,
        data: { pt: "抖音", closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: "https://x.com/publish",
        isDraftMode: true,
        waitMs: 0,
        successMessage: "保存草稿成功",
      });
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, "应当抛错走各平台 catch 的失败上报");
    assert.ok(thrown.message.includes("保存草稿失败"));
    assert.ok(thrown.message.includes("保存失败"));
    assert.strictEqual(event.calls.length, 0);
  }

  // 3e. 草稿模式点击后跳到登录页：判失败
  {
    const page = createPage([
      "https://x.com/publish",
      "https://passport.x.com/login",
    ]);
    const event = createEvent();
    let thrown = null;
    try {
      await replyPublishOutcome({
        page,
        data: { pt: "抖音", closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: "https://x.com/publish",
        isDraftMode: true,
        waitMs: 50,
        successMessage: "保存草稿成功",
      });
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, "跳登录页应当判失败");
    assert.ok(thrown.message.includes("登录"));
    assert.strictEqual(event.calls.length, 0);
  }

  // 3f. 草稿模式只有校验提示：不判失败（避免常驻提示误判重复上传），标记待核对
  {
    const page = createTextPage(
      ["https://x.com/publish", "https://x.com/publish"],
      "请选择封面"
    );
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "抖音", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      isDraftMode: true,
      waitMs: 0,
      successMessage: "保存草稿成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.status, true);
    assert.strictEqual(payload.draftVerified, false);
    assert.strictEqual(payload.needsAttention, true);
    assert.ok(payload.message.includes("校验提示"));
  }

  // 4. 末尾斜杠差异不算跳转
  {
    const page = createPage([
      "https://x.com/publish",
      "https://x.com/publish/",
    ]);
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "视频号", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
    });
    assert.strictEqual(event.calls[0].payload.publishAbnormal, true);
  }

  // 5. 非 dy/ks 平台读不到地址时不误报异常（dy/ks 收紧判据见 9i）
  {
    const page = { url: () => "", waitForTimeout: async () => {} };
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "视频号", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
      successMessage: "上传成功",
    });
    assert.strictEqual(event.calls[0].payload.publishAbnormal, undefined);
  }

  // 5b. 地址未变但页面出现成功提示 → 判成功
  // （2026-10 新增：视频号等平台点完不跳转、只弹提示，旧判据会误报异常）
  {
    const page = {
      url: () => "https://x.com/publish",
      waitForTimeout: async () => {},
      evaluate: async () => "发布成功",
    };
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "视频号", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
      successMessage: "上传成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, undefined);
    assert.strictEqual(payload.publishSignal, "toast:发布成功");
    assert.strictEqual(payload.message, "上传成功");
  }

  // 5c. 页面静态文案里出现「已发布/保存成功/已保存」时不能误判成功
  // （这些词在创作后台左栏/标签页里常驻；全页 includes 会假阳性）
  {
    const page = {
      url: () => "https://x.com/publish",
      waitForTimeout: async () => {},
      evaluate: async () => "首页 内容管理 已发布 保存成功 已保存 数据看板",
    };
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "视频号", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
      successMessage: "上传成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, true, "静态泛化文案不得判成功");
    assert.strictEqual(payload.publishSignal, "none");
    assert.ok(payload.message.includes("发布异常"));
  }

  // 5b. 地址未变化 + 弹层出现平台校验提示：异常文案必须带上平台原文
  //     （快手话题超 4 个时弹「最多只能添加4个话题」，点击被吞，此前只报「地址未变化」）
  {
    const page = createSignalPage(
      ["https://x.com/publish", "https://x.com/publish"],
      "编辑作品 最多只能添加4个话题 发布 取消",
      "最多只能添加4个话题"
    );
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "快手", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, true);
    assert.strictEqual(payload.publishSignal, "none");
    assert.ok(
      payload.publishBlockHint.includes("最多只能添加4个话题"),
      "publishBlockHint 应带出平台校验原文"
    );
    assert.ok(
      payload.message.includes("最多只能添加4个话题"),
      "异常文案必须带出平台校验提示"
    );
    assert.ok(payload.message.includes("发布异常"));
  }

  // 5b-2. 整页正文里的常驻静态文案（字数上限等）不算校验提示：
  //        阻断提示只认弹层节点，正文命中不产生 publishBlockHint
  {
    const page = createSignalPage(
      ["https://x.com/publish", "https://x.com/publish"],
      "编辑作品 最多输入30个字 最多上传1个视频 发布 取消",
      ""
    );
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "快手", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, true);
    assert.strictEqual(
      payload.publishBlockHint,
      undefined,
      "正文静态文案不应产生阻断提示"
    );
    assert.ok(
      !payload.message.includes("最多输入30个字"),
      "异常文案不应带出正文里的静态 UI 文案"
    );
  }

  // 5b-3. 弹层命中优先于正文：正文有静态字数上限、弹层有话题提示，
  //        只带出弹层里的那条，不被静态文案污染
  {
    const page = createSignalPage(
      ["https://x.com/publish", "https://x.com/publish"],
      "编辑作品 最多输入30个字 发布 取消",
      "最多只能添加4个话题"
    );
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "快手", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://x.com/publish",
      waitMs: 0,
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, true);
    assert.ok(
      payload.publishBlockHint.includes("最多只能添加4个话题"),
      "提示应来自弹层文本"
    );
    assert.ok(
      !payload.message.includes("最多输入30个字"),
      "提示不应混入正文静态文案"
    );
  }

  // 5c. 有校验提示但地址已跳成功页：仍判成功，不携带 blockHint（提示不参与成功判定）
  {
    const page = createSignalPage(
      ["https://cp.kuaishou.com/article/publish/video", "https://cp.kuaishou.com/article/manage/video"],
      "最多只能添加4个话题 发布成功",
      "最多只能添加4个话题"
    );
    const event = createEvent();
    await replyPublishOutcome({
      page,
      data: { pt: "快手", closeWindowAfterPublish: false },
      window: null,
      event,
      urlBefore: "https://cp.kuaishou.com/article/publish/video",
      waitMs: 0,
      successMessage: "上传成功",
    });
    const payload = event.calls[0].payload;
    assert.strictEqual(payload.publishAbnormal, undefined);
    assert.strictEqual(payload.publishBlockHint, undefined);
    assert.strictEqual(payload.message, "上传成功");
  }

  // 6. 结果映射：异常不计成功
  {
    const abnormal = resolvePublishCompletion({
      status: true,
      publishAbnormal: true,
      needsAttention: true,
      message: "发布异常",
    });
    assert.strictEqual(abnormal.recordStatus, "abnormal");
    assert.strictEqual(abnormal.status, "publish_abnormal");
    assert.strictEqual(abnormal.savedAsDraft, false);
    assert.notStrictEqual(abnormal.exitCode, 0);

    const ok = resolvePublishCompletion({ status: true, message: "上传成功" });
    assert.strictEqual(ok.recordStatus, "success");
    assert.strictEqual(ok.exitCode, 0);

    // 7. 结果映射：草稿未确认 → needs_attention（退出码 4），记录仍为 draft，不触发重试
    {
      const unverified = resolvePublishCompletion({
        status: true,
        needsAttention: true,
        outcome: "draft_unverified",
        publishMode: "draft",
        message: "未能确认草稿是否保存成功，请到平台草稿箱核对",
      });
      assert.strictEqual(unverified.recordStatus, "draft");
      assert.strictEqual(unverified.status, "needs_attention");
      assert.strictEqual(unverified.exitCode, 4);
      assert.strictEqual(unverified.savedAsDraft, true);
      assert.strictEqual(unverified.publishAbnormal, false);
      assert.strictEqual(unverified.fallbackDraft, true);
    }

    // 8. 结果映射：已确认草稿 → 正常 draft，退出码 0
    {
      const verified = resolvePublishCompletion({
        status: true,
        publishMode: "draft",
        draftVerified: true,
        message: "保存草稿成功",
      });
      assert.strictEqual(verified.recordStatus, "draft");
      assert.strictEqual(verified.status, "draft");
      assert.strictEqual(verified.exitCode, 0);
      assert.strictEqual(verified.fallbackDraft, false);
    }

    assert.strictEqual(ok.draftUnverified, false);

    // 存草稿但平台无草稿箱（抖音/快手）：状态机仍是 draft、退出码 0，
    // 但必须带 draftUnverified 标记，不能对外宣称"已保存草稿"（PR #52）
    const unverifiedDraft = resolvePublishCompletion({
      status: true,
      publishMode: "draft",
      draftUnverified: true,
      message: "已点击存草稿（抖音网页端无草稿箱，无法核验）",
    });
    assert.strictEqual(unverifiedDraft.savedAsDraft, true);
    // 记录状态与已核验草稿区分开：既不计成功（用户不会误以为已存上），
    // 也不算失败（不触发自动重试，避免重复发布）
    assert.strictEqual(unverifiedDraft.recordStatus, "draft_unverified");
    assert.strictEqual(unverifiedDraft.exitCode, 0);
    assert.strictEqual(unverifiedDraft.draftUnverified, true);

    // 视频号有真草稿箱，未带标记
    const sphDraft = resolvePublishCompletion({
      status: true,
      publishMode: "draft",
      message: "保存草稿成功",
    });
    assert.strictEqual(sphDraft.draftUnverified, false);

    // 登录态失效：单独状态 + 退出码 5，不能混进普通失败（PR #52 P2-8）
    const needLogin = resolvePublishCompletion({
      status: false,
      loginRequired: true,
      message: "视频号登录状态已失效，请重新登录后再试",
    });
    assert.strictEqual(needLogin.status, "login_required");
    assert.strictEqual(needLogin.recordStatus, "login_required");
    assert.strictEqual(needLogin.exitCode, 5);
    assert.strictEqual(needLogin.loginRequired, true);

    // 普通失败仍是 3，不被登录态吞掉
    const plainFail = resolvePublishCompletion({ status: false, message: "上传失败" });
    assert.strictEqual(plainFail.status, "failed");
    assert.strictEqual(plainFail.exitCode, 3);
    assert.strictEqual(plainFail.loginRequired, false);
  }

  // 9. 任务 A（S12）：抖音 / 快手发布模式排除常驻「上传成功」信号，防止停草稿箱假成功
  {
    const PNG_1PX = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );

    // 9a. 抖音 / 快手页面只含「上传成功」（以及「草稿已保存」）且地址不变 → 非成功（publish_abnormal + needsAttention + 截图 + 不重试）
    for (const pt of ["抖音", "快手"]) {
      let screenshotCalled = 0;
      const page = createTextPage(
        ["https://creator.example.com/publish", "https://creator.example.com/publish"],
        "视频已处理 上传成功 100% 草稿已保存 发布"
      );
      page.isClosed = () => false;
      page.screenshot = async () => {
        screenshotCalled += 1;
        return PNG_1PX;
      };
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: "https://creator.example.com/publish",
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(payload.status, true, `${pt} 异常仍以 status:true 回执（不触发重试重传）`);
      assert.strictEqual(payload.publishAbnormal, true, `${pt} 仅含「上传成功」且地址不变不得判成功`);
      assert.strictEqual(payload.needsAttention, true, `${pt} 应标 needsAttention`);
      assert.strictEqual(payload.outcome, "publish_abnormal");
      assert.strictEqual(payload.publishSignal, "none");
      assert.ok(
        payload.message.includes("点击发布后未确认发出，请到平台草稿箱核对"),
        `${pt} 异常消息应提示到草稿箱核对，实际: ${payload.message}`
      );
      assert.strictEqual(payload.message, PUBLISH_UNCONFIRMED_MESSAGE);
      assert.strictEqual(screenshotCalled, 1, `${pt} 未确认发出时应截图留证`);
      assert.ok(payload.failScreenshot, `${pt} 回执应携带截图路径`);
      const completion = resolvePublishCompletion(payload);
      assert.strictEqual(completion.recordStatus, "abnormal");
      assert.strictEqual(completion.status, "publish_abnormal");
      assert.strictEqual(completion.exitCode, 4);
    }

    // 9b. 抖音 / 快手弹层（overlay）含「发布成功」（即使正文同时含「上传成功」且地址未变）→ 成功
    for (const pt of ["抖音", "快手"]) {
      const page = createSignalPage(
        ["https://creator.example.com/publish", "https://creator.example.com/publish"],
        "视频上传成功 发布成功",
        "发布成功"
      );
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: "https://creator.example.com/publish",
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(payload.status, true);
      assert.strictEqual(payload.publishAbnormal, undefined, `${pt} 弹层出现「发布成功」应判成功`);
      assert.strictEqual(payload.publishSignal, "toast:发布成功");
      assert.strictEqual(payload.message, "上传成功");
    }

    // 9c. 抖音 / 快手点击发布后 URL 跳离发布编辑页 → 成功
    const S12_REAL_URLS = {
      抖音: ["https://creator.douyin.com/creator-micro/content/post/video", "https://creator.douyin.com/creator-micro/content/manage"],
      快手: ["https://cp.kuaishou.com/article/publish/video", "https://cp.kuaishou.com/article/manage/video"],
    };
    for (const pt of ["抖音", "快手"]) {
      const page = createTextPage(S12_REAL_URLS[pt], "上传成功");
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: S12_REAL_URLS[pt][0],
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(payload.status, true);
      assert.strictEqual(payload.publishAbnormal, undefined, `${pt} URL 跳转应判成功`);
      assert.strictEqual(payload.publishSignal, "url_changed");
      assert.strictEqual(payload.message, "上传成功");
    }

    // 9d. 视频号 / B 站 / 百家号页面含「上传成功」→ 仍成功（不回归）
    for (const pt of ["视频号", "哔哩哔哩", "百家号"]) {
      const page = createTextPage(
        ["https://creator.example.com/publish", "https://creator.example.com/publish"],
        "上传成功"
      );
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: "https://creator.example.com/publish",
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(payload.status, true);
      assert.strictEqual(payload.publishAbnormal, undefined, `${pt} 含「上传成功」应保持成功不回归`);
      assert.strictEqual(payload.publishSignal, "toast:上传成功");
      assert.strictEqual(payload.message, "上传成功");
    }

    // 9e. waitForPublishSignal 支持显式传 excludeSuccessToasts 参数
    {
      const page = createTextPage(
        ["https://x.com/publish", "https://x.com/publish"],
        "上传成功"
      );
      const excluded = await waitForPublishSignal(page, "https://x.com/publish", 2000, {
        platform: "视频号",
        excludeSuccessToasts: ["上传成功"],
      });
      assert.strictEqual(excluded.ok, false, "显式排除「上传成功」时不应判成功");
      assert.strictEqual(excluded.signal, "none");
    }

    // 9f. S12-fix1(4a)：dy/ks 发布模式仅 query 或 hash 变化不得算跳转成功
    for (const [pt, before, after] of [
      [
        "抖音",
        "https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page",
        "https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page&draft=1#top",
      ],
      [
        "快手",
        "https://cp.kuaishou.com/article/publish/video?tabType=1",
        "https://cp.kuaishou.com/article/publish/video?tabType=2#editor",
      ],
    ]) {
      const page = createSignalPage([before, after], "上传成功", "");
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: before,
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(
        payload.publishAbnormal,
        true,
        `${pt} 仅 query/hash 变化不得判成功`
      );
      assert.strictEqual(payload.needsAttention, true);
      assert.strictEqual(payload.publishSignal, "none");
    }

    // 9g. S12-fix1(4a)：dy/ks 新 pathname 仍为发布编辑页本身不得判成功；跳到作品列表才判成功
    for (const [pt, before, stillEdit, worksList] of [
      [
        "抖音",
        "https://creator.douyin.com/creator-micro/content/upload",
        "https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page",
        "https://creator.douyin.com/creator-micro/content/manage",
      ],
      [
        "快手",
        "https://cp.kuaishou.com/article/publish/video",
        "https://cp.kuaishou.com/article/publish/video/edit",
        "https://cp.kuaishou.com/article/manage/video",
      ],
    ]) {
      const editPage = createSignalPage([before, stillEdit], "", "");
      const evEdit = createEvent();
      await replyPublishOutcome({
        page: editPage,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event: evEdit,
        urlBefore: before,
        waitMs: 0,
      });
      assert.strictEqual(
        evEdit.calls[0].payload.publishAbnormal,
        true,
        `${pt} 仍停留在发布编辑页(${stillEdit})不得判成功`
      );
      assert.strictEqual(evEdit.calls[0].payload.needsAttention, true);

      const listPage = createSignalPage([before, worksList], "", "");
      const evList = createEvent();
      await replyPublishOutcome({
        page: listPage,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event: evList,
        urlBefore: before,
        waitMs: 0,
      });
      assert.strictEqual(
        evList.calls[0].payload.publishAbnormal,
        undefined,
        `${pt} 跳到作品列表(${worksList})应判成功`
      );
      assert.strictEqual(evList.calls[0].payload.publishSignal, "url_changed");
    }

    // 9h. S12-fix1(4b)：dy/ks「发布成功」仅出现在整页正文（overlay 为空）不得判成功
    for (const pt of ["抖音", "快手"]) {
      const bodyOnlyPage = createSignalPage(
        ["https://creator.example.com/publish", "https://creator.example.com/publish"],
        "提示：点击按钮后显示发布成功即表示发布完成",
        ""
      );
      const event = createEvent();
      await replyPublishOutcome({
        page: bodyOnlyPage,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: "https://creator.example.com/publish",
        waitMs: 0,
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(
        payload.publishAbnormal,
        true,
        `${pt} 整页正文含「发布成功」而弹层为空不得判成功`
      );
      assert.strictEqual(payload.needsAttention, true);
      assert.strictEqual(payload.publishSignal, "none");
    }

    // 9i. S12-fix1(4c)：dy/ks 读不到 URL 且无信号 → 不判成功，走 needs_attention（退出码 4）
    for (const pt of ["抖音", "快手"]) {
      const emptyUrlPage = {
        url: () => "",
        waitForTimeout: async () => {},
        evaluate: async () => ({ full: "", overlay: "" }),
      };
      const event = createEvent();
      await replyPublishOutcome({
        page: emptyUrlPage,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: "https://creator.example.com/publish",
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(
        payload.publishAbnormal,
        true,
        `${pt} 读不到 URL 且无信号不得判成功`
      );
      assert.strictEqual(payload.needsAttention, true);
      assert.strictEqual(payload.outcome, "publish_abnormal");
      assert.strictEqual(payload.message, PUBLISH_UNCONFIRMED_MESSAGE);
      const completion = resolvePublishCompletion(payload);
      assert.strictEqual(completion.exitCode, 4);
      assert.strictEqual(completion.recordStatus, "abnormal");
    }

    // 9j. S12-fix1(4d)：轮询最后一轮等待结束后页面才跳到作品列表 → 末尾补读 URL 判成功
    for (const [pt, before, worksList] of [
      [
        "抖音",
        "https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page",
        "https://creator.douyin.com/creator-micro/content/manage",
      ],
      [
        "快手",
        "https://cp.kuaishou.com/article/publish/video?tabType=1",
        "https://cp.kuaishou.com/article/manage/video",
      ],
    ]) {
      // PUBLISH_VERDICT_TIMEOUT_MS=20000 → maxRounds=20，前 20 轮均在编辑页，
      // 第 20 轮 await delay(1000) 结束后第 21 次 readPageUrl 才跳到作品列表
      const urls = Array(20).fill(before).concat([worksList]);
      const lateRedirectPage = createSignalPage(urls, "上传成功", "");
      const event = createEvent();
      await replyPublishOutcome({
        page: lateRedirectPage,
        data: { pt, closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: before,
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(
        payload.publishAbnormal,
        undefined,
        `${pt} 最后一轮等待结束后跳到作品列表应判成功`
      );
      assert.strictEqual(payload.publishSignal, "url_changed");
      assert.strictEqual(payload.publishPageUrl, worksList);
      assert.strictEqual(payload.message, "上传成功");
    }

    // 9k. S12-fix2(B5)：「末轮再读一次 URL」只对 dy/ks 发布模式生效；视频号末轮跳登录页仍判异常（恢复 54ef50e 行为）
    {
      const sphBefore = "https://channels.weixin.qq.com/platform/post/create";
      const sphLogin = "https://channels.weixin.qq.com/login.html";
      // 前 20 轮均停在发表页，第 20 轮 waitForTimeout 后第 21 次 readPageUrl 才跳到登录页
      const sphUrls = Array(20).fill(sphBefore).concat([sphLogin]);
      const sphPage = createSignalPage(sphUrls, "", "");
      const event = createEvent();
      await replyPublishOutcome({
        page: sphPage,
        data: { pt: "视频号", closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: sphBefore,
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(
        payload.publishAbnormal,
        true,
        "视频号末轮跳登录页仍应判异常（不得误判成功）"
      );
      assert.strictEqual(payload.needsAttention, true);
      assert.strictEqual(payload.outcome, "publish_abnormal");
      assert.strictEqual(payload.publishSignal, "none");
      assert.strictEqual(payload.publishPageUrl, sphLogin);
    }

    // 9s. S12 Claude 收尾：抖音/快手只认作品管理页；扫码登录入口、首页等跳转 → 异常
    for (const [pt, before, after] of [
      ["抖音", "https://creator.douyin.com/creator-micro/content/post/video", "https://creator.douyin.com/"],
      ["抖音", "https://creator.douyin.com/creator-micro/content/post/video", "https://www.douyin.com/qrcode/login"],
      ["快手", "https://cp.kuaishou.com/article/publish/video", "https://cp.kuaishou.com/login#qrcode"],
      ["快手", "https://cp.kuaishou.com/article/publish/video", "https://passport.kuaishou.com/pc/account/login"],
    ]) {
      const page = createTextPage([before, after], "");
      const event = createEvent();
      await replyPublishOutcome({ page, data: { pt, closeWindowAfterPublish: false }, window: null, event, urlBefore: before, waitMs: 0, successMessage: "上传成功" });
      assert.strictEqual(event.calls[0].payload.publishAbnormal, true, `${pt} 跳到 ${after} 不得判成功`);
    }
    {
      const { containsAffirmativeToastForTest } = require(outcomeBundle);
      if (typeof containsAffirmativeToastForTest === "function") {
        assert.strictEqual(containsAffirmativeToastForTest("视频未发布成功", "发布成功"), false);
        assert.strictEqual(containsAffirmativeToastForTest("没有发布成功", "发布成功"), false);
        assert.strictEqual(containsAffirmativeToastForTest("发布成功", "发布成功"), true);
        assert.strictEqual(containsAffirmativeToastForTest("未发布成功；重试后发布成功", "发布成功"), true);
      }
    }

    // 9l. S12-fix2(B6)：dy/ks 的 URL 成功判定排除 about:blank、空、chrome-error、登录页、与发布编辑页同 pathname
    for (const [pt, before] of [
      ["抖音", "https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page"],
      ["快手", "https://cp.kuaishou.com/article/publish/video?tabType=1"],
    ]) {
      for (const badUrl of [
        "about:blank",
        "",
        "   ",
        "chrome-error://chromewebdata/",
        "https://creator.douyin.com/passport/login?next=/manage",
        "https://cp.kuaishou.com/login",
        before + "&draft=1#hash",
      ]) {
        const page = createSignalPage([before, badUrl], "", "");
        const verdict = await waitForPublishSignal(page, before, 2000, {
          platform: pt,
        });
        assert.strictEqual(
          verdict.ok,
          false,
          `${pt} 跳到 ${JSON.stringify(badUrl)} 不得判发布成功`
        );
        assert.strictEqual(verdict.signal, "none");
      }
    }

    // 9m. S12-fix2(B7)：真实执行 readPageTextSignals DOM 采集——
    //     可见 role="status" / role="alert" / aria-live / semi-toast / ant-message / ant-notification 的「发布成功」判成功；
    //     隐藏节点（hidden / display:none / aria-hidden="true" / visibility:hidden / opacity:0）不得判成功
    {
      function makeDomPage(nodesSpec, url) {
        const body = {
          nodeType: 1,
          tagName: "BODY",
          isConnected: true,
          hidden: false,
          parentElement: null,
          textContent: nodesSpec.map((n) => n.text).join("\n"),
          getAttribute: () => null,
          querySelectorAll(selector) {
            if (selector === "*") return nodes;
            const parts = selector.split(",").map((s) => s.trim());
            return nodes.filter((el) =>
              parts.some((sel) => {
                if (sel === "[role='status']") return el.attrs.role === "status";
                if (sel === "[role='alert']") return el.attrs.role === "alert";
                if (sel.startsWith("[aria-live]")) {
                  const al = el.attrs["aria-live"];
                  return Boolean(al) && String(al).toLowerCase() !== "off";
                }
                if (sel === ".semi-toast") {
                  return String(el.attrs.class || "").split(/\s+/).includes("semi-toast");
                }
                if (sel === ".ant-message") {
                  return String(el.attrs.class || "").split(/\s+/).includes("ant-message");
                }
                if (sel === ".ant-notification") {
                  return String(el.attrs.class || "").split(/\s+/).includes("ant-notification");
                }
                return false;
              })
            );
          },
        };
        const nodes = nodesSpec.map((spec) => ({
          nodeType: 1,
          tagName: "DIV",
          isConnected: true,
          hidden: Boolean(spec.hidden),
          parentElement: body,
          attrs: {
            ...(spec.attrs || {}),
            ...(spec.hidden ? { hidden: "" } : {}),
            ...(spec.style ? { style: spec.style } : {}),
          },
          textContent: spec.text || "",
          getAttribute(k) {
            return Object.prototype.hasOwnProperty.call(this.attrs, k)
              ? this.attrs[k]
              : null;
          },
          getBoundingClientRect() {
            if (this.hidden || spec.zeroRect) {
              return { left: 0, top: 0, width: 0, height: 0 };
            }
            return { left: 10, top: 10, width: 120, height: 32 };
          },
        }));
        const doc = { body };
        return {
          url: () => url,
          waitForTimeout: async () => {},
          async evaluate(fn) {
            const prevDoc = global.document;
            global.document = doc;
            try {
              return fn();
            } finally {
              if (prevDoc === undefined) delete global.document;
              else global.document = prevDoc;
            }
          },
        };
      }

      for (const [pt, before] of [
        ["抖音", "https://creator.douyin.com/creator-micro/content/post/video"],
        ["快手", "https://cp.kuaishou.com/article/publish/video"],
      ]) {
        for (const visibleCase of [
          { label: 'role="status"', attrs: { role: "status" } },
          { label: 'role="alert"', attrs: { role: "alert" } },
          { label: 'aria-live="polite"', attrs: { "aria-live": "polite" } },
          { label: ".semi-toast", attrs: { class: "semi-toast" } },
          { label: ".ant-message", attrs: { class: "ant-message" } },
          { label: ".ant-notification", attrs: { class: "ant-notification" } },
        ]) {
          const p = makeDomPage([{ text: "发布成功", attrs: visibleCase.attrs }], before);
          const v = await waitForPublishSignal(p, before, 2000, { platform: pt });
          assert.strictEqual(
            v.ok,
            true,
            `${pt} 可见 ${visibleCase.label} 的「发布成功」应判成功`
          );
          assert.strictEqual(v.signal, "toast:发布成功");
        }

        for (const hiddenCase of [
          { label: "hidden semi-toast", attrs: { class: "semi-toast" }, hidden: true },
          { label: "display:none role=status", attrs: { role: "status" }, style: "display: none;" },
          { label: "aria-hidden role=alert", attrs: { role: "alert", "aria-hidden": "true" } },
          { label: "visibility:hidden ant-message", attrs: { class: "ant-message" }, style: "visibility: hidden" },
          { label: "opacity:0 ant-notification", attrs: { class: "ant-notification" }, style: "opacity: 0" },
          { label: "aria-live=off", attrs: { "aria-live": "off" } },
        ]) {
          const p = makeDomPage([{ text: "发布成功", ...hiddenCase }], before);
          const v = await waitForPublishSignal(p, before, 2000, { platform: pt });
          assert.strictEqual(
            v.ok,
            false,
            `${pt} 不可见/禁用 ${hiddenCase.label} 不得判成功`
          );
          assert.strictEqual(v.signal, "none");
        }
      }
    }
  }

  // 抖音章节回执「章节：已提交智能生成」不是发布成功信号。
  // 「章节弹窗未能关闭，未点击发布」发生在点发布之前，与点击后未确认的异常文案不同。
  {
    const before = "https://creator.douyin.com/creator-micro/content/post/video";
    const page = createSignalPage(
      [before, before],
      "章节：已提交智能生成",
      "章节：已提交智能生成"
    );
    const signal = await waitForPublishSignal(page, before, 2000, {
      platform: "抖音",
    });
    assert.strictEqual(signal.ok, false);
    assert.strictEqual(signal.signal, "none");
    assert.notStrictEqual(
      "章节弹窗未能关闭，未点击发布",
      PUBLISH_UNCONFIRMED_MESSAGE
    );
    assert.ok(!PUBLISH_UNCONFIRMED_MESSAGE.includes("已提交智能生成"));
  }

  // 10. 头条（竖屏/横屏）防假成功回归（2026-12-11 真机复现）：
  //     头条上传卡片常驻「上传成功」、正文可能含「发布成功」引导语，
  //     不得据此 40ms 秒关窗误判成功；只认可见弹层「发布成功」或真实离开上传页的有效跳转。
  {
    const ttUploadUrl = "https://mp.toutiao.com/profile_v4/xigua/upload-video";
    const ttManageUrl = "https://mp.toutiao.com/profile_v4/manage/content/all";

    // 10a. 正文含上传卡片「上传成功」或静态「发布成功」、弹层为空、未跳转 → 必须判发布异常
    for (const fullText of [
      "上传成功 走马灯倒转照出真凶-成片-v3.mp4 大小: 40.9MB 重新上传 删除",
      "提示：视频发布成功后将同步展示",
    ]) {
      const page = createSignalPage([ttUploadUrl, ttUploadUrl], fullText, "");
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt: "头条", closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: ttUploadUrl,
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(payload.publishAbnormal, true, `头条正文「${fullText}」不得判假成功`);
      assert.strictEqual(payload.needsAttention, true);
      assert.strictEqual(payload.publishSignal, "none");
    }

    // 10b. 弹层出现被排除词「上传成功」「草稿已保存」或否定句「未发布成功」→ 仍判异常
    for (const badOverlay of ["上传成功", "草稿已保存", "视频未发布成功"]) {
      const page = createSignalPage([ttUploadUrl, ttUploadUrl], badOverlay, badOverlay);
      const verdict = await waitForPublishSignal(page, ttUploadUrl, 2000, { platform: "头条" });
      assert.strictEqual(verdict.ok, false, `头条弹层「${badOverlay}」不得判发布成功`);
    }

    // 10c. 仅 query/hash 变化或跳登录页 → 判异常
    for (const badUrl of [
      ttUploadUrl + "?from=1#top",
      "https://mp.toutiao.com/auth/page/login",
      "https://sso.toutiao.com/login",
      "about:blank",
    ]) {
      const page = createSignalPage([ttUploadUrl, badUrl], "上传成功", "");
      const verdict = await waitForPublishSignal(page, ttUploadUrl, 2000, { platform: "头条" });
      assert.strictEqual(verdict.ok, false, `头条跳到 ${badUrl} 不得判成功`);
    }

    // 10d. 可见弹层出现「发布成功」→ 判真成功
    {
      const page = createSignalPage([ttUploadUrl, ttUploadUrl], "上传成功", "发布成功");
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt: "头条", closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: ttUploadUrl,
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(payload.publishAbnormal, undefined);
      assert.strictEqual(payload.publishSignal, "toast:发布成功");
    }

    // 10e. 真实跳转到内容管理页 → 判真成功
    {
      const page = createSignalPage([ttUploadUrl, ttManageUrl], "上传成功", "");
      const event = createEvent();
      await replyPublishOutcome({
        page,
        data: { pt: "头条", closeWindowAfterPublish: false },
        window: null,
        event,
        urlBefore: ttUploadUrl,
        waitMs: 0,
        successMessage: "上传成功",
      });
      const payload = event.calls[0].payload;
      assert.strictEqual(payload.publishAbnormal, undefined);
      assert.strictEqual(payload.publishSignal, "url_changed");
    }
  }

  console.log("test-publish-abnormal: 全部断言通过");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
