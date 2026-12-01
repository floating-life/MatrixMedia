"use strict";
process.env.MM_ENABLE_ORIGINAL_STATEMENT = "1"; // 原创声明功能默认关闭，测试显式打开以覆盖原逻辑

/**
 * S17 返修第 2 轮单测：百家号新版只有「作品描述」（上限 50 字）
 *
 * 覆盖：
 * 1. 作品描述组装（platformRules + videoMetadata）：
 *    - 规则表 descMax=50 / titleMax=null / hasSeparateTitle=false
 *    - 覆盖优先（descByPlatform.bjh 优先且不拼标题；titleByPlatform.bjh 作为描述首句）
 *    - 标题完整保留 + 50 字标点截断（含标题以标点结尾不被裁、标题自身超 50 只截标题）
 *    - 话题在 50 字内放得下才保留、放不下丢话题（按 S17 修正后的内联话题识别）
 *    - emoji 按 Array.from 计数与安全截断（不拆碎 UTF-16 代理对）
 *    - 全场景严格幂等 + publishVideo / platformRulesApplied 快照端到端一致
 * 2. 完全相等校验（bjhDescOk / normBjhDesc）：
 *    - 完全一致 / 零宽字符 / 多空白归一通过
 *    - 文件名残留、纯文件名、重复叠加、前缀包含、多余后缀、空串一律判失败
 * 3. 可靠清空写入 + 气泡关闭 + 终检 + 诊断日志 + 确定性失败不可重试（noRetry=true）：
 *    - 智能文案蓝色气泡自动点 × 关闭，无气泡时静默跳过
 *    - DOM Range selectNodeContents + execCommand('delete'/'insertText') 清空预填文件名并写入
 *    - delete 失效时：仅焦点在编辑器内才补发 Ctrl/Cmd+A + Backspace；焦点在外绝不误发
 *    - ensureBjhDescription 终检：异步回填文件名后清空覆盖，绝不在旧文本前叠加
 *    - 确定性失败：3 次校验仍不等即中止（不点发布），抛出 noRetry+bjhDeterministic，
 *      完整 handler 通过 replyPublishFailure 上报 { status:false, noRetry:true }，外层不触发 5 次重试；
 *      点击发布后出现失败提示仍保持 bjhClickDispatched → noRetry:true。
 */

const assert = require("assert");
const fs = require("fs");
const Module = require("module");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { build, buildSync } = require("esbuild");
const compiler = require("vue-template-compiler");
const xlsx = require("xlsx");

const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "test/.cache/bjh-desc");
fs.mkdirSync(outDir, { recursive: true });

function bundle(relPath, outName, external = ["electron"]) {
  const outfile = path.join(outDir, outName);
  buildSync({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    external,
  });
  delete require.cache[outfile];
  return require(outfile);
}

const platformRules = bundle("src/shared/platformRules.js", "platformRules.cjs");
const videoMetadata = bundle("src/shared/videoMetadata.js", "videoMetadata.cjs");
const bjhMod = bundle("src/main/services/upLoad/bjh.js", "bjh.cjs");

const {
  PLATFORM_RULES,
  applyPlatformPublishRules,
  createAppliedRuleSnapshot,
  countChars,
  countBjhChars,
} = platformRules;

/* ------------------------------------------------------------------ *
 * 1. 作品描述组装：覆盖优先、标题完整、50 字（不计空格）话题优先截断、#xx# 格式、emoji 计数、幂等
 * ------------------------------------------------------------------ */
function testBjhDescriptionAssembly() {
  // 1a. 规则表
  const bjhRule = PLATFORM_RULES["百家号"];
  assert.strictEqual(bjhRule.titleMax, null);
  assert.strictEqual(bjhRule.descMax, 50);
  assert.strictEqual(bjhRule.tagMax, 4);
  assert.strictEqual(bjhRule.tagBudgetMax, 20);
  assert.strictEqual(bjhRule.hasSeparateTitle, false);
  assert.strictEqual(bjhRule.usesCombinedDescription, true);
  assert.strictEqual(bjhRule.combinesTitleIntoDescription, true);
  assert.strictEqual(bjhRule.tagsInDescriptionBudget, true);

  // 1b. 覆盖优先：「百家号简介」覆盖直接生效，不拼通用标题或「百家号标题」覆盖；
  //     同时发布记录/账本标题保持用户标题（分平台标题覆盖 > 通用标题），绝不被简介正文改写
  {
    const r = applyPlatformPublishRules("百家号", {
      title: "通用标题不该出现",
      titleByPlatform: { bjh: "百家号标题也不该拼进去" },
      description: "通用简介不该出现",
      descByPlatform: { bjh: "百家号专属作品描述，全程高能反转" },
      tags: ["济公"],
    });
    assert.strictEqual(r.adjusted, false);
    assert.strictEqual(r.title, "百家号标题也不该拼进去", "标题应保留分平台标题覆盖，不得被简介正文改写");
    assert.strictEqual(r.combinedDescription, "百家号专属作品描述，全程高能反转 #济公#");
    assert.ok(!r.combinedDescription.includes("通用标题"));
    assert.ok(!r.combinedDescription.includes("百家号标题"));
    // 幂等
    const r2 = applyPlatformPublishRules("百家号", r);
    assert.strictEqual(r2.adjusted, false);
    assert.strictEqual(r2.title, r.title);
    assert.strictEqual(r2.combinedDescription, r.combinedDescription);
    assert.deepStrictEqual(r2.tags, r.tags);

    // 覆盖简介 45 字 + 外部话题「民间故事」（6 字）→ S22 话题优先：保留 #民间故事#，覆盖简介按 50-6=44 字截断，标题保持通用标题
    const ov46 = "这是一段刚好四十六个字的百家号专属简介覆盖内容用来测试覆盖优先并且不会被通用标签挤掉或截断";
    assert.strictEqual(countBjhChars(ov46), 45);
    const rKeepOv = applyPlatformPublishRules("百家号", {
      title: "通用标题",
      descByPlatform: { 百家号: ov46 },
      tags: ["民间故事"],
    });
    assert.strictEqual(rKeepOv.adjusted, true);
    assert.strictEqual(rKeepOv.title, "通用标题", "标题应保留通用标题，不得被简介正文改写");
    assert.strictEqual(rKeepOv.bodyDescription, Array.from(ov46).slice(0, 44).join(""));
    assert.strictEqual(rKeepOv.combinedDescription, `${rKeepOv.bodyDescription} #民间故事#`);
    assert.strictEqual(countBjhChars(rKeepOv.combinedDescription), 50);
    assert.deepStrictEqual(rKeepOv.tags, ["民间故事"]);
    assert.ok(rKeepOv.adjustments.some((a) => a.field === "description"));

    // 覆盖简介本身超 50 字 → 按标点截断 ≤ 50，标题仍保持通用标题且严格幂等
    const ovLong =
      "这是超过五十个字的百家号专属作品描述第一句写得很长很长很长很长，后面多余的这一段内容超过五十上限会被截掉";
    assert.ok(countBjhChars(ovLong) > 50);
    const rOvLong = applyPlatformPublishRules("百家号", {
      title: "通用标题",
      descByPlatform: { bjh: ovLong },
    });
    assert.strictEqual(rOvLong.adjusted, true);
    assert.strictEqual(rOvLong.title, "通用标题", "超 50 字覆盖简介截断后标题仍不得被改写");
    assert.strictEqual(
      rOvLong.combinedDescription,
      "这是超过五十个字的百家号专属作品描述第一句写得很长很长很长很长"
    );
    assert.ok(countBjhChars(rOvLong.combinedDescription) <= 50);
    const rOvLong2 = applyPlatformPublishRules("百家号", rOvLong);
    assert.strictEqual(rOvLong2.adjusted, false);
    assert.strictEqual(rOvLong2.title, "通用标题");
    assert.strictEqual(rOvLong2.combinedDescription, rOvLong.combinedDescription);

    // 通用标题自身超 50 字 + 25 字百家号简介覆盖 → 作品描述按覆盖生效，账本标题原样保留且二次调用严格幂等
    const over50UserTitle =
      "这是一个超过五十个字的通用标题用来验证有百家号简介覆盖时标题字段不会被截断也不会被简介改写额外追加十个字超过五十";
    assert.ok(countChars(over50UserTitle) > 50);
    const rLongTitleWithOv = applyPlatformPublishRules("百家号", {
      title: over50UserTitle,
      descByPlatform: { bjh: "这场戏的看点是掌柜往豆腐缸里泼脏水，济公当众拆穿。" },
      tags: ["民间故事"],
    });
    assert.strictEqual(rLongTitleWithOv.adjusted, false);
    assert.strictEqual(rLongTitleWithOv.title, over50UserTitle);
    assert.strictEqual(
      rLongTitleWithOv.combinedDescription,
      "这场戏的看点是掌柜往豆腐缸里泼脏水，济公当众拆穿。 #民间故事#"
    );
    const rLongTitleWithOv2 = applyPlatformPublishRules("百家号", rLongTitleWithOv);
    assert.strictEqual(rLongTitleWithOv2.adjusted, false);
    assert.strictEqual(rLongTitleWithOv2.title, over50UserTitle);
    assert.strictEqual(rLongTitleWithOv2.combinedDescription, rLongTitleWithOv.combinedDescription);
  }

  // 1c. 未填「百家号简介」覆盖：百家号标题（覆盖或通用）+ 「，」 + 通用简介正文 + #话题#
  {
    const r = applyPlatformPublishRules("百家号", {
      title: "通用标题",
      titleByPlatform: { bjh: "济公断豆腐坊泼脏水" },
      description: "黑心掌柜往豆腐缸泼脏水，济公当众拆穿",
      tags: ["济公", "民间故事"],
    });
    assert.strictEqual(r.adjusted, false);
    assert.strictEqual(
      r.combinedDescription,
      "济公断豆腐坊泼脏水，黑心掌柜往豆腐缸泼脏水，济公当众拆穿 #济公# #民间故事#"
    );
    assert.ok(countBjhChars(r.combinedDescription) <= 50);

    // 标题末尾已有标点（！）不重复加「，」
    const rPunctEnd = applyPlatformPublishRules("百家号", {
      title: "济公当众拆穿黑心掌柜！",
      description: "街坊邻居拍手叫好",
    });
    assert.strictEqual(rPunctEnd.combinedDescription, "济公当众拆穿黑心掌柜！街坊邻居拍手叫好");
    assert.ok(!rPunctEnd.combinedDescription.includes("！，"));
  }

  // 1d. 话题优先 + 标题完整保留 + 50 字（不计空格）标点截断
  {
    const title = "济公断豆腐坊泼脏水";
    const longDesc =
      "黑心掌柜半夜往豆腐缸里泼脏水，结果被济公一眼识破当众拆穿真相，后面还有一大段很长很长的话超出五十限制";
    const r = applyPlatformPublishRules("百家号", {
      title,
      description: longDesc,
      tags: ["济公", "民间故事"],
    });
    assert.strictEqual(r.adjusted, true);
    assert.ok(r.combinedDescription.startsWith(title), "标题必须完整保留在开头");
    assert.ok(
      countBjhChars(r.combinedDescription) <= 50,
      `不计空格总长应 <= 50，实际 ${countBjhChars(r.combinedDescription)}`
    );
    // 话题串 #济公# #民间故事# 占 10 字，正文预算 40 字，刚好停在「真相」后标点处
    assert.strictEqual(
      r.bodyDescription,
      "济公断豆腐坊泼脏水，黑心掌柜半夜往豆腐缸里泼脏水，结果被济公一眼识破当众拆穿真相"
    );
    assert.strictEqual(
      r.combinedDescription,
      "济公断豆腐坊泼脏水，黑心掌柜半夜往豆腐缸里泼脏水，结果被济公一眼识破当众拆穿真相 #济公# #民间故事#"
    );
    assert.strictEqual(countBjhChars(r.combinedDescription), 50);

    // S22 话题优先：正文长于 40 字时，优先保留全部合法话题，按 50-10=40 预算截短正文
    const rTopicPriority = applyPlatformPublishRules("百家号", {
      title: "济公断豆腐坊泼脏水",
      description:
        "黑心掌柜半夜偷偷往豆腐缸里泼脏水，结果被济公一眼识破当众拆穿真相，后面还有一大段很长的话超五十上限",
      tags: ["济公", "民间故事"],
    });
    assert.strictEqual(rTopicPriority.adjusted, true);
    assert.ok(rTopicPriority.combinedDescription.startsWith("济公断豆腐坊泼脏水"));
    assert.ok(countBjhChars(rTopicPriority.combinedDescription) <= 50);
    assert.deepStrictEqual(rTopicPriority.tags, ["济公", "民间故事"]);
    assert.ok(rTopicPriority.combinedDescription.endsWith(" #济公# #民间故事#"));

    // 标题 31 字且以「！」结尾 + 无标点正文超 50 → 绝不能裁掉标题末尾的「！」
    const longTitleBang = "这是一段三十二个字的完整标题并且以感叹号结尾必须一字不差保留！";
    assert.strictEqual(countBjhChars(longTitleBang), 31);
    const rKeepBang = applyPlatformPublishRules("百家号", {
      title: longTitleBang,
      description: "后面是没有标点符号的三十个字正文内容测试不会误裁标题末尾的感叹号",
    });
    assert.strictEqual(rKeepBang.adjusted, true);
    assert.ok(
      rKeepBang.combinedDescription.startsWith(longTitleBang),
      `标题(含末尾！)必须完整保留，实际: ${rKeepBang.combinedDescription}`
    );
    assert.ok(countBjhChars(rKeepBang.combinedDescription) <= 50);

    // 标题 46 字 + 短正文 → 完整保留 46 字标题，舍弃放不下的正文
    const title46 = "甲".repeat(46);
    const r46 = applyPlatformPublishRules("百家号", {
      title: title46,
      description: "补充正文超五十字",
    });
    assert.strictEqual(r46.adjusted, true);
    assert.strictEqual(r46.combinedDescription, title46);
  }

  // 1e. 标题自身超正文预算 → 只截标题至预算内（话题优先保留），不加省略号
  {
    const titleOver50Punct =
      "济公在豆腐坊当众拆穿黑心掌柜往豆腐缸泼脏水的全过程，街坊邻居拍手叫好，后面这段超过五十字应该被标点截断";
    const r1 = applyPlatformPublishRules("百家号", {
      title: titleOver50Punct,
      description: "这段通用简介绝不应该拼进去",
      tags: ["济公", "放不下的超长话题标签名称测试超过剩余预算"],
    });
    assert.strictEqual(r1.adjusted, true);
    assert.strictEqual(
      r1.bodyDescription,
      "济公在豆腐坊当众拆穿黑心掌柜往豆腐缸泼脏水的全过程，街坊邻居拍手叫好"
    );
    assert.ok(!r1.combinedDescription.includes("这段通用简介"));
    assert.ok(!r1.combinedDescription.includes("…"));
    assert.ok(r1.combinedDescription.endsWith(" #济公#"));
    assert.ok(!r1.combinedDescription.includes("放不下的超长话题"));
    assert.ok(countBjhChars(r1.combinedDescription) <= 50);

    // 无标点超 50 标题 + 合法话题 #济公#(4 字) → 话题保留，标题硬截到 50-4=46 字
    const titleOver50Hard = "测".repeat(60);
    const r2 = applyPlatformPublishRules("百家号", {
      title: titleOver50Hard,
      description: "通用简介",
      tags: ["济公"],
    });
    assert.strictEqual(r2.combinedDescription, `${"测".repeat(46)} #济公#`);
    assert.strictEqual(countBjhChars(r2.combinedDescription), 50);
    assert.deepStrictEqual(r2.tags, ["济公"]);
  }

  // 1f. 内联话题识别（#xx 与 #xx# 混合）+ 话题优先 20 字预算截断
  {
    // 1) 连写内联话题 #济公#民间故事 + 外部 [历史, 超长放不下的话题标签]：
    //    前 3 个占 4+6+4=14 ≤ 20，第 4 个占 12 超预算从末尾丢弃；正文按 50-14=36 截断
    const rInlineFit = applyPlatformPublishRules("百家号", {
      title: "济公探案",
      description: "黑心掌柜半夜偷偷往豆腐缸里泼脏水，结果当众被拆穿真相，百姓全都拍手叫好。#济公#民间故事",
      tags: ["历史", "超长放不下的话题标签"],
    });
    assert.strictEqual(rInlineFit.adjusted, true);
    assert.ok(countBjhChars(rInlineFit.combinedDescription) <= 50);
    assert.ok(rInlineFit.combinedDescription.endsWith(" #济公# #民间故事# #历史#"));
    assert.ok(!rInlineFit.combinedDescription.includes("超长放不下的话题标签"));
    assert.deepStrictEqual(rInlineFit.tags, ["济公", "民间故事", "历史"]);

    // 2) #济公#民间传说故事 + 外部 [历史, 超长放不下的话题标签] → 4+8+4=16 ≤ 20，丢末尾超长话题
    const rInlineDrop = applyPlatformPublishRules("百家号", {
      title: "济公探案",
      description: "黑心掌柜半夜偷偷往豆腐缸里泼脏水，结果当众被拆穿真相，百姓全都拍手叫好。#济公#民间传说故事",
      tags: ["历史", "超长放不下的话题标签"],
    });
    assert.strictEqual(rInlineDrop.adjusted, true);
    assert.ok(countBjhChars(rInlineDrop.combinedDescription) <= 50);
    assert.ok(rInlineDrop.combinedDescription.includes("济公探案"));
    assert.ok(rInlineDrop.combinedDescription.includes("黑心掌柜半夜偷偷往豆腐缸里泼脏水"));
    assert.ok(rInlineDrop.combinedDescription.endsWith(" #济公# #民间传说故事# #历史#"));
    assert.ok(!rInlineDrop.combinedDescription.includes("超长放不下的话题标签"));

    // 开头逗号内联话题（#减脂，正文）超 50 字时：识别出 #减脂 并格式化为 #减脂#，绝不把逗号后正文当话题
    const rStartTag = applyPlatformPublishRules("百家号", {
      title: "在家减脂",
      description:
        "#减脂，每天十分钟无器械深蹲训练计划，动作简单易学新手友好，坚持打卡有惊喜还有更多训练技巧分享给大家",
      tags: ["健身"],
    });
    assert.strictEqual(rStartTag.adjusted, true);
    assert.ok(countBjhChars(rStartTag.combinedDescription) <= 50);
    assert.ok(rStartTag.bodyDescription.startsWith("在家减脂，每天十分钟"));
    assert.ok(!rStartTag.combinedDescription.includes("#每天十分钟"));
    assert.ok(rStartTag.combinedDescription.endsWith(" #减脂# #健身#"));
    // 幂等验证
    const rStartTag2 = applyPlatformPublishRules("百家号", rStartTag);
    assert.strictEqual(rStartTag2.adjusted, false);
    assert.strictEqual(rStartTag2.combinedDescription, rStartTag.combinedDescription);
  }

  // 1g. Emoji 计数（Array.from）：UTF-16 代理对计 1，不拆碎代理对
  {
    // 20 个 emoji 标题 + 35 个无标点 emoji 正文 + 话题「热」(#热# 占 3 字) → 正文预算 47，硬截不拆代理对
    const emojiTitle20 = "🔥".repeat(20);
    const emojiBody35 = "🎉".repeat(35);
    const rEmojiHard = applyPlatformPublishRules("百家号", {
      title: emojiTitle20,
      description: emojiBody35,
      tags: ["热"],
    });
    assert.strictEqual(rEmojiHard.adjusted, true);
    assert.strictEqual(countBjhChars(rEmojiHard.combinedDescription), 50);
    assert.strictEqual(
      rEmojiHard.combinedDescription,
      `${emojiTitle20}，${"🎉".repeat(26)} #热#`
    );
    assert.deepStrictEqual(rEmojiHard.tags, ["热"]);
    assert.ok(
      !/[\uD800-\uDFFF]/.test(
        rEmojiHard.combinedDescription.replace(/🔥|🎉/g, "")
      ),
      "截断后不能出现孤立 UTF-16 代理对"
    );

    // 25 个 emoji 标题（25 >= 47/2）+ 无标点长正文 → 标点截断保留完整 25 emoji 标题 + #热#
    const emojiTitle25 = "🔥".repeat(25); // UTF-16 length=50, countBjhChars=25
    const rEmojiPunct = applyPlatformPublishRules("百家号", {
      title: emojiTitle25,
      description: "🎉".repeat(30),
      tags: ["热"],
    });
    assert.strictEqual(rEmojiPunct.adjusted, true);
    assert.strictEqual(rEmojiPunct.combinedDescription, `${emojiTitle25} #热#`);
    assert.strictEqual(countBjhChars(rEmojiPunct.combinedDescription), 28);
    assert.deepStrictEqual(rEmojiPunct.tags, ["热"]);

    const emojiOver50 = "🚀".repeat(55);
    const rEmojiOver = applyPlatformPublishRules("百家号", {
      title: emojiOver50,
    });
    assert.strictEqual(countBjhChars(rEmojiOver.combinedDescription), 50);
    assert.strictEqual(rEmojiOver.combinedDescription, "🚀".repeat(50));
  }

  // 1g-2. S22 专项：4 话题全留截正文、超 20 字丢末尾话题、#xx# 与 #xx 混合去重、覆盖/无覆盖双路径、严格幂等
  {
    // (1) 无覆盖路径：4 个话题全保留，正文被截短
    const r4 = applyPlatformPublishRules("百家号", {
      title: "济公断豆腐坊泼脏水",
      description:
        "黑心掌柜半夜往豆腐缸里泼脏水，结果被济公一眼识破当众拆穿真相，街坊邻居拍手叫好，掌柜灰溜溜认错",
      tags: ["济公", "正能量", "道义", "民间故事"],
    });
    assert.strictEqual(r4.adjusted, true);
    assert.deepStrictEqual(r4.tags, ["济公", "正能量", "道义", "民间故事"]);
    assert.ok(r4.combinedDescription.startsWith("济公断豆腐坊泼脏水"));
    assert.ok(r4.combinedDescription.endsWith(" #济公# #正能量# #道义# #民间故事#"));
    assert.ok(countBjhChars(r4.combinedDescription) <= 50);
    assert.strictEqual(r4.ksFillText, r4.combinedDescription);
    // 幂等（对象回传 + combinedDescription 直接回灌）
    const r4Again = applyPlatformPublishRules("百家号", r4);
    assert.strictEqual(r4Again.adjusted, false);
    assert.strictEqual(r4Again.combinedDescription, r4.combinedDescription);
    assert.deepStrictEqual(r4Again.tags, r4.tags);
    const r4FeedBack = applyPlatformPublishRules("百家号", {
      title: r4.title,
      description: r4.combinedDescription,
    });
    assert.strictEqual(r4FeedBack.adjusted, false);
    assert.strictEqual(r4FeedBack.combinedDescription, r4.combinedDescription);
    assert.ok(!r4FeedBack.combinedDescription.includes("##"));

    // (2) 话题超 20 字预算时从末尾逐个丢话题（4+5+6+8=23 > 20 → 丢「中国传统文化」）
    const rTrimEnd = applyPlatformPublishRules("百家号", {
      title: "济公断案",
      description: "一场关于良心与公道的较量",
      tags: ["济公", "正能量", "民间故事", "中国传统文化"],
    });
    assert.strictEqual(rTrimEnd.adjusted, true);
    assert.deepStrictEqual(rTrimEnd.tags, ["济公", "正能量", "民间故事"]);
    assert.ok(rTrimEnd.combinedDescription.endsWith(" #济公# #正能量# #民间故事#"));
    assert.ok(countBjhChars(rTrimEnd.tagsText) <= 20);
    const trimAdj = rTrimEnd.adjustments.find(
      (a) => a.field === "tags" && a.action === "trim_tags"
    );
    assert.ok(trimAdj);
    assert.deepStrictEqual(trimAdj.droppedTags, ["中国传统文化"]);

    // (3) 混合写法：输入里已有 #济公# 和 #道义，与外部标签合并去重、无孤立 #、不变成 ##济公##
    const rMixed = applyPlatformPublishRules("百家号", {
      title: "济公断案",
      description: "掌柜心虚露马脚 #济公# #道义",
      tags: ["济公", "正能量", "#道义#"],
    });
    assert.strictEqual(rMixed.adjusted, false);
    assert.deepStrictEqual(rMixed.tags, ["济公", "道义", "正能量"]);
    assert.strictEqual(
      rMixed.combinedDescription,
      "济公断案，掌柜心虚露马脚 #济公# #道义# #正能量#"
    );
    assert.ok(!rMixed.bodyDescription.includes("#"));
    assert.ok(!rMixed.combinedDescription.includes("##"));

    // (4) 覆盖简介路径：含空格正文按不计空格预算截断 + 4 话题全留 + 严格幂等
    const rOv = applyPlatformPublishRules("百家号", {
      title: "不该拼入的通用标题",
      descByPlatform: {
        bjh: "AI 2026 实测，黑心掌柜往豆腐缸里泼脏水被济公当众拆穿，百姓拍手叫好。 #济公# #道义",
      },
      tags: ["正能量", "民间故事", "道义"],
    });
    assert.strictEqual(rOv.adjusted, true);
    assert.strictEqual(rOv.title, "不该拼入的通用标题");
    assert.ok(!rOv.combinedDescription.includes("不该拼入的通用标题"));
    assert.deepStrictEqual(rOv.tags, ["济公", "道义", "正能量", "民间故事"]);
    assert.ok(rOv.combinedDescription.endsWith(" #济公# #道义# #正能量# #民间故事#"));
    assert.ok(countBjhChars(rOv.combinedDescription) <= 50);
    assert.ok(!rOv.combinedDescription.includes("##"));
    const rOvAgain = applyPlatformPublishRules("百家号", rOv);
    assert.strictEqual(rOvAgain.adjusted, false);
    assert.strictEqual(rOvAgain.combinedDescription, rOv.combinedDescription);
  }

  // 1h. videoMetadata + platformRulesApplied 快照端到端一致
  {
    const r1 = applyPlatformPublishRules("百家号", {
      title: "济公断豆腐坊泼脏水",
      description: "黑心掌柜往豆腐缸泼脏水，济公当众拆穿",
      tags: ["济公", "民间故事"],
    });
    const viaSnap = videoMetadata.buildPlatformVideoTextDetailed("百家号", {
      title: r1.title,
      description: r1.bodyDescription,
      tags: r1.tags,
      platformRulesApplied: createAppliedRuleSnapshot(r1),
    });
    assert.strictEqual(viaSnap.description, r1.combinedDescription);
    assert.strictEqual(viaSnap.ksFillText, r1.combinedDescription);
    assert.strictEqual(viaSnap.adjusted, false);

    // 无快照二次调用（模拟定时发布回放）结果完全相同
    const noSnap = videoMetadata.buildPlatformVideoTextDetailed("百家号", {
      title: r1.title,
      description: r1.bodyDescription,
      tags: r1.tags,
    });
    assert.strictEqual(noSnap.description, r1.combinedDescription);
    assert.strictEqual(noSnap.adjusted, false);
  }

  console.log("✓ 1. 百家号 50 字作品描述组装（覆盖/标题完整/截断/丢话题/emoji/幂等）通过");
}

/* ------------------------------------------------------------------ *
 * 2. 完全相等校验（bjhDescOk / normBjhDesc）
 * ------------------------------------------------------------------ */
function testBjhExactEquality() {
  const { bjhDescOk, normBjhDesc } = bjhMod;
  const want = "济公断豆腐坊泼脏水，黑心掌柜当众被拆穿 #济公";

  // 完全一致 & 空白/零宽归一一致
  assert.strictEqual(bjhDescOk(want, want), true);
  assert.strictEqual(
    bjhDescOk("  济公断豆腐坊泼脏水，黑心掌柜当众被拆穿\u200B\u00A0 #济公  ", want),
    true
  );
  assert.strictEqual(normBjhDesc("a\u200B\uFEFF  b\nc"), "a b c");

  // 文件名残留 → 必须判失败
  assert.strictEqual(
    bjhDescOk(
      "济公断豆腐坊泼脏水济公J04-豆腐坊泼脏水-审看版-v1",
      "济公断豆腐坊泼脏水"
    ),
    false,
    "标题+文件名残留必须判失败"
  );
  assert.strictEqual(
    bjhDescOk("济公J04-豆腐坊泼脏水-审看版-v1", "济公断豆腐坊泼脏水"),
    false,
    "纯文件名未清空必须判失败"
  );

  // 重复叠加（真机 2026-11-25 故障现象）→ 必须判失败
  assert.strictEqual(
    bjhDescOk(
      "济公断豆腐坊泼脏水济公断豆腐坊泼脏水济公断豆腐坊泼脏水",
      "济公断豆腐坊泼脏水"
    ),
    false,
    "重复叠加必须判失败"
  );
  assert.strictEqual(
    bjhDescOk(
      "济公断豆腐坊泼脏水济公断豆腐坊泼脏水济公J04-豆腐坊泼脏水-审看版-v1",
      "济公断豆腐坊泼脏水"
    ),
    false,
    "重复叠加+文件名必须判失败"
  );

  // 旧逻辑「前缀/包含」放行情况 → 现在必须判失败
  assert.strictEqual(
    bjhDescOk("济公断豆腐坊泼脏水", want),
    false,
    "仅匹配前缀（缺后半段）必须判失败"
  );
  assert.strictEqual(
    bjhDescOk(`${want} 多余字符`, want),
    false,
    "多出尾随字符必须判失败"
  );
  assert.strictEqual(bjhDescOk("", want), false, "空串必须判失败");

  console.log("✓ 2. 百家号作品描述严格相等校验（文件名残留/重复叠加/前缀包含均判失败）通过");
}

/* ------------------------------------------------------------------ *
 * 3. Fake DOM：气泡关闭、可靠清空写入、终检重填、诊断日志、确定性失败不可重试
 * ------------------------------------------------------------------ */

function fakeCoverMatches(node, sel) {
  const raw = String(sel || "").trim();
  if (!raw || raw.includes(",")) return false;
  if (raw === "*") return true;
  let rest = raw;
  if (/^[a-zA-Z]/.test(raw) && !raw.startsWith("[")) {
    const tagM = raw.match(/^([a-zA-Z][\w-]*)/);
    if (!tagM || node.tagName.toLowerCase() !== tagM[1].toLowerCase()) return false;
    rest = raw.slice(tagM[0].length);
  }
  if (!rest) return true;
  const star = rest.match(/^\[class\*="([^"]+)"\]$/);
  if (star) return String(node.className || "").includes(star[1]);
  if (rest.startsWith(".")) {
    return String(node.className || "")
      .split(/\s+/)
      .includes(rest.slice(1));
  }
  return false;
}

function fakeCoverNode(tag, className, attrs = {}) {
  const node = {
    tagName: String(tag || "div").toUpperCase(),
    className: className || "",
    attrs: { ...attrs },
    children: [],
    style: {},
    clicked: 0,
    get src() {
      return this.getAttribute("src") == null ? "" : String(this.attrs.src);
    },
    get textContent() {
      return this.children.map((c) => c.textContent || "").join("");
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    getBoundingClientRect() {
      return { x: 0, y: 0, left: 0, top: 0, width: 160, height: 90 };
    },
    click() {
      this.clicked += 1;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const child of n.children) {
          if (fakeCoverMatches(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    append(child) {
      this.children.push(child);
      return this;
    },
  };
  return node;
}

/** 2026-12-01 真机结构：.form-cover 里横版框、竖版框、智能推荐。 */
function buildFakeBjhFormCover() {
  const horizontalImg = fakeCoverNode("img", "", {
    src: "https://baijiahao.baidu.com/bjh/picproxy?param=horizontal",
  });
  const verticalImg = fakeCoverNode("img", "", {
    src: "https://baijiahao.baidu.com/bjh/picproxy?param=vertical",
  });
  const fileInput = fakeCoverNode("input", "", { name: "media", type: "file", accept: "image/*" });
  const horizontal = fakeCoverNode("div", "cover-container cover-container-horizontal")
    .append(fakeCoverNode("span", "cheetah-upload-wrapper", {}).append(fileInput))
    .append(horizontalImg);
  const vertical = fakeCoverNode("div", "cover-container cover-container-vertical").append(verticalImg);
  const smart = fakeCoverNode("div", "smartRecomCovers_list")
    .append(fakeCoverNode("img", "placeholder", { src: "" }))
    .append(
      fakeCoverNode("img", "", {
        src: "https://baijiahao.baidu.com/bjh/picproxy?param=smart1",
      })
    );
  const wrap = fakeCoverNode("div", "coverWrap_main").append(horizontal).append(vertical).append(smart);
  return fakeCoverNode("div", "form-item-line-content-cover form-cover")
    .append(fakeCoverNode("div", "form-label"))
    .append(fakeCoverNode("div", "form-inner-wrap").append(wrap))
    .append(fakeCoverNode("div", "qualityTip_note"));
}

function createFakeBjhEnv({
  initialText = "济公J04-豆腐坊泼脏水-审看版-v1",
  hasBubble = true,
  hasEditor = true,
  execDeleteMode = "clear", // "clear" | "noop"
  execInsertMode = "replaceSelection", // "replaceSelection" | "prependStubborn" | "noop"
  keyboardClearMode = "clear", // "clear" | "noop"
  keyboardTypeMode = "append", // "append" | "noop"
  allowFocus = true,
  rewriteAfterFirstFill = "",
  afterClickToast = null, // { type: "close-circle" | "check-circle", text: "..." }
} = {}) {
  const editor = {
    tagName: "DIV",
    className: "FeEditorApp-abc123-contentEditable",
    _text: initialText,
    _selectedAll: false,
    parentElement: null,
    get textContent() {
      return this._text;
    },
    set textContent(v) {
      this._text = String(v == null ? "" : v);
    },
    get innerText() {
      return this._text;
    },
    getAttribute(k) {
      if (k === "contenteditable") return "true";
      if (k === "class") return this.className;
      return null;
    },
    scrollIntoView() {},
    focus() {
      if (allowFocus) doc.activeElement = this;
    },
    contains(n) {
      return n === this;
    },
    getBoundingClientRect() {
      return { left: 100, top: 100, width: 500, height: 120 };
    },
  };

  const counterNode = {
    tagName: "SPAN",
    get textContent() {
      return `${Array.from(editor._text).length}/50`;
    },
  };

  const editorWrap = {
    tagName: "DIV",
    parentElement: null,
    get textContent() {
      return `${editor.textContent} ${counterNode.textContent}`;
    },
    querySelectorAll(sel) {
      if (sel.includes("span")) return [counterNode];
      return [];
    },
  };
  editor.parentElement = editorWrap;

  let bubbleVisible = hasBubble;
  let bubbleCloseClicks = 0;
  const bubbleCloseBtn = {
    tagName: "SPAN",
    textContent: "×",
    isConnected: true,
    getAttribute(k) {
      if (k === "aria-label") return "close";
      return null;
    },
    getBoundingClientRect() {
      return bubbleVisible
        ? { left: 400, top: 120, width: 16, height: 16 }
        : { left: 0, top: 0, width: 0, height: 0 };
    },
    click() {
      bubbleCloseClicks += 1;
      bubbleVisible = false;
    },
  };
  const bubbleEl = {
    tagName: "DIV",
    textContent: "新增智能文案，上传视频，AI为您生成优质文案，快来试试吧！ ×",
    isConnected: true,
    parentElement: null,
    getBoundingClientRect() {
      return bubbleVisible
        ? { left: 120, top: 110, width: 320, height: 40 }
        : { left: 0, top: 0, width: 0, height: 0 };
    },
    querySelectorAll(sel) {
      if (!bubbleVisible) return [];
      if (sel.includes("aria-label=\"close\"") || sel.includes("span")) {
        return [bubbleCloseBtn];
      }
      return [];
    },
  };

  const publishBtn = {
    tagName: "BUTTON",
    textContent: "发布",
    disabled: false,
    className: "cheetah-btn-primary cheetah-btn-solid",
    getAttribute(k) {
      if (k === "data-testid") return "publish-btn";
      return null;
    },
    hasAttribute() {
      return false;
    },
    getBoundingClientRect() {
      return { left: 700, top: 600, width: 88, height: 36 };
    },
  };

  let clickedOnce = false;
  const toastEl = {
    get innerText() {
      return afterClickToast ? afterClickToast.text : "";
    },
    get textContent() {
      return this.innerText;
    },
    querySelector(sel) {
      if (!afterClickToast) return null;
      if (sel.includes('role="img"')) {
        return {
          getAttribute: (k) => (k === "aria-label" ? afterClickToast.type : null),
        };
      }
      return null;
    },
  };

  let currentRange = null;
  const selection = {
    ranges: [],
    removeAllRanges() {
      this.ranges = [];
      editor._selectedAll = false;
    },
    addRange(r) {
      this.ranges = [r];
      if (r && r._node === editor) {
        editor._selectedAll = true;
      }
    },
  };

  const execCommands = [];
  // 封面区是 .form-cover，不是视频缩略图。没给封面时会点智能推荐第 1 张，
  // 再要求第 1 个 cover-container 里已有非 placeholder 的图。
  const formCover = buildFakeBjhFormCover();
  const doc = {
    activeElement: null,
    body: { textContent: "", innerText: "" },
    createRange() {
      currentRange = {
        _node: null,
        selectNodeContents(node) {
          this._node = node;
        },
      };
      return currentRange;
    },
    execCommand(cmd, _ui, val) {
      execCommands.push({ cmd, val, selectedAll: editor._selectedAll });
      if (cmd === "delete") {
        if (execDeleteMode === "clear" && editor._selectedAll) {
          editor._text = "";
          editor._selectedAll = false;
          return true;
        }
        return false;
      }
      if (cmd === "insertText") {
        if (execInsertMode === "replaceSelection") {
          if (editor._selectedAll) {
            editor._text = String(val || "");
            editor._selectedAll = false;
          } else {
            editor._text = String(val || "") + editor._text;
          }
          return true;
        }
        if (execInsertMode === "prependStubborn") {
          // 模拟老事故：清空无效，新内容被插到旧内容前面
          editor._text = String(val || "") + editor._text;
          return true;
        }
        return false;
      }
      return false;
    },
    querySelector(sel) {
      if (sel.includes("contentEditable") || sel.includes("FeEditorApp")) {
        return hasEditor ? editor : null;
      }
      if (sel === 'button[data-testid="publish-btn"]') return publishBtn;
      if (sel === "#new-operator-content .op-list-right") {
        return {
          querySelector: (s) => (s.includes("publish-btn") ? publishBtn : null),
          querySelectorAll: (s) => (s === "button" ? [publishBtn] : []),
        };
      }
      if (sel === ".cheetah-message.cheetah-message-top") {
        return clickedOnce && afterClickToast ? toastEl : null;
      }
      if (sel === ".form-cover") return formCover;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes("popover") || sel.includes("tooltip")) {
        return bubbleVisible ? [bubbleEl] : [];
      }
      if (sel === '[contenteditable="true"]') return hasEditor ? [editor] : [];
      if (sel === "button") return [publishBtn];
      return [];
    },
  };

  const fakeWin = {
    getSelection: () => selection,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };

  const keyEvents = [];
  let modHeld = false;
  let allSelectedByKey = false;
  let mouseClicks = 0;
  let uploadCalls = 0;
  let fillCount = 0;

  const page = {
    url: () => "https://baijiahao.baidu.com/builder/rc/edit?type=videoV2",
    async evaluate(fn, ...args) {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevStyle = global.getComputedStyle;
      global.document = doc;
      global.window = fakeWin;
      global.getComputedStyle = fakeWin.getComputedStyle;
      try {
        if (typeof fn === "string") {
          // eslint-disable-next-line no-eval
          return eval(fn);
        }
        return fn(...args);
      } finally {
        if (prevDoc === undefined) delete global.document;
        else global.document = prevDoc;
        if (prevWin === undefined) delete global.window;
        else global.window = prevWin;
        if (prevStyle === undefined) delete global.getComputedStyle;
        else global.getComputedStyle = prevStyle;
      }
    },
    async waitForTimeout() {},
    async waitForSelector(sel, opts = {}) {
      if (sel.includes('input[type="file"]')) return {};
      if (sel.includes("请选择创作声明")) throw new Error("skip statement in unit test");
      if (sel.includes("contentEditable") || sel.includes("FeEditorApp")) {
        if (!hasEditor) throw new Error("no editor");
        return editor;
      }
      if (sel === ".cheetah-message.cheetah-message-top") {
        if (opts.hidden) return null;
        if (opts.visible) {
          if (clickedOnce && afterClickToast) return toastEl;
          throw new Error("no toast");
        }
      }
      return {};
    },
    async $$(sel) {
      if (sel.includes('input[type="file"]')) {
        return [
          {
            uploadFile: async () => {
              uploadCalls += 1;
            },
          },
        ];
      }
      return [];
    },
    async $(sel) {
      if (sel === ".op-list.op-list-wrap-videoV2") {
        // 模拟上传解析完成后页面把文件名回填进作品描述（检验终检重写能力）
        if (rewriteAfterFirstFill && fillCount === 0) {
          fillCount += 1;
          editor._text = rewriteAfterFirstFill;
        }
        return {
          boundingBox: async () => ({ x: 100, y: 500, width: 800, height: 60 }),
        };
      }
      if (sel.includes("contentEditable") || sel.includes("FeEditorApp")) {
        return hasEditor ? editor : null;
      }
      return null;
    },
    keyboard: {
      async down(k) {
        keyEvents.push(`down:${k}`);
        if (k === "Control" || k === "Meta") modHeld = true;
      },
      async up(k) {
        keyEvents.push(`up:${k}`);
        if (k === "Control" || k === "Meta") modHeld = false;
      },
      async press(k) {
        keyEvents.push(`press:${k}`);
        if (k === "KeyA" && modHeld && doc.activeElement === editor) {
          allSelectedByKey = true;
        }
        if (k === "Backspace" && allSelectedByKey && keyboardClearMode === "clear") {
          editor._text = "";
          allSelectedByKey = false;
        }
      },
      async type(txt) {
        keyEvents.push(`type:${txt}`);
        if (keyboardTypeMode === "append") {
          editor._text += txt;
        }
      },
    },
    mouse: {
      async click() {
        mouseClicks += 1;
        clickedOnce = true;
      },
    },
  };

  return {
    page,
    editor,
    doc,
    execCommands,
    keyEvents,
    get bubbleCloseClicks() {
      return bubbleCloseClicks;
    },
    get bubbleVisible() {
      return bubbleVisible;
    },
    get mouseClicks() {
      return mouseClicks;
    },
    get uploadCalls() {
      return uploadCalls;
    },
  };
}

async function testBjhDomClearWriteAndNoRetry() {
  const {
    dismissBjhSmartCopyBubble,
    fillBjhDescription,
    ensureBjhDescription,
    isBjhNoRetryError,
  } = bjhMod;
  const bjhHandler = bjhMod.default;

  // 3a. 正常清空预填文件名 + 关闭蓝色智能文案气泡 + 诊断日志打印前后 textContent 与计数器
  {
    const env = createFakeBjhEnv({
      initialText: "济公J04-豆腐坊泼脏水-审看版-v1",
      hasBubble: true,
    });
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(" "));
    try {
      const res = await fillBjhDescription(
        env.page,
        "济公断豆腐坊泼脏水，黑心掌柜当众被拆穿 #济公"
      );
      assert.strictEqual(res.ok, true);
      assert.strictEqual(
        res.text,
        "济公断豆腐坊泼脏水，黑心掌柜当众被拆穿 #济公"
      );
      assert.strictEqual(env.bubbleCloseClicks, 1, "应先点 × 关闭智能文案气泡");
      assert.strictEqual(env.bubbleVisible, false);
      assert.strictEqual(
        env.editor.textContent,
        "济公断豆腐坊泼脏水，黑心掌柜当众被拆穿 #济公"
      );
      assert.ok(
        env.execCommands.some((c) => c.cmd === "delete" && c.selectedAll),
        "应使用 Range selectNodeContents 后 execCommand('delete')"
      );
      assert.ok(
        env.execCommands.some((c) => c.cmd === "insertText"),
        "应使用 execCommand('insertText') 覆盖写入"
      );
      assert.ok(
        logs.some((l) => l.includes("写入前") && l.includes("济公J04-豆腐坊泼脏水-审看版-v1") && l.includes("19/50")),
        "应输出写入前 textContent 与计数器诊断日志"
      );
      assert.ok(
        logs.some((l) => l.includes("写入后") && l.includes("济公断豆腐坊泼脏水，黑心掌柜当众被拆穿 #济公") && l.includes("23/50")),
        "应输出写入后 textContent 与计数器诊断日志"
      );
    } finally {
      console.log = origLog;
    }

    // 无气泡时调用 dismissBjhSmartCopyBubble 应跳过不报错
    const skipRes = await dismissBjhSmartCopyBubble(env.page);
    assert.strictEqual(skipRes.found, false);
    assert.strictEqual(skipRes.closed, false);
  }

  // 3b. delete 失效时，仅当焦点确认在编辑器内才补发 Ctrl/Cmd+A + Backspace，随后成功写入
  {
    const env = createFakeBjhEnv({
      initialText: "济公J04-豆腐坊泼脏水-审看版-v1",
      hasBubble: false,
      execDeleteMode: "noop",
      execInsertMode: "noop",
      keyboardClearMode: "clear",
      keyboardTypeMode: "append",
      allowFocus: true,
    });
    const res = await fillBjhDescription(env.page, "济公断豆腐坊泼脏水");
    assert.strictEqual(res.ok, true);
    assert.strictEqual(env.editor.textContent, "济公断豆腐坊泼脏水");
    assert.ok(env.keyEvents.includes("press:KeyA"), "焦点在编辑器内时应补发全选");
    assert.ok(env.keyEvents.includes("press:Backspace"), "焦点在编辑器内时应补发 Backspace");
  }

  // 3c. delete 失效且焦点不在编辑器内 → 绝不盲发 Ctrl/Cmd+A，也不允许 keyboard.type 叠加到旧文本上
  {
    const env = createFakeBjhEnv({
      initialText: "济公J04-豆腐坊泼脏水-审看版-v1",
      hasBubble: false,
      execDeleteMode: "noop",
      execInsertMode: "noop",
      allowFocus: false,
    });
    let caught = null;
    try {
      await fillBjhDescription(env.page, "济公断豆腐坊泼脏水", { maxAttempts: 3 });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, "写入失败必须抛错中止");
    assert.strictEqual(isBjhNoRetryError(caught), true, "应标记为不可重试的确定性失败");
    assert.strictEqual(caught.noRetry, true);
    assert.strictEqual(caught.bjhDeterministic, true);
    assert.ok(!env.keyEvents.includes("press:KeyA"), "焦点不在编辑器内时绝不能发 Ctrl/Cmd+A");
    assert.ok(!env.keyEvents.some((k) => k.startsWith("type:")), "编辑器非空时绝不能 keyboard.type 追加");
  }

  // 3d. 顽固叠加（模拟真机 2026-11-25 标题×3+文件名故障）→ 最多 3 次后抛确定性失败（noRetry=true）
  {
    const env = createFakeBjhEnv({
      initialText: "济公J04-豆腐坊泼脏水-审看版-v1",
      hasBubble: false,
      execDeleteMode: "noop",
      execInsertMode: "prependStubborn",
      keyboardClearMode: "noop",
      allowFocus: true,
    });
    let caught = null;
    try {
      await fillBjhDescription(env.page, "济公断豆腐坊泼脏水", { maxAttempts: 3 });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, "重复叠加+文件名残留必须判失败并中止");
    assert.strictEqual(caught.noRetry, true);
    assert.strictEqual(caught.bjhDeterministic, true);
    assert.strictEqual(
      env.execCommands.filter((c) => c.cmd === "insertText").length,
      3,
      "最多尝试清空重写 3 次"
    );
    assert.ok(caught.message.includes("确定性失败"), caught.message);
  }

  // 3e. ensureBjhDescription 终检：页面异步回填文件名后走清空重写，绝不追加叠加
  {
    const env = createFakeBjhEnv({
      initialText: "济公J04-豆腐坊泼脏水-审看版-v1",
      hasBubble: false,
    });
    const res = await ensureBjhDescription(env.page, "济公断豆腐坊泼脏水，百姓拍手叫好");
    assert.strictEqual(res.ok, true);
    assert.strictEqual(env.editor.textContent, "济公断豆腐坊泼脏水，百姓拍手叫好");
    assert.ok(!env.editor.textContent.includes("审看版"));
  }

  // 3f. 完整 bjh handler：描述写入/校验确定性失败 → 不点发布，replyPublishFailure 携带 noRetry:true，外层不再 5 次重试
  {
    const env = createFakeBjhEnv({
      initialText: "济公J04-豆腐坊泼脏水-审看版-v1",
      hasBubble: true,
      execDeleteMode: "noop",
      execInsertMode: "prependStubborn",
      keyboardClearMode: "noop",
      allowFocus: true,
    });
    const replies = [];
    const fakeTransport = {
      reply(channel, payload) {
        replies.push({ channel, payload });
        // 模拟 puppeteerFile.js createAttemptTransport：status:false 抛带 _mmUploadFailurePayload 的异常
        if (channel === "puppeteerFile-done" && payload && payload.status === false) {
          const e = new Error(payload.message || "平台上传失败");
          e._mmUploadFailurePayload = payload;
          throw e;
        }
      },
    };

    let outerErr = null;
    try {
      await bjhHandler(
        env.page,
        {
          pt: "百家号",
          filePath: "/tmp/济公J04-豆腐坊泼脏水-审看版-v1.mp4",
          data: {
            title: "济公断豆腐坊泼脏水",
            description: "黑心掌柜往豆腐缸泼脏水，济公当众拆穿",
            tags: ["济公"],
          },
        },
        null,
        fakeTransport
      );
    } catch (e) {
      outerErr = e;
    }

    assert.strictEqual(env.mouseClicks, 0, "描述校验失败必须中止，绝不能点发布");
    assert.ok(outerErr && outerErr._mmUploadFailurePayload, "应通过 replyPublishFailure 上报给外层");
    const failurePayload = outerErr._mmUploadFailurePayload;
    assert.strictEqual(failurePayload.status, false);
    assert.strictEqual(
      failurePayload.noRetry,
      true,
      "描述写入/校验失败必须标记 noRetry:true，阻止外层 5 次重复上传"
    );
    assert.strictEqual(env.uploadCalls, 1, "只执行 1 次上传，不重复上传");
    assert.ok(replies.some((r) => r.channel === "puppeteerFile-done" && r.payload.noRetry === true));
  }

  // 3g. 完整 bjh handler：点击发布前页面异步把文件名写回 → 终检清空覆盖后成功点发布；
  //     若点击发布后页面弹 close-circle 失败提示 → bjhClickDispatched 仍保持 noRetry:true
  {
    const env = createFakeBjhEnv({
      initialText: "济公J04-豆腐坊泼脏水-审看版-v1",
      hasBubble: true,
      rewriteAfterFirstFill: "济公J04-豆腐坊泼脏水-审看版-v1",
      afterClickToast: { type: "close-circle", text: "系统繁忙请稍后" },
    });
    let outerErr = null;
    try {
      await bjhHandler(
        env.page,
        {
          pt: "百家号",
          filePath: "/tmp/济公J04-豆腐坊泼脏水-审看版-v1.mp4",
          data: {
            title: "济公断豆腐坊泼脏水",
            description: "黑心掌柜当众被拆穿",
            tags: ["济公"],
          },
        },
        null,
        {
          reply(channel, payload) {
            if (channel === "puppeteerFile-done" && payload && payload.status === false) {
              const e = new Error(payload.message || "失败");
              e._mmUploadFailurePayload = payload;
              throw e;
            }
          },
        }
      );
    } catch (e) {
      outerErr = e;
    }
    assert.strictEqual(
      env.editor.textContent,
      "济公断豆腐坊泼脏水，黑心掌柜当众被拆穿 #济公#",
      "终检应彻底覆盖异步回填的文件名"
    );
    assert.strictEqual(env.mouseClicks, 1, "终检通过后仅点击发布一次");
    assert.ok(outerErr && outerErr._mmUploadFailurePayload);
    assert.strictEqual(
      outerErr._mmUploadFailurePayload.noRetry,
      true,
      "派发过发布点击后的任何失败仍必须带 noRetry:true"
    );
  }

  console.log("✓ 3. 百家号气泡关闭、DOM Range 清空写入、终检、诊断日志与确定性失败 noRetry 通过");
}

/* ------------------------------------------------------------------ *
 * 4. S17 返修第 3 轮：四入口一致（CLI 目录批量 / 单条 CLI / HTTP / GUI）
 *    + 7 天查重拦截（带百家号简介覆盖 / 标题空 / 短标题 / 分平台标题覆盖 / 无映射回归）
 * ------------------------------------------------------------------ */
async function testS17Round3FourEntriesAndDedupe() {
  const publishDedupe = require(path.join(root, "src/shared/publishDedupe.js"));
  const textSanitize = bundle("src/shared/textSanitize.js", "textSanitize.cjs");
  const videoLink = bundle("src/shared/videoLink.js", "videoLink.cjs");
  const accountIdentity = bundle("src/shared/accountIdentity.js", "accountIdentity.cjs");

  const STEM = "济公J04-豆腐坊泼脏水-审看版-v1";
  const DESC_25 = "这场戏的看点是掌柜往豆腐缸里泼脏水，济公当众拆穿。";
  const DESC_57 =
    "这场戏的看点是掌柜往豆腐缸里泼脏水，济公当众拆穿。街坊邻居全都围过来拍手叫好，黑心掌柜灰溜溜低头认错，再不敢作恶。";
  const TAG = "民间故事";
  const SHORT_TITLE = "济公断案";
  const EXPECT_25 = `${DESC_25} #${TAG}#`;
  const EXPECT_57 = applyPlatformPublishRules("百家号", {
    title: "",
    descByPlatform: { bjh: DESC_57 },
    tags: [TAG],
  }).combinedDescription;
  const EXPECT_NO_MAP = `${SHORT_TITLE}，${DESC_25} #${TAG}#`;

  assert.strictEqual(countBjhChars(DESC_25), 25, "25 字样例字数须精确为 25");
  assert.strictEqual(countBjhChars(DESC_57), 57, "57 字样例字数须精确为 57");
  assert.strictEqual(countBjhChars(EXPECT_25), 31);
  assert.ok(countBjhChars(EXPECT_57) <= 50, `57 字截断后不计空格应 <= 50，实际=${countBjhChars(EXPECT_57)}`);
  assert.ok(EXPECT_57.endsWith(` #${TAG}#`), `57 字截断后应优先保留话题 #${TAG}#，实际=${EXPECT_57}`);
  assert.ok(!EXPECT_57.includes(STEM), "57 字结果绝不含文件名");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-s17-r3-"));
  const videoDir = path.join(tmpDir, "videos");
  fs.mkdirSync(videoDir, { recursive: true });
  const videoFile = path.join(videoDir, `${STEM}.mp4`);
  fs.writeFileSync(videoFile, "fake-video-content");

  // 共享内存 pushData（模拟真实 changeData 按日期分组存储）+ 捕获每次提交给上传器的 taskPayload
  let idSeq = 1;
  const state = {
    pushDataByDate: {},
    capturedTasks: [],
    reset() {
      this.pushDataByDate = {};
      this.capturedTasks = [];
      idSeq = 1;
    },
    allRecords() {
      const out = [];
      for (const d of Object.keys(this.pushDataByDate)) {
        for (const rec of this.pushDataByDate[d]) out.push(rec);
      }
      return out;
    },
    changeData({ fileName, type, item }) {
      if (fileName === "pushData") {
        if (type === "get") {
          const copy = {};
          for (const d of Object.keys(this.pushDataByDate)) {
            copy[d] = this.pushDataByDate[d].map((r) => ({ ...r }));
          }
          return { success: true, data: copy };
        }
        if (type === "add") {
          const date = (item && item.date) || new Date().toISOString().slice(0, 10);
          if (!this.pushDataByDate[date]) this.pushDataByDate[date] = [];
          const rec = { ...item, date, id: item && item.id != null ? item.id : `rec-${idSeq++}` };
          this.pushDataByDate[date].push(rec);
          return { success: true, data: this.pushDataByDate[date].map((r) => ({ ...r })) };
        }
        if (type === "update") {
          const date = item && item.date;
          const list = (date && this.pushDataByDate[date]) || [];
          const idx = list.findIndex((r) => String(r.id) === String(item.id));
          if (idx >= 0) {
            list[idx] = { ...list[idx], ...item };
          }
          return { success: true, data: list.map((r) => ({ ...r })) };
        }
      }
      return { success: true, data: {} };
    },
  };
  global.__MM_S17_R3_STATE__ = state;

  const utilsStub = path.join(tmpDir, "utilsStub.js");
  const pupStub = path.join(tmpDir, "pupStub.js");
  const guardStub = path.join(tmpDir, "guardStub.js");
  const alertStub = path.join(tmpDir, "alertStub.js");

  fs.writeFileSync(
    utilsStub,
    `module.exports = {
      changeData: (req) => global.__MM_S17_R3_STATE__.changeData(req),
    };`
  );
  fs.writeFileSync(
    pupStub,
    `export function registerPublishDedupeBypass() {}
     export function runPuppeteerTask(payload, transport, onFinish) {
       global.__MM_S17_R3_STATE__.capturedTasks.push(payload);
       setImmediate(() => {
         transport.reply("puppeteerFile-done", {
           taskId: payload.taskId,
           status: true,
           message: "上传成功",
         });
         if (typeof onFinish === "function") onFinish();
       });
     }`
  );
  fs.writeFileSync(guardStub, `module.exports = { isTrustedLocalRequest: () => true };`);
  fs.writeFileSync(alertStub, `module.exports = { handleAccountCollectOutcome: () => ({ ok: true }) };`);

  const cliBundle = path.join(tmpDir, "cliIndex.cjs");
  const routesBundle = path.join(tmpDir, "routesIndex.cjs");
  const publishVideoBundle = path.join(tmpDir, "publishVideoS17R3.cjs");

  await build({
    entryPoints: [path.join(root, "src/main/services/publishVideo.js")],
    outfile: publishVideoBundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: [
      "electron",
      "puppeteer-core",
      "puppeteer-extra",
      "puppeteer-extra-plugin-stealth",
      "puppeteer-in-electron",
    ],
    plugins: [
      {
        name: "stub-pv-s17-r3",
        setup(b) {
          b.onResolve({ filter: /server\/utils(\.js)?$/ }, () => ({ path: utilsStub }));
          b.onResolve({ filter: /puppeteerFile(\.js)?$/ }, () => ({ path: pupStub }));
        },
      },
    ],
  });

  await build({
    entryPoints: [path.join(root, "src/main/cli/index.js")],
    outfile: cliBundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: [
      "electron",
      "xlsx",
      "puppeteer-core",
      "puppeteer-extra",
      "puppeteer-extra-plugin-stealth",
      "puppeteer-in-electron",
    ],
    plugins: [
      {
        name: "stub-cli-s17-r3",
        setup(b) {
          b.onResolve({ filter: /server\/utils(\.js)?$/ }, () => ({ path: utilsStub }));
          b.onResolve({ filter: /(?:^|\/)puppeteerFile(\.js)?$/ }, () => ({ path: pupStub }));
        },
      },
    ],
  });

  await build({
    entryPoints: [path.join(root, "src/main/server/routes/index.js")],
    outfile: routesBundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: [
      "electron",
      "express",
      "puppeteer-core",
      "puppeteer-extra",
      "puppeteer-extra-plugin-stealth",
      "puppeteer-in-electron",
    ],
    plugins: [
      {
        name: "stub-routes-s17-r3",
        setup(b) {
          b.onResolve({ filter: /^\.\.\/utils$/ }, () => ({ path: utilsStub }));
          b.onResolve({ filter: /server\/utils(\.js)?$/ }, () => ({ path: utilsStub }));
          b.onResolve({ filter: /^\.\.\/requestGuard$/ }, () => ({ path: guardStub }));
          b.onResolve({ filter: /(?:^|\/)puppeteerFile(\.js)?$/ }, () => ({ path: pupStub }));
          b.onResolve({ filter: /services\/dataStats\/collectAlert\.js$/ }, () => ({ path: alertStub }));
        },
      },
    ],
  });

  const expressMod = require("express");
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "express") return expressMod;
    if (request === "xlsx") return xlsx;
    if (request === "puppeteer-extra") {
      return { addExtra: () => ({ use: () => {}, connect: () => {} }) };
    }
    if (request === "puppeteer-extra-plugin-stealth") {
      return () => ({});
    }
    if (request.startsWith("puppeteer")) {
      return { use: () => {}, connect: () => {} };
    }
    if (request === "electron") {
      return {
        ipcMain: { on: () => {}, handle: () => {} },
        app: {
          getPath: () => tmpDir,
          getVersion: () => "0.14.9-test",
          on: () => {},
          once: () => {},
          commandLine: { getSwitchValue: () => "" },
        },
        BrowserWindow: function () {},
        dialog: {},
      };
    }
    return origLoad.apply(this, arguments);
  };

  function writeXlsx(fileName, rows) {
    const p = path.join(tmpDir, fileName);
    const wb = xlsx.utils.book_new();
    const ws = xlsx.utils.json_to_sheet(rows);
    xlsx.utils.book_append_sheet(wb, ws, "Sheet1");
    xlsx.writeFile(wb, p);
    return p;
  }

  // 读取 bjh.js 真正写入页面的作品描述文本（与 bjh.js:883-884 同口径）
  function extractBjhPageDesc(taskData) {
    const text = videoMetadata.buildPlatformVideoTextDetailed("百家号", taskData || {});
    return text.description || text.ksFillText || text.title || "";
  }

  // 构建 GUI LocalVideoPublish.vue 组件实例用于测试 GUI 单条 & 目录批量
  function createGuiComponentState() {
    const lvpSrc = fs.readFileSync(
      path.join(root, "src/renderer/components/LocalVideoPublish.vue"),
      "utf8"
    );
    const sfc = compiler.parseComponent(lvpSrc);
    const importedNames = [
      ...sfc.script.content.matchAll(
        /^import\s+([\s\S]*?)\s+from\s+["'][^"']+["'];/gm
      ),
    ].flatMap((m) =>
      m[1]
        .replace(/[{}]/g, "")
        .split(",")
        .map((x) => x.trim().split(/\s+as\s+/).pop())
        .filter(Boolean)
    );
    const stubs = Object.fromEntries(importedNames.map((n) => [n, () => {}]));
    const ctx = vm.createContext({
      ...stubs,
      ...videoLink,
      ...videoMetadata,
      ...platformRules,
      ...accountIdentity,
      ...textSanitize,
    });
    const script = sfc.script.content
      .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, "")
      .replace("export default", "globalThis.component =");
    vm.runInContext(script, ctx);
    const comp = ctx.component;
    const guiState = {
      ...comp.data(),
      $set: (o, k, v) => {
        o[k] = v;
      },
      $delete: (o, k) => {
        delete o[k];
      },
      $message: { warning: () => {}, error: () => {}, info: () => {}, success: () => {} },
      $nextTick: () => {},
    };
    for (const [k, fn] of Object.entries(comp.methods)) {
      guiState[k] = fn.bind(guiState);
    }
    guiState.getPlatformStatement = () => "none";
    guiState.loadPublishThrottleDefaults = async () => "none";
    return guiState;
  }

  try {
    const cliMod = require(cliBundle);
    const publishVideoMod = require(publishVideoBundle);
    const router = require(routesBundle);
    const publishLayer = router.stack.find(
      (l) => l.route && l.route.path === "/publish" && l.route.methods.post
    );
    assert.ok(publishLayer, "HTTP 路由应包含 POST /publish");
    const httpPublishHandler = publishLayer.route.stack[0].handle;

    const runCli = async (args) => {
      const out = [];
      const err = [];
      const origLog = console.log;
      const origErr = console.error;
      console.log = (...a) => out.push(a.join(" "));
      console.error = (...a) => err.push(a.join(" "));
      try {
        const code = await cliMod.runCliMain(["node", ".", "cli", "publish", ...args]);
        return { code, out, err };
      } finally {
        console.log = origLog;
        console.error = origErr;
      }
    };

    const runHttp = async (body) => {
      let statusCode = 200;
      let payload = null;
      const req = { method: "POST", body, headers: { origin: "http://localhost:30088" } };
      const res = {
        status(c) {
          statusCode = c;
          return this;
        },
        json(obj) {
          payload = obj;
          return this;
        },
      };
      await httpPublishHandler(req, res);
      return { statusCode, payload };
    };

    // 4a. Grok 实测 4 组样例 × 4 个入口（CLI 目录批量 / 单条 CLI / HTTP / GUI）逐一比对
    const scenarios = [
      {
        name: "标题空 + 25字百家号简介 + 话题民间故事",
        title: "",
        description: "",
        bjhDesc: DESC_25,
        tags: TAG,
        expectDesc: EXPECT_25,
        expectDedupeTitle: STEM,
        mustExcludeFilename: true,
      },
      {
        name: "标题空 + 57字百家号简介 + 话题民间故事",
        title: "",
        description: "",
        bjhDesc: DESC_57,
        tags: TAG,
        expectDesc: EXPECT_57,
        expectDedupeTitle: STEM,
        mustExcludeFilename: true,
      },
      {
        name: "短标题济公断案 + 25字百家号简介 + 话题民间故事",
        title: SHORT_TITLE,
        description: "",
        bjhDesc: DESC_25,
        tags: TAG,
        expectDesc: EXPECT_25,
        expectDedupeTitle: SHORT_TITLE,
        mustExcludeFilename: true,
      },
      {
        name: "短标题济公断案 + 57字百家号简介 + 话题民间故事",
        title: SHORT_TITLE,
        description: "",
        bjhDesc: DESC_57,
        tags: TAG,
        expectDesc: EXPECT_57,
        expectDedupeTitle: SHORT_TITLE,
        mustExcludeFilename: true,
      },
      {
        name: "未给映射回归：短标题济公断案 + 通用简介25字 + 话题民间故事",
        title: SHORT_TITLE,
        description: DESC_25,
        bjhDesc: "",
        tags: TAG,
        expectDesc: EXPECT_NO_MAP,
        expectDedupeTitle: SHORT_TITLE,
        mustExcludeFilename: false,
      },
    ];

    const guiNode = { id: "g-bjh", pt: "百家号", phone: "A组", url: "https://bjh" };

    for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
      const sc = scenarios[sIdx];
      const tagCtx = `[${sc.name}]`;
      // 单条 CLI / HTTP 的 parsePublishArgs 要求必填 --title；空标题样例同时测：
      // (a) publishVideo.runSingleFilePublish 直接空标题入参；
      // (b) 单条 CLI / HTTP 传入回退标题（文件名主干）时仍不会把文件名拼进作品描述。
      const singleReqTitle = sc.title || STEM;

      // (1) CLI 目录批量
      state.reset();
      const xlsxRow = {
        文件名: `${STEM}.mp4`,
        标题: sc.title,
        简介: sc.description,
        标签: sc.tags,
        ...(sc.bjhDesc ? { 百家号简介: sc.bjhDesc } : {}),
      };
      const cfgPath = writeXlsx(`batch-${sIdx}.xlsx`, [xlsxRow]);
      const cliDirRes = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "--dir",
        videoDir,
        "--config",
        cfgPath,
        "--no-throttle",
      ]);
      assert.strictEqual(cliDirRes.code, 0, `${tagCtx} CLI 目录批量应成功，err=${cliDirRes.err.join(";")}`);
      assert.strictEqual(state.capturedTasks.length, 1);
      const cliDirWantDesc = extractBjhPageDesc(state.capturedTasks[0].data);
      const cliDirRec = state.allRecords()[0];
      assert.strictEqual(cliDirWantDesc, sc.expectDesc, `${tagCtx} CLI 目录批量写入文本不符`);
      assert.strictEqual(
        publishDedupe.extractCandidateTitle(cliDirRec),
        sc.expectDedupeTitle,
        `${tagCtx} CLI 目录批量账本标题不符`
      );
      if (sc.mustExcludeFilename) {
        assert.ok(!cliDirWantDesc.includes(STEM), `${tagCtx} CLI 目录批量绝不能含文件名`);
      }

      // (2) 单条 CLI（以及空标题直调 publishVideo.runSingleFilePublish）
      if (!sc.title) {
        state.reset();
        const pvEmptyRes = await publishVideoMod.runSingleFilePublish({
          platform: "百家号",
          phone: "A组",
          partition: "persist:A组百家号",
          file: videoFile,
          title: "",
          description: sc.description,
          ...(sc.bjhDesc ? { descByPlatform: { bjh: sc.bjhDesc } } : {}),
          tags: [sc.tags],
          noThrottle: true,
        });
        assert.strictEqual(pvEmptyRes.exitCode, 0, `${tagCtx} publishVideo 空标题直调应成功`);
        assert.strictEqual(state.capturedTasks.length, 1);
        const pvEmptyWantDesc = extractBjhPageDesc(state.capturedTasks[0].data);
        const pvEmptyRec = state.allRecords()[0];
        assert.strictEqual(pvEmptyWantDesc, sc.expectDesc, `${tagCtx} publishVideo 空标题写入文本不符`);
        assert.strictEqual(
          publishDedupe.extractCandidateTitle(pvEmptyRec),
          sc.expectDedupeTitle,
          `${tagCtx} publishVideo 空标题账本查重标题不符`
        );
        if (sc.mustExcludeFilename) {
          assert.ok(!pvEmptyWantDesc.includes(STEM));
        }
      }
      state.reset();
      const singleCliArgs = [
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile,
        "-t",
        singleReqTitle,
        "--tags",
        sc.tags,
        "--no-throttle",
      ];
      if (sc.description) singleCliArgs.push("--description", sc.description);
      if (sc.bjhDesc) {
        singleCliArgs.push("--desc-by-platform", JSON.stringify({ bjh: sc.bjhDesc }));
      }
      const cliSingleRes = await runCli(singleCliArgs);
      assert.strictEqual(cliSingleRes.code, 0, `${tagCtx} 单条 CLI 应成功，err=${cliSingleRes.err.join(";")}`);
      assert.strictEqual(state.capturedTasks.length, 1);
      const cliSingleWantDesc = extractBjhPageDesc(state.capturedTasks[0].data);
      const cliSingleRec = state.allRecords()[0];
      assert.strictEqual(cliSingleWantDesc, sc.expectDesc, `${tagCtx} 单条 CLI 写入文本不符`);
      assert.strictEqual(
        publishDedupe.extractCandidateTitle(cliSingleRec),
        sc.expectDedupeTitle,
        `${tagCtx} 单条 CLI 账本标题不符`
      );
      assert.strictEqual(cliSingleRec.title, singleReqTitle, `${tagCtx} 单条 CLI 账本 title 字段不得被改写`);

      // (3) HTTP POST /publish
      state.reset();
      const httpBody = {
        platform: "bjh",
        phone: "A组",
        file: videoFile,
        title: singleReqTitle,
        tags: sc.tags,
        noThrottle: true,
        ...(sc.description ? { description: sc.description } : {}),
        ...(sc.bjhDesc ? { descByPlatform: { bjh: sc.bjhDesc } } : {}),
      };
      const httpRes = await runHttp(httpBody);
      assert.strictEqual(httpRes.statusCode, 200);
      assert.strictEqual(httpRes.payload.exitCode, 0, `${tagCtx} HTTP 应成功: ${JSON.stringify(httpRes.payload)}`);
      assert.strictEqual(state.capturedTasks.length, 1);
      const httpWantDesc = extractBjhPageDesc(state.capturedTasks[0].data);
      const httpRec = state.allRecords()[0];
      assert.strictEqual(httpWantDesc, sc.expectDesc, `${tagCtx} HTTP 写入文本不符`);
      assert.strictEqual(
        publishDedupe.extractCandidateTitle(httpRec),
        sc.expectDedupeTitle,
        `${tagCtx} HTTP 账本标题不符`
      );
      assert.strictEqual(httpRec.title, singleReqTitle, `${tagCtx} HTTP 账本 title 字段不得被改写`);

      // (4) GUI（同时验证 GUI 目录批量与 GUI 单视频构造逻辑）
      const parsedGuiRows = textSanitize.normalizeBatchXlsxRows([xlsxRow]);
      const fileRow = parsedGuiRows[0];
      const guiDirBaseTitle = textSanitize.sanitizeTitle(fileRow.title) || STEM;
      const guiDirRuled = applyPlatformPublishRules(
        "百家号",
        {
          title: guiDirBaseTitle,
          description: textSanitize.sanitizeDescription(fileRow.description),
          shortTitle: "",
          tags: textSanitize.splitAndSanitizeTags(fileRow.tags),
          titleByPlatform: fileRow.titleByPlatform || {},
          descByPlatform: fileRow.descByPlatform || {},
        },
        { log: false }
      );
      const guiDirPayloadData = {
        title: guiDirRuled.title,
        description: guiDirRuled.bodyDescription,
        shortTitle: "",
        tags: guiDirRuled.tags,
        platformRulesApplied: createAppliedRuleSnapshot(guiDirRuled),
      };
      const guiDirWantDesc = extractBjhPageDesc(guiDirPayloadData);
      assert.strictEqual(guiDirWantDesc, sc.expectDesc, `${tagCtx} GUI 目录批量写入文本不符`);
      assert.strictEqual(guiDirRuled.title, sc.expectDedupeTitle, `${tagCtx} GUI 目录批量账本标题不符`);

      const guiComp = createGuiComponentState();
      guiComp.localFilePath = videoFile;
      guiComp.form.bt1 = sc.title;
      guiComp.form.description = sc.description;
      guiComp.bqTags = [sc.tags];
      const guiBaseVideo = guiComp.buildVideoPayload();
      if (sc.bjhDesc) {
        guiBaseVideo.data.descByPlatform = { 百家号: sc.bjhDesc };
      }
      const guiSinglePayload = guiComp.buildPlatformVideoPayload(guiNode, guiBaseVideo);
      const guiSingleWantDesc = extractBjhPageDesc(guiSinglePayload.data);
      const guiSinglePreviewTitle =
        (guiComp.resolvePlatformRulePayload("百家号", guiBaseVideo.data, { log: false }) || {}).title ||
        guiBaseVideo.data.title ||
        guiBaseVideo.bookName;
      assert.strictEqual(guiSingleWantDesc, sc.expectDesc, `${tagCtx} GUI 单条写入文本不符`);
      assert.strictEqual(guiSinglePreviewTitle, sc.expectDedupeTitle, `${tagCtx} GUI 单条查重标题不符`);

      // 四入口完全一致校验
      assert.strictEqual(cliDirWantDesc, cliSingleWantDesc, `${tagCtx} CLI 目录批量与单条 CLI 不一致`);
      assert.strictEqual(cliSingleWantDesc, httpWantDesc, `${tagCtx} 单条 CLI 与 HTTP 不一致`);
      assert.strictEqual(httpWantDesc, guiDirWantDesc, `${tagCtx} HTTP 与 GUI 目录批量不一致`);
      assert.strictEqual(guiDirWantDesc, guiSingleWantDesc, `${tagCtx} GUI 目录批量与 GUI 单条不一致`);
      if (sc.mustExcludeFilename) {
        assert.ok(!cliSingleWantDesc.includes(STEM));
        assert.ok(!httpWantDesc.includes(STEM));
        assert.ok(!guiDirWantDesc.includes(STEM));
        assert.ok(!guiSingleWantDesc.includes(STEM));
      }
    }

    // 4b. 7 天查重端到端验证：带百家号简介覆盖的内容，第一次发布后 7 天内第二次 CLI / HTTP 必须被查重拦下
    {
      // (1) 短标题「济公断案」+ 25 字百家号简介：CLI 第一次成功 → 第二次 CLI 与 HTTP 均返回 duplicate / exitCode 6
      state.reset();
      const firstCli = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile,
        "-t",
        SHORT_TITLE,
        "--desc-by-platform",
        JSON.stringify({ bjh: DESC_25 }),
        "--tags",
        TAG,
        "--no-throttle",
      ]);
      assert.strictEqual(firstCli.code, 0, "首次带百家号简介覆盖 CLI 发布应成功");
      assert.strictEqual(state.capturedTasks.length, 1);
      assert.strictEqual(state.allRecords().length, 1);
      assert.strictEqual(state.allRecords()[0].title, SHORT_TITLE, "账本标题必须保持「济公断案」");
      assert.strictEqual(state.allRecords()[0].publishStatus, "success");

      // 第二次单条 CLI → 必须被 7 天查重拦截（exitCode 6，不再次触发上传）
      const secondCli = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile,
        "-t",
        SHORT_TITLE,
        "--desc-by-platform",
        JSON.stringify({ bjh: DESC_25 }),
        "--tags",
        TAG,
        "--no-throttle",
      ]);
      assert.strictEqual(secondCli.code, 6, `7 天内第二次 CLI 必须被查重拦截(exitCode 6)，实际=${secondCli.code}`);
      const secondCliJson = JSON.parse(secondCli.out[secondCli.out.length - 1]);
      assert.strictEqual(secondCliJson.status, "duplicate");
      assert.strictEqual(secondCliJson.title, SHORT_TITLE);
      assert.strictEqual(state.capturedTasks.length, 1, "查重拦截不得再次触发上传");

      // 第二次 HTTP 单平台 → 必须被 7 天查重拦截（exitCode 6）
      const secondHttpSingle = await runHttp({
        platform: "bjh",
        phone: "A组",
        file: videoFile,
        title: SHORT_TITLE,
        descByPlatform: { bjh: DESC_25 },
        tags: TAG,
        noThrottle: true,
      });
      assert.strictEqual(secondHttpSingle.payload.status, "duplicate");
      assert.strictEqual(secondHttpSingle.payload.exitCode, 6);
      assert.strictEqual(secondHttpSingle.payload.title, SHORT_TITLE);
      assert.strictEqual(state.capturedTasks.length, 1);

      // 第二次 HTTP 多平台数组 platforms:["bjh"] → 必须被 7 天查重拦截（exitCode 6）
      const secondHttpMulti = await runHttp({
        platforms: ["bjh"],
        phone: "A组",
        file: videoFile,
        title: SHORT_TITLE,
        descByPlatform: { bjh: DESC_25 },
        tags: TAG,
        noThrottle: true,
      });
      assert.strictEqual(secondHttpMulti.payload.status, "duplicate");
      assert.strictEqual(secondHttpMulti.payload.exitCode, 6);
      assert.strictEqual(state.capturedTasks.length, 1);

      // 第二次 CLI 目录批量同标题行 → 必须被 7 天查重拦截（不触发上传）
      const dupCfg = writeXlsx("dup-batch.xlsx", [
        { 文件名: `${STEM}.mp4`, 标题: SHORT_TITLE, 百家号简介: DESC_25, 标签: TAG },
      ]);
      const secondDirCli = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "--dir",
        videoDir,
        "--config",
        dupCfg,
        "--no-throttle",
      ]);
      assert.strictEqual(state.capturedTasks.length, 1, "CLI 目录批量二次发布同标题应被拦截不上传");
      assert.ok(
        secondDirCli.out.some((line) => line.includes('"status":"duplicate"')),
        `CLI 目录批量应输出 duplicate 状态: ${secondDirCli.out.join("\n")}`
      );

      // (2) 标题空（CLI 目录批量首次写入账本 title = 文件名主干）→ 第二次 CLI 目录批量 / 单条 CLI / HTTP 均拦截
      state.reset();
      const emptyTitleCfg = writeXlsx("empty-title-dup.xlsx", [
        { 文件名: `${STEM}.mp4`, 标题: "", 百家号简介: DESC_25, 标签: TAG },
      ]);
      const firstEmptyDirCli = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "--dir",
        videoDir,
        "--config",
        emptyTitleCfg,
        "--no-throttle",
      ]);
      assert.strictEqual(firstEmptyDirCli.code, 0);
      assert.strictEqual(state.capturedTasks.length, 1);
      assert.strictEqual(extractBjhPageDesc(state.capturedTasks[0].data), EXPECT_25);
      assert.strictEqual(state.allRecords()[0].title, STEM);

      const secondEmptyHttp = await runHttp({
        platform: "bjh",
        phone: "A组",
        file: videoFile,
        title: STEM,
        descByPlatform: { bjh: DESC_25 },
        tags: TAG,
        noThrottle: true,
      });
      assert.strictEqual(secondEmptyHttp.payload.status, "duplicate");
      assert.strictEqual(secondEmptyHttp.payload.exitCode, 6);
      assert.strictEqual(state.capturedTasks.length, 1);

      const secondEmptyCli = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile,
        "-t",
        STEM,
        "--desc-by-platform",
        JSON.stringify({ bjh: DESC_25 }),
        "--tags",
        TAG,
        "--no-throttle",
      ]);
      assert.strictEqual(secondEmptyCli.code, 6, "文件名回退标题场景第二次 CLI 同样应被 7 天查重拦截");
      assert.strictEqual(state.capturedTasks.length, 1);

      // (2b) 57 字超限百家号简介覆盖 + 短标题「济公断案」：HTTP 首次成功 → 第二次 CLI 与 HTTP 均拦截
      state.reset();
      const first57Http = await runHttp({
        platform: "bjh",
        phone: "A组",
        file: videoFile,
        title: SHORT_TITLE,
        descByPlatform: { bjh: DESC_57 },
        tags: TAG,
        noThrottle: true,
      });
      assert.strictEqual(first57Http.payload.exitCode, 0);
      assert.strictEqual(state.allRecords()[0].title, SHORT_TITLE);
      assert.strictEqual(extractBjhPageDesc(state.capturedTasks[0].data), EXPECT_57);

      const second57Cli = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile,
        "-t",
        SHORT_TITLE,
        "--desc-by-platform",
        JSON.stringify({ bjh: DESC_57 }),
        "--tags",
        TAG,
        "--no-throttle",
      ]);
      assert.strictEqual(second57Cli.code, 6, "57 字百家号简介覆盖二次 CLI 必须被 7 天查重拦截");
      assert.strictEqual(state.capturedTasks.length, 1);

      const second57Http = await runHttp({
        platform: "bjh",
        phone: "A组",
        file: videoFile,
        title: SHORT_TITLE,
        descByPlatform: { bjh: DESC_57 },
        tags: TAG,
        noThrottle: true,
      });
      assert.strictEqual(second57Http.payload.status, "duplicate");
      assert.strictEqual(second57Http.payload.exitCode, 6);
      assert.strictEqual(state.capturedTasks.length, 1);

      // (3) 分平台标题覆盖 > 通用标题 + 百家号简介覆盖：账本标题取分平台标题覆盖，第二次 CLI/HTTP 被拦
      state.reset();
      const firstTitleOvHttp = await runHttp({
        platform: "bjh",
        phone: "A组",
        file: videoFile,
        title: "通用标题",
        titleByPlatform: { bjh: "百家号专属账本标题" },
        descByPlatform: { bjh: DESC_25 },
        tags: TAG,
        noThrottle: true,
      });
      assert.strictEqual(firstTitleOvHttp.payload.exitCode, 0);
      assert.strictEqual(state.allRecords()[0].title, "百家号专属账本标题");
      assert.strictEqual(extractBjhPageDesc(state.capturedTasks[0].data), EXPECT_25);

      const secondTitleOvCli = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile,
        "-t",
        "通用标题",
        "--title-by-platform",
        JSON.stringify({ bjh: "百家号专属账本标题" }),
        "--desc-by-platform",
        JSON.stringify({ bjh: DESC_25 }),
        "--tags",
        TAG,
        "--no-throttle",
      ]);
      assert.strictEqual(secondTitleOvCli.code, 6, "分平台标题覆盖 + 百家号简介覆盖二次 CLI 应被拦截");
      assert.strictEqual(state.capturedTasks.length, 1);

      // (4) 未给映射时行为不变：第一次成功，第二次 CLI/HTTP 照常拦截
      state.reset();
      const firstNoMap = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile,
        "-t",
        SHORT_TITLE,
        "--description",
        DESC_25,
        "--tags",
        TAG,
        "--no-throttle",
      ]);
      assert.strictEqual(firstNoMap.code, 0);
      assert.strictEqual(state.allRecords()[0].title, SHORT_TITLE);
      assert.strictEqual(extractBjhPageDesc(state.capturedTasks[0].data), EXPECT_NO_MAP);

      const secondNoMapHttp = await runHttp({
        platform: "bjh",
        phone: "A组",
        file: videoFile,
        title: SHORT_TITLE,
        description: DESC_25,
        tags: TAG,
        noThrottle: true,
      });
      assert.strictEqual(secondNoMapHttp.payload.status, "duplicate");
      assert.strictEqual(secondNoMapHttp.payload.exitCode, 6);
      assert.strictEqual(state.capturedTasks.length, 1);
    }

    console.log(
      "✓ 4. S17 返修第 3 轮：四入口（CLI目录批量/单条CLI/HTTP/GUI）结果一致且不含文件名 + 7天查重拦截与无映射回归通过"
    );
  } finally {
    delete global.__MM_S17_R3_STATE__;
    Module._load = origLoad;
    delete require.cache[cliBundle];
    delete require.cache[routesBundle];
    delete require.cache[publishVideoBundle];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * 5. S17 返修第 4 轮：开启节流（无 --no-throttle）下定时/节流到点重建
 *    覆盖：
 *    - CLI 目录批量第 2 条（默认 4h 节流自动转定时）到点重建与第 1 条即时发布一致
 *    - 显式 --publish-at（CLI / publishVideo 空标题 / HTTP）开启节流下到点重建
 *    - GUI 定时（目录批量 submitDirBatchPublish & 单条 doSubmitBatchPublish）到点重建
 *    - Grok 4 组样例（标题空/「济公断案」 × 25/57 字百家号简介 + 话题「民间故事」）均不含文件名且查重标题不变
 *    - S17/S18 新字段（coverPathH 横封面 / aiChapters 章节 / originalStatement 原创）到点仍生效 + 完结状态回写
 *    - 旧定时记录回归（无映射/无快照/无新字段行为不变）
 *    - Grok P3：GUI 重发恢复 descByPlatform + HTTP 多平台子目标继承顶层 descByPlatform
 * ------------------------------------------------------------------ */
async function testS17Round4ThrottledScheduledRebuild() {
  const publishDedupe = require(path.join(root, "src/shared/publishDedupe.js"));
  const publishExtras = bundle("src/shared/publishExtras.js", "publishExtras-r4.cjs");
  const textSanitize = bundle("src/shared/textSanitize.js", "textSanitize-r4.cjs");
  const videoLink = bundle("src/shared/videoLink.js", "videoLink-r4.cjs");
  const accountIdentity = bundle("src/shared/accountIdentity.js", "accountIdentity-r4.cjs");
  const sharedThrottle = require(path.join(root, "src/shared/publishThrottle.js"));

  const STEM_1 = "济公J03-首条即时参照-v1";
  const STEM_2 = "济公J04-豆腐坊泼脏水-审看版-v1";
  const DESC_25 = "这场戏的看点是掌柜往豆腐缸里泼脏水，济公当众拆穿。";
  const DESC_57 =
    "这场戏的看点是掌柜往豆腐缸里泼脏水，济公当众拆穿。街坊邻居全都围过来拍手叫好，黑心掌柜灰溜溜低头认错，再不敢作恶。";
  const TAG = "民间故事";
  const SHORT_TITLE = "济公断案";
  const EXPECT_25 = `${DESC_25} #${TAG}#`;
  const EXPECT_57 = applyPlatformPublishRules("百家号", {
    title: "",
    descByPlatform: { bjh: DESC_57 },
    tags: [TAG],
  }).combinedDescription;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-s17-r4-"));
  const videoDir = path.join(tmpDir, "videos");
  fs.mkdirSync(videoDir, { recursive: true });
  const videoFile1 = path.join(videoDir, `${STEM_1}.mp4`);
  const videoFile2 = path.join(videoDir, `${STEM_2}.mp4`);
  const coverV = path.join(videoDir, "cover-v.jpg");
  const coverH = path.join(videoDir, "cover-h.jpg");
  fs.writeFileSync(videoFile1, "fake-video-1");
  fs.writeFileSync(videoFile2, "fake-video-2");
  fs.writeFileSync(coverV, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01]));
  fs.writeFileSync(coverH, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02]));

  // 开启节流（enabled: true，保留默认 百家号 4h / 抖音 6h 间隔，仅将允许时段设为全天确保测试不受执行时点影响）
  function resetThrottleStorage() {
    const settingsPath = path.join(tmpDir, "publish-throttle-settings.json");
    const ledgerPath = path.join(tmpDir, "publish-throttle-ledger.json");
    const lockPath = `${ledgerPath}.lock`;
    try {
      fs.rmSync(ledgerPath, { force: true });
      fs.rmSync(lockPath, { force: true });
    } catch (_) {}
    const defaults = sharedThrottle.createDefaultPublishThrottleSettings();
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          ...defaults,
          enabled: true,
          allowedWindow: { start: "00:00", end: "23:59" },
        },
        null,
        2
      )
    );
  }

  let idSeq = 1;
  const state = {
    pushDataByDate: {},
    capturedTasks: [],
    nextDoneExtra: null,
    reset() {
      this.pushDataByDate = {};
      this.capturedTasks = [];
      this.nextDoneExtra = null;
      idSeq = 1;
      resetThrottleStorage();
    },
    allRecords() {
      const out = [];
      for (const d of Object.keys(this.pushDataByDate)) {
        for (const rec of this.pushDataByDate[d]) out.push(rec);
      }
      return out;
    },
    changeData({ fileName, type, item }) {
      if (fileName === "pushData") {
        if (type === "get") {
          const copy = {};
          for (const d of Object.keys(this.pushDataByDate)) {
            copy[d] = this.pushDataByDate[d].map((r) => ({ ...r }));
          }
          return { success: true, data: copy };
        }
        if (type === "add") {
          const date = (item && item.date) || new Date().toISOString().slice(0, 10);
          if (!this.pushDataByDate[date]) this.pushDataByDate[date] = [];
          const rec = {
            ...item,
            date,
            id: item && item.id != null ? item.id : `r4-rec-${idSeq++}`,
          };
          this.pushDataByDate[date].push(rec);
          return {
            success: true,
            data: this.pushDataByDate[date].map((r) => ({ ...r })),
          };
        }
        if (type === "update") {
          const date = item && item.date;
          const list = (date && this.pushDataByDate[date]) || [];
          const idx = list.findIndex((r) => String(r.id) === String(item.id));
          if (idx >= 0) {
            list[idx] = { ...list[idx], ...item };
          }
          return { success: true, data: list.map((r) => ({ ...r })) };
        }
        if (type === "delete") {
          const date = item && item.date;
          const list = (date && this.pushDataByDate[date]) || [];
          const idx = list.findIndex((r) => String(r.id) === String(item.id));
          if (idx >= 0) list.splice(idx, 1);
          return { success: true, data: list.map((r) => ({ ...r })) };
        }
      }
      return { success: true, data: {} };
    },
  };
  global.__MM_S17_R4_STATE__ = state;

  const utilsStub = path.join(tmpDir, "utilsStub.js");
  const pupStub = path.join(tmpDir, "pupStub.js");
  const guardStub = path.join(tmpDir, "guardStub.js");
  const alertStub = path.join(tmpDir, "alertStub.js");

  fs.writeFileSync(
    utilsStub,
    `module.exports = {
      changeData: (req) => global.__MM_S17_R4_STATE__.changeData(req),
    };`
  );
  fs.writeFileSync(
    pupStub,
    `export function registerPublishDedupeBypass() {}
     export function runPuppeteerTask(payload, transport, onFinish) {
       global.__MM_S17_R4_STATE__.capturedTasks.push(payload);
       const extra = global.__MM_S17_R4_STATE__.nextDoneExtra || {};
       setImmediate(() => {
         transport.reply("puppeteerFile-done", {
           taskId: payload.taskId,
           status: true,
           message: "上传成功",
           ...extra,
         });
         if (typeof onFinish === "function") onFinish();
       });
     }`
  );
  fs.writeFileSync(guardStub, `module.exports = { isTrustedLocalRequest: () => true };`);
  fs.writeFileSync(alertStub, `module.exports = { handleAccountCollectOutcome: () => ({ ok: true }) };`);

  const cliBundle = path.join(tmpDir, "cliIndexR4.cjs");
  const schedBundle = path.join(tmpDir, "schedR4.cjs");
  const pvBundle = path.join(tmpDir, "pvR4.cjs");
  const routesBundle = path.join(tmpDir, "routesR4.cjs");

  const commonExternal = [
    "electron",
    "xlsx",
    "express",
    "puppeteer-core",
    "puppeteer-extra",
    "puppeteer-extra-plugin-stealth",
    "puppeteer-in-electron",
  ];
  const makeStubPlugin = (name) => ({
    name,
    setup(b) {
      b.onResolve({ filter: /^\.\.\/utils$/ }, () => ({ path: utilsStub }));
      b.onResolve({ filter: /server\/utils(\.js)?$/ }, () => ({ path: utilsStub }));
      b.onResolve({ filter: /^\.\.\/requestGuard$/ }, () => ({ path: guardStub }));
      b.onResolve({ filter: /(?:^|\/)puppeteerFile(\.js)?$/ }, () => ({ path: pupStub }));
      b.onResolve({ filter: /services\/dataStats\/collectAlert\.js$/ }, () => ({ path: alertStub }));
    },
  });

  await Promise.all([
    build({
      entryPoints: [path.join(root, "src/main/cli/index.js")],
      outfile: cliBundle,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: commonExternal,
      plugins: [makeStubPlugin("stub-cli-r4")],
    }),
    build({
      entryPoints: [path.join(root, "src/main/services/scheduledPublish.js")],
      outfile: schedBundle,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: commonExternal,
      plugins: [makeStubPlugin("stub-sched-r4")],
    }),
    build({
      entryPoints: [path.join(root, "src/main/services/publishVideo.js")],
      outfile: pvBundle,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: commonExternal,
      plugins: [makeStubPlugin("stub-pv-r4")],
    }),
    build({
      entryPoints: [path.join(root, "src/main/server/routes/index.js")],
      outfile: routesBundle,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: commonExternal,
      plugins: [makeStubPlugin("stub-routes-r4")],
    }),
  ]);

  const expressMod = require("express");
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "express") return expressMod;
    if (request === "xlsx") return xlsx;
    if (request === "puppeteer-extra") {
      return { addExtra: () => ({ use: () => {}, connect: () => {} }) };
    }
    if (request === "puppeteer-extra-plugin-stealth") return () => ({});
    if (request.startsWith("puppeteer")) return { use: () => {}, connect: () => {} };
    if (request === "electron") {
      return {
        ipcMain: { on: () => {}, handle: () => {} },
        app: {
          getPath: () => tmpDir,
          getVersion: () => "0.14.9-test",
          on: () => {},
          once: () => {},
          commandLine: { getSwitchValue: () => "" },
        },
        BrowserWindow: function () {},
        dialog: {},
      };
    }
    return origLoad.apply(this, arguments);
  };

  function writeXlsx(fileName, rows) {
    const p = path.join(tmpDir, fileName);
    const wb = xlsx.utils.book_new();
    const ws = xlsx.utils.json_to_sheet(rows);
    xlsx.utils.book_append_sheet(wb, ws, "Sheet1");
    xlsx.writeFile(wb, p);
    return p;
  }

  function extractBjhPageDesc(taskData) {
    const text = videoMetadata.buildPlatformVideoTextDetailed("百家号", taskData || {});
    return text.description || text.ksFillText || text.title || "";
  }

  async function waitForCapturedCount(schedMod, targetCount, dueAtMs) {
    schedMod.stopScheduledPublishScheduler();
    schedMod.refreshScheduledPublishScheduler(dueAtMs);
    const deadline = Date.now() + 2000;
    while (state.capturedTasks.length < targetCount && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    schedMod.stopScheduledPublishScheduler();
  }

  // 构建真实 LocalVideoPublish.vue 组件实例（可真跑 submitDirBatchPublish & doSubmitBatchPublish 定时写盘）
  function createGuiRunner(writtenScheduledRecords, immediatePayloads) {
    const lvpSrc = fs.readFileSync(
      path.join(root, "src/renderer/components/LocalVideoPublish.vue"),
      "utf8"
    );
    const sfc = compiler.parseComponent(lvpSrc);
    const importedNames = [
      ...sfc.script.content.matchAll(
        /^import\s+([\s\S]*?)\s+from\s+["'][^"']+["'];/gm
      ),
    ].flatMap((m) =>
      m[1]
        .replace(/[{}]/g, "")
        .split(",")
        .map((x) => x.trim().split(/\s+as\s+/).pop())
        .filter(Boolean)
    );
    const stubs = Object.fromEntries(importedNames.map((n) => [n, () => {}]));
    const ctx = vm.createContext({
      ...stubs,
      ...videoLink,
      ...videoMetadata,
      ...platformRules,
      ...accountIdentity,
      ...textSanitize,
      ...publishExtras,
      parsePublishAtUtc8: sharedThrottle.parsePublishAtUtc8,
      require,
      moment: () => ({ format: () => "2026-11-26" }),
      applyXhsConservativePublishOptions: (p) => p,
      isXhsPlatform: (pt) => String(pt || "").includes("小红书"),
      getXhsPlatformStaggerDelayMs: () => 0,
      resolveEffectivePublishMode: (isDraft, node) => ({
        publishMode: isDraft || (node && node.defaultPublishToDraft) ? "draft" : "publish",
        publishToDraft: Boolean(isDraft || (node && node.defaultPublishToDraft)),
      }),
      resolveCreativeStatementForPlatform: (cs) => cs || "none",
      ptConfig: {
        百家号: { useragent: "ua-bjh", listIndex: "https://bjh/list", upload: "https://bjh/upload" },
        抖音: { useragent: "ua-dy", listIndex: "https://dy/list", upload: "https://dy/upload" },
        视频号: { useragent: "ua-sph", listIndex: "https://sph/list", upload: "https://sph/upload" },
        小红书: { useragent: "ua-xhs", listIndex: "https://xhs/list", upload: "https://xhs/upload" },
      },
      ipcRenderer: {
        send(ch, payload) {
          if (ch === "puppeteerFile") immediatePayloads.push(payload);
        },
        async invoke(ch, arg) {
          if (ch === "publish-throttle:create-scheduled") {
            const rec = { ...arg.item, id: `gui-sched-${writtenScheduledRecords.length + 1}` };
            writtenScheduledRecords.push(rec);
            return { ok: true, id: rec.id };
          }
          if (ch === "publish:check-duplicate") return { duplicates: [] };
          return { ok: true };
        },
      },
      dataRequest: async ({ type, item }) => {
        if (type === "add") {
          return { success: true, data: [{ ...item, id: "gui-imm-1" }] };
        }
        return { success: true, data: [] };
      },
    });
    const script = sfc.script.content
      .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, "")
      .replace("export default", "globalThis.component =");
    vm.runInContext(script, ctx);
    const comp = ctx.component;
    const gui = {
      ...comp.data(),
      $set: (o, k, v) => {
        o[k] = v;
      },
      $delete: (o, k) => {
        delete o[k];
      },
      $message: { warning: () => {}, error: () => {}, info: () => {}, success: () => {} },
      $nextTick: () => {},
      $emit: () => {},
    };
    for (const [k, fn] of Object.entries(comp.methods)) {
      gui[k] = fn.bind(gui);
    }
    gui.getPlatformStatement = () => "ai_generated";
    gui.loadPublishThrottleDefaults = async () => "ai_generated";
    gui.confirmDuplicatePublishTargets = async () => ({ proceed: true, allowDuplicate: false });
    return gui;
  }

  try {
    const cliMod = require(cliBundle);
    const schedMod = require(schedBundle);
    const pvMod = require(pvBundle);
    const router = require(routesBundle);
    const httpPublishHandler = router.stack.find(
      (l) => l.route && l.route.path === "/publish" && l.route.methods.post
    ).route.stack[0].handle;

    const runCli = async (args) => {
      const out = [];
      const err = [];
      const origLog = console.log;
      const origErr = console.error;
      console.log = (...a) => out.push(a.join(" "));
      console.error = (...a) => err.push(a.join(" "));
      try {
        const code = await cliMod.runCliMain(["node", ".", "cli", "publish", ...args]);
        return { code, out, err };
      } finally {
        console.log = origLog;
        console.error = origErr;
      }
    };

    const runHttp = async (body) => {
      let statusCode = 200;
      let payload = null;
      const req = { method: "POST", body, headers: { origin: "http://localhost:30088" } };
      const res = {
        status(c) {
          statusCode = c;
          return this;
        },
        json(obj) {
          payload = obj;
          return this;
        },
      };
      await httpPublishHandler(req, res);
      return { statusCode, payload };
    };

    const grokCases = [
      {
        name: "标题空 + 25字百家号简介 + 话题民间故事",
        title: "",
        bjhDesc: DESC_25,
        expectDesc: EXPECT_25,
        expectDedupeTitle: STEM_2,
      },
      {
        name: "标题空 + 57字百家号简介 + 话题民间故事",
        title: "",
        bjhDesc: DESC_57,
        expectDesc: EXPECT_57,
        expectDedupeTitle: STEM_2,
      },
      {
        name: "短标题济公断案 + 25字百家号简介 + 话题民间故事",
        title: SHORT_TITLE,
        bjhDesc: DESC_25,
        expectDesc: EXPECT_25,
        expectDedupeTitle: SHORT_TITLE,
      },
      {
        name: "短标题济公断案 + 57字百家号简介 + 话题民间故事",
        title: SHORT_TITLE,
        bjhDesc: DESC_57,
        expectDesc: EXPECT_57,
        expectDedupeTitle: SHORT_TITLE,
      },
    ];

    const futureAtMs = Date.now() + 2 * 3600 * 1000;
    const futureAtText = sharedThrottle.formatUtc8DateTime(futureAtMs);

    for (let idx = 0; idx < grokCases.length; idx++) {
      const sc = grokCases[idx];
      const tagCtx = `[S17-R4][${sc.name}]`;

      // ================================================================
      // 路径 1：CLI 目录批量第 2 条（开启节流，不传 --no-throttle！）
      // 第 1 条即时发布，第 2 条触发默认 4h 节流自动转定时 → 到点重建并派发
      // ================================================================
      state.reset();
      const batchCfg = writeXlsx(`r4-throttled-${idx}.xlsx`, [
        {
          文件名: `${STEM_1}.mp4`,
          标题: sc.title ? `${sc.title}第一条` : "",
          简介: "",
          标签: TAG,
          百家号简介: sc.bjhDesc,
        },
        {
          文件名: `${STEM_2}.mp4`,
          标题: sc.title,
          简介: "",
          标签: TAG,
          百家号简介: sc.bjhDesc,
        },
      ]);
      const dirRes = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "--dir",
        videoDir,
        "--config",
        batchCfg,
      ]);
      assert.strictEqual(dirRes.code, 0, `${tagCtx} 开启节流 CLI 目录批量应成功，err=${dirRes.err.join(";")}`);
      assert.strictEqual(state.capturedTasks.length, 1, `${tagCtx} 第 1 条应即时发布，第 2 条应被 4h 节流转定时`);
      const allBatchRecs = state.allRecords();
      assert.strictEqual(allBatchRecs.length, 2, `${tagCtx} 应写入 2 条记录（1 即时 + 1 节流定时）`);
      const row1Task = state.capturedTasks[0];
      const row2SchedRec = allBatchRecs.find((r) => r.scheduledTask === true && r.publishStatus === "scheduled");
      assert.ok(row2SchedRec, `${tagCtx} 第 2 条必须落盘为定时任务`);
      assert.strictEqual(row2SchedRec.selectedFile, `${STEM_2}.mp4`);
      assert.deepStrictEqual(row2SchedRec.descByPlatform, { 百家号: sc.bjhDesc }, `${tagCtx} 定时记录应持久化本平台 descByPlatform`);
      assert.strictEqual(row2SchedRec.descOverrideApplied, true);
      assert.ok(row2SchedRec.platformRulesApplied, `${tagCtx} 定时记录应持久化规则快照`);
      // 查重标题不变
      assert.strictEqual(
        publishDedupe.extractCandidateTitle(row2SchedRec),
        sc.expectDedupeTitle,
        `${tagCtx} 第 2 条定时记录查重标题必须保持 ${sc.expectDedupeTitle}`
      );
      // 模拟到点经 scheduledPublish 真实派发（重建 payload → runPuppeteerTask）
      const row1Desc = extractBjhPageDesc(row1Task.data);
      const row2RebuiltDirect = schedMod.buildTaskPayloadFromRecord(row2SchedRec);
      assert.strictEqual(extractBjhPageDesc(row2RebuiltDirect.data), sc.expectDesc);
      await waitForCapturedCount(schedMod, 2, Number(row2SchedRec.scheduledPublishAt) + 1000);
      assert.strictEqual(state.capturedTasks.length, 2, `${tagCtx} 第 2 条到点后应成功派发`);
      const row2DispatchedDesc = extractBjhPageDesc(state.capturedTasks[1].data);
      assert.strictEqual(row2DispatchedDesc, row1Desc, `${tagCtx} 第 2 条到点重建结果必须与第 1 条即时发布完全一致`);
      assert.strictEqual(row2DispatchedDesc, sc.expectDesc);
      assert.ok(!row2DispatchedDesc.includes(STEM_2), `${tagCtx} 第 2 条到点重建绝不能包含文件名`);
      // 用真 DOM bjhHandler 跑一遍重建后的 taskPayload，确认写入编辑器的就是期望描述
      {
        const env = createFakeBjhEnv({
          initialText: STEM_2,
          hasBubble: false,
          afterClickToast: { type: "check-circle", text: "发布成功" },
        });
        await bjhMod.default(env.page, state.capturedTasks[1], null, { reply() {} });
        assert.strictEqual(env.editor.textContent, sc.expectDesc, `${tagCtx} 百家号编辑器最终写入文本必须一致且不含文件名`);
      }

      // ================================================================
      // 路径 2：显式 --publish-at（开启节流，不传 --no-throttle！）
      // 覆盖单条 CLI、publishVideo 空标题直调、HTTP 显式定时
      // ================================================================
      state.reset();
      const singleReqTitle = sc.title || STEM_2;
      const pubAtCliRes = await runCli([
        "-p",
        "bjh",
        "--phone",
        "A组",
        "-f",
        videoFile2,
        "-t",
        singleReqTitle,
        "--desc-by-platform",
        JSON.stringify({ bjh: sc.bjhDesc, dy: "无关抖音简介" }),
        "--tags",
        TAG,
        "--publish-at",
        futureAtText,
      ]);
      assert.strictEqual(pubAtCliRes.code, 0, `${tagCtx} 显式 --publish-at CLI 应成功，err=${pubAtCliRes.err.join(";")}`);
      assert.strictEqual(state.capturedTasks.length, 0, "显式定时创建时不应立即上传");
      const pubAtRec = state.allRecords()[0];
      assert.strictEqual(pubAtRec.scheduledTask, true);
      assert.deepStrictEqual(pubAtRec.descByPlatform, { 百家号: sc.bjhDesc }, "定时记录仅持久化本平台项，不含 dy");
      assert.strictEqual(publishDedupe.extractCandidateTitle(pubAtRec), sc.expectDedupeTitle);
      await waitForCapturedCount(schedMod, 1, Number(pubAtRec.scheduledPublishAt) + 1000);
      assert.strictEqual(state.capturedTasks.length, 1);
      const pubAtDesc = extractBjhPageDesc(state.capturedTasks[0].data);
      assert.strictEqual(pubAtDesc, sc.expectDesc, `${tagCtx} 显式 --publish-at 到点重建不符`);
      assert.ok(!pubAtDesc.includes(STEM_2), `${tagCtx} 显式 --publish-at 到点绝不能含文件名`);

      // 空标题样例同步验证 publishVideo.runSingleFilePublish 直接定时入参
      if (!sc.title) {
        state.reset();
        const pvSchedRes = await pvMod.runSingleFilePublish({
          platform: "百家号",
          phone: "A组",
          partition: "persist:A组百家号",
          file: videoFile2,
          title: "",
          description: "",
          descByPlatform: { bjh: sc.bjhDesc },
          tags: [TAG],
          publishAt: futureAtText,
          scheduledPublishAtMs: futureAtMs,
        });
        assert.strictEqual(pvSchedRes.exitCode, 0);
        assert.strictEqual(pvSchedRes.scheduled, true);
        const pvRec = state.allRecords()[0];
        assert.strictEqual(publishDedupe.extractCandidateTitle(pvRec), STEM_2);
        const pvRebuilt = schedMod.buildTaskPayloadFromRecord(pvRec);
        assert.strictEqual(extractBjhPageDesc(pvRebuilt.data), sc.expectDesc);
        assert.ok(!extractBjhPageDesc(pvRebuilt.data).includes(STEM_2));
      }

      // ================================================================
      // 路径 3：GUI 定时（目录批量 submitDirBatchPublish & 单条 doSubmitBatchPublish）
      // 模拟开启节流排期 → 落盘定时记录 → 到点由 scheduledPublish 重建
      // ================================================================
      {
        const guiScheduledRecs = [];
        const guiImmediatePayloads = [];
        const gui = createGuiRunner(guiScheduledRecs, guiImmediatePayloads);
        const bjhTreeNode = {
          id: "node-bjh-1",
          pt: "百家号",
          phone: "A组",
          accountKey: "A组",
          url: "https://bjh/upload",
        };
        gui.$refs = { tree: { getCheckedNodes: () => [bjhTreeNode] } };
        gui.dirPath = videoDir;
        gui.dirBatchFiles = [
          {
            fileName: `${STEM_1}.mp4`,
            resolvedPath: videoFile1,
            title: sc.title ? `${sc.title}第一条` : "",
            description: "",
            shortTitle: "",
            tags: TAG,
            titleByPlatform: {},
            descByPlatform: { 百家号: sc.bjhDesc, 抖音: "抖音无关简介" },
          },
          {
            fileName: `${STEM_2}.mp4`,
            resolvedPath: videoFile2,
            title: sc.title,
            description: "",
            shortTitle: "",
            tags: TAG,
            titleByPlatform: {},
            descByPlatform: { 百家号: sc.bjhDesc, 抖音: "抖音无关简介" },
          },
        ];
        // 开启节流：第 1 条立即，第 2 条顺延 +4h 定时
        gui.confirmThrottlePublishPlan = async (entries) => ({
          proceed: true,
          noThrottle: false,
          itemsByKey: new Map([
            [entries[0].key, { scheduled: false, throttled: false, reservationId: "res-1" }],
            [
              entries[1].key,
              {
                scheduled: true,
                throttled: true,
                plannedAtMs: futureAtMs,
                publishAt: futureAtText,
                reason: "距上一条不足 4 小时，已顺延",
                reservationId: "res-2",
              },
            ],
          ]),
          reservationIds: ["res-1", "res-2"],
        });

        await gui.submitDirBatchPublish("publish");
        assert.strictEqual(guiImmediatePayloads.length, 1, `${tagCtx} GUI 目录批量第 1 条应即时提交`);
        assert.strictEqual(guiScheduledRecs.length, 1, `${tagCtx} GUI 目录批量第 2 条应走节流写定时记录`);
        const guiRow2Rec = guiScheduledRecs[0];
        assert.deepStrictEqual({ ...guiRow2Rec.descByPlatform }, { 百家号: sc.bjhDesc }, "GUI 定时记录仅存本平台 descByPlatform");
        assert.strictEqual(guiRow2Rec.descOverrideApplied, true);
        assert.ok(guiRow2Rec.platformRulesApplied);
        assert.strictEqual(publishDedupe.extractCandidateTitle(guiRow2Rec), sc.expectDedupeTitle);
        const guiRow1Desc = extractBjhPageDesc(guiImmediatePayloads[0].data);
        const guiRow2Rebuilt = schedMod.buildTaskPayloadFromRecord(guiRow2Rec);
        const guiRow2Desc = extractBjhPageDesc(guiRow2Rebuilt.data);
        assert.strictEqual(guiRow2Desc, guiRow1Desc, `${tagCtx} GUI 目录批量定时到点重建必须与即时一致`);
        assert.strictEqual(guiRow2Desc, sc.expectDesc);
        assert.ok(!guiRow2Desc.includes(STEM_2), `${tagCtx} GUI 目录批量定时到点绝不能含文件名`);

        // GUI 单条显式定时（经 openRepublish 恢复 descByPlatform 后再定时发布）
        const guiSingleSched = [];
        const guiSingleImm = [];
        const guiSingle = createGuiRunner(guiSingleSched, guiSingleImm);
        guiSingle.loadAccounts = () => {};
        guiSingle.$refs = { tree: { getCheckedNodes: () => [bjhTreeNode], setCheckedKeys: () => {} } };
        guiSingle.openRepublish({
          filePath: videoFile2,
          textOtherName: STEM_2,
          form: {
            title: STEM_2,
            bt1: sc.title,
            description: "",
            tags: TAG,
            descByPlatform: { bjh: sc.bjhDesc },
          },
          records: [],
          failedTargets: [],
        });
        assert.deepStrictEqual({ ...guiSingle.form.descByPlatform }, { 百家号: sc.bjhDesc });
        guiSingle.scheduledPublish = true;
        guiSingle.publishAt = futureAtText;
        guiSingle.confirmThrottlePublishPlan = async (entries) => ({
          proceed: true,
          noThrottle: false,
          itemsByKey: new Map([
            [
              entries[0].key,
              {
                scheduled: true,
                throttled: false,
                plannedAtMs: futureAtMs,
                publishAt: futureAtText,
                reason: "",
                reservationId: "res-single",
              },
            ],
          ]),
          reservationIds: ["res-single"],
        });
        await guiSingle.doSubmitBatchPublish("publish");
        assert.strictEqual(guiSingleSched.length, 1, `${tagCtx} GUI 单条定时应写入 1 条记录`);
        assert.deepStrictEqual({ ...guiSingleSched[0].descByPlatform }, { 百家号: sc.bjhDesc });
        assert.strictEqual(publishDedupe.extractCandidateTitle(guiSingleSched[0]), sc.expectDedupeTitle);
        const guiSingleRebuilt = schedMod.buildTaskPayloadFromRecord(guiSingleSched[0]);
        assert.strictEqual(extractBjhPageDesc(guiSingleRebuilt.data), sc.expectDesc);
        assert.ok(!extractBjhPageDesc(guiSingleRebuilt.data).includes(STEM_2));
      }
    }

    // ================================================================
    // 5b. S17/S18 新字段（横版封面 coverPathH、AI 章节 aiChapters、原创声明 originalStatement）
    //     在开启节流的 CLI 显式定时、CLI 目录批量第 2 条、GUI 定时三条路径到点仍生效 + 完结状态回写
    // ================================================================
    {
      // (1) CLI 显式 --publish-at（抖音：横封面 + AI 章节；视频号：横封面 + 原创声明）
      state.reset();
      const dySchedCli = await runCli([
        "-p",
        "dy",
        "--phone",
        "A组",
        "-f",
        videoFile2,
        "-t",
        "抖音定时新字段",
        "--cover",
        coverV,
        "--cover-h",
        coverH,
        "--ai-chapters",
        "--publish-at",
        futureAtText,
      ]);
      assert.strictEqual(dySchedCli.code, 0, dySchedCli.err.join(";"));
      const dyRec = state.allRecords()[0];
      assert.strictEqual(dyRec.coverPathH, coverH);
      assert.strictEqual(dyRec.aiChapters, true);
      state.nextDoneExtra = { aiChaptersStatus: "enabled", aiChaptersReceipt: "章节：已开启" };
      await waitForCapturedCount(schedMod, 1, Number(dyRec.scheduledPublishAt) + 1000);
      const dyTask = state.capturedTasks[0];
      assert.strictEqual(dyTask.data.coverPathH, coverH);
      assert.strictEqual(dyTask.publishOptions.coverPathH, coverH);
      assert.strictEqual(dyTask.data.aiChapters, true);
      assert.strictEqual(publishExtras.isAiChaptersRequested(dyTask), true);
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(state.allRecords()[0].aiChaptersStatus, "enabled");
      assert.ok(String(state.allRecords()[0].lastPublishMessage || "").includes("章节：已开启"));

      state.reset();
      const sphSchedCli = await runCli([
        "-p",
        "sph",
        "--phone",
        "A组",
        "-f",
        videoFile2,
        "-t",
        "视频号定时新字段",
        "--cover",
        coverV,
        "--cover-h",
        coverH,
        "--original",
        "--publish-at",
        futureAtText,
      ]);
      assert.strictEqual(sphSchedCli.code, 0, sphSchedCli.err.join(";"));
      const sphRec = state.allRecords()[0];
      assert.strictEqual(sphRec.coverPathH, coverH);
      assert.strictEqual(sphRec.originalStatement, true);
      state.nextDoneExtra = { originalStatementStatus: "enabled" };
      await waitForCapturedCount(schedMod, 1, Number(sphRec.scheduledPublishAt) + 1000);
      const sphTask = state.capturedTasks[0];
      assert.strictEqual(sphTask.data.coverPathH, coverH);
      assert.strictEqual(sphTask.publishOptions.coverPathH, coverH);
      assert.strictEqual(sphTask.data.originalStatement, true);
      assert.strictEqual(publishExtras.isOriginalStatementRequested(sphTask), true);
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(state.allRecords()[0].originalStatementStatus, "enabled");

      // (2) CLI 目录批量第 2 条（开启节流，小红书：AI 章节=否 + 原创声明=是）
      state.reset();
      const xhsCfg = writeXlsx("r4-xhs-extras.xlsx", [
        { 文件名: `${STEM_1}.mp4`, 标题: "小红书第一条", AI章节: "是", 原创声明: "是" },
        { 文件名: `${STEM_2}.mp4`, 标题: "小红书第二条", AI章节: "否", 原创声明: "是" },
      ]);
      const xhsBatchRes = await runCli([
        "-p",
        "xhs",
        "--phone",
        "A组",
        "--dir",
        videoDir,
        "--config",
        xhsCfg,
      ]);
      assert.strictEqual(xhsBatchRes.code, 0, xhsBatchRes.err.join(";"));
      const xhsRow2Rec = state.allRecords().find((r) => r.scheduledTask === true);
      assert.ok(xhsRow2Rec, "小红书第 2 条应被 4h 节流转定时");
      assert.strictEqual(xhsRow2Rec.aiChapters, false);
      assert.strictEqual(xhsRow2Rec.originalStatement, true);
      const xhsRow2Task = schedMod.buildTaskPayloadFromRecord(xhsRow2Rec);
      assert.strictEqual(xhsRow2Task.data.aiChapters, false);
      assert.strictEqual(xhsRow2Task.data.originalStatement, true);
      assert.strictEqual(publishExtras.isAiChaptersRequested(xhsRow2Task), false);
      assert.strictEqual(publishExtras.isOriginalStatementRequested(xhsRow2Task), true);

      // (3) GUI 定时（目录批量带横版封面 + AI 章节 + 原创声明）→ 到点重建仍生效
      const guiExtrasSched = [];
      const guiExtrasImm = [];
      const guiExtras = createGuiRunner(guiExtrasSched, guiExtrasImm);
      const dyNode = { id: "g-dy", pt: "抖音", phone: "A组", accountKey: "A组", url: "https://dy/upload" };
      const sphNode = { id: "g-sph", pt: "视频号", phone: "A组", accountKey: "A组", url: "https://sph/upload" };
      guiExtras.$refs = { tree: { getCheckedNodes: () => [dyNode, sphNode] } };
      guiExtras.dirPath = videoDir;
      guiExtras.dirBatchFiles = [
        {
          fileName: `${STEM_2}.mp4`,
          resolvedPath: videoFile2,
          title: "GUI定时新字段",
          description: "简介",
          shortTitle: "六个字短标题",
          tags: TAG,
          coverResolved: coverV,
          coverHResolved: coverH,
          aiChapters: true,
          originalStatement: true,
          titleByPlatform: { 抖音: "抖音专属定时标题" },
          descByPlatform: {},
        },
      ];
      guiExtras.confirmThrottlePublishPlan = async (entries) => ({
        proceed: true,
        noThrottle: false,
        itemsByKey: new Map(
          entries.map((e) => [
            e.key,
            {
              scheduled: true,
              throttled: true,
              plannedAtMs: futureAtMs,
              publishAt: futureAtText,
              reason: "定时测试",
              reservationId: `res-${e.key}`,
            },
          ])
        ),
        reservationIds: entries.map((e) => `res-${e.key}`),
      });
      await guiExtras.submitDirBatchPublish("publish");
      assert.strictEqual(guiExtrasSched.length, 2);
      const guiDyRec = guiExtrasSched.find((r) => r.pt === "抖音");
      const guiSphRec = guiExtrasSched.find((r) => r.pt === "视频号");
      assert.strictEqual(guiDyRec.coverPathH, coverH);
      assert.strictEqual(guiDyRec.aiChapters, true);
      assert.deepStrictEqual({ ...guiDyRec.titleByPlatform }, { 抖音: "抖音专属定时标题" });
      assert.strictEqual(guiSphRec.coverPathH, coverH);
      assert.strictEqual(guiSphRec.originalStatement, true);
      assert.strictEqual(guiSphRec.titleByPlatform, undefined, "视频号定时记录不应带上抖音的 titleByPlatform");
      const guiDyRebuilt = schedMod.buildTaskPayloadFromRecord(guiDyRec);
      const guiSphRebuilt = schedMod.buildTaskPayloadFromRecord(guiSphRec);
      assert.strictEqual(guiDyRebuilt.data.coverPathH, coverH);
      assert.strictEqual(guiDyRebuilt.data.aiChapters, true);
      assert.strictEqual(guiDyRebuilt.data.title, "抖音专属定时标题");
      assert.strictEqual(guiSphRebuilt.data.coverPathH, coverH);
      assert.strictEqual(guiSphRebuilt.data.originalStatement, true);
    }

    // ================================================================
    // 5c. HTTP 多平台（开启节流 + 子目标未带映射继承顶层 descByPlatform）到点重建
    // ================================================================
    {
      state.reset();
      const httpSched = await runHttp({
        file: videoFile2,
        phone: "A组",
        title: SHORT_TITLE,
        descByPlatform: { bjh: DESC_25 },
        tags: TAG,
        publishAt: futureAtText,
        platforms: [{ platform: "bjh", description: "子目标通用简介" }],
      });
      assert.strictEqual(httpSched.statusCode, 200);
      assert.strictEqual(httpSched.payload.exitCode, 0, JSON.stringify(httpSched.payload));
      assert.strictEqual(httpSched.payload.scheduled, true);
      const httpRec = state.allRecords()[0];
      assert.deepStrictEqual(httpRec.descByPlatform, { 百家号: DESC_25 });
      assert.strictEqual(publishDedupe.extractCandidateTitle(httpRec), SHORT_TITLE);
      const httpRebuilt = schedMod.buildTaskPayloadFromRecord(httpRec);
      assert.strictEqual(extractBjhPageDesc(httpRebuilt.data), EXPECT_25);
      assert.ok(!extractBjhPageDesc(httpRebuilt.data).includes(SHORT_TITLE));
    }

    // ================================================================
    // 5d. 旧定时记录回归：无分平台映射/无规则快照/无 S18 字段时行为完全不变
    // ================================================================
    {
      const legacyRecord = {
        id: "legacy-1",
        date: "2026-11-20",
        scheduledTask: true,
        publishStatus: "scheduled",
        scheduledPublishAt: futureAtMs,
        textType: "local",
        pt: "百家号",
        phone: "A组",
        partition: "persist:A组百家号",
        bookName: SHORT_TITLE,
        textOtherName: STEM_2,
        selectedFile: `${STEM_2}.mp4`,
        bt: SHORT_TITLE,
        title: SHORT_TITLE,
        description: DESC_25,
        tags: [TAG],
        filePath: videoFile2,
      };
      const legacyPayload = schedMod.buildTaskPayloadFromRecord(legacyRecord);
      assert.strictEqual(legacyPayload.data.platformRulesApplied, undefined);
      assert.strictEqual(legacyPayload.data.descOverrideApplied, undefined);
      assert.strictEqual(legacyPayload.data.coverPathH, undefined);
      assert.strictEqual(legacyPayload.data.aiChapters, undefined);
      assert.strictEqual(legacyPayload.data.originalStatement, undefined);
      assert.strictEqual(
        extractBjhPageDesc(legacyPayload.data),
        `${SHORT_TITLE}，${DESC_25} #${TAG}#`,
        "旧记录无分平台映射时仍按「标题，简介 #话题#」组装"
      );
    }

    console.log(
      "✓ 5. S17 返修第 4 轮：开启节流下 CLI目录批量第2条/显式--publish-at/GUI定时到点重建 + 新字段生效 + 旧记录回归 + P3 通过"
    );
  } finally {
    delete global.__MM_S17_R4_STATE__;
    Module._load = origLoad;
    for (const p of [cliBundle, schedBundle, pvBundle, routesBundle]) {
      delete require.cache[p];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

(async () => {
  testBjhDescriptionAssembly();
  testBjhExactEquality();
  await testBjhDomClearWriteAndNoRetry();
  await testS17Round3FourEntriesAndDedupe();
  await testS17Round4ThrottledScheduledRebuild();
  console.log("\ntest-bjh-description: 全部断言通过");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
