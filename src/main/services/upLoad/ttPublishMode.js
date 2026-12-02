/**
 * 头条提交动作。
 * requestedDraft && !hasDraftButton 必须是 "abort"：用户要草稿而页面没有「存草稿」时，
 * 不能改去点「发布」（竖屏发布页没有草稿按钮，重试也一样不能发）。
 *
 * @returns {"draft" | "publish" | "abort"}
 */
function resolveToutiaoSubmitAction({ requestedDraft, hasDraftButton } = {}) {
  if (requestedDraft && !hasDraftButton) return "abort";
  if (requestedDraft && hasDraftButton) return "draft";
  return "publish";
}

/** 兼容旧调用：只有动作是 draft 才返回 true。abort 不是“改去发布”。 */
function shouldSaveToutiaoDraft({
  requestedDraft,
  hasTagSelector,
  hasDraftButton,
} = {}) {
  const button = hasDraftButton != null ? hasDraftButton : hasTagSelector;
  return (
    resolveToutiaoSubmitAction({
      requestedDraft,
      hasDraftButton: button,
    }) === "draft"
  );
}

const TOUTIAO_DRAFT_ABORT_MESSAGE =
  "头条竖屏视频页面无「存草稿」按钮，已按草稿模式停止，未发布";

/** 草稿红线：没点任何提交按钮。noRetry，因为重试也没有草稿按钮、不能改去发布。 */
function createToutiaoDraftAbortError() {
  const err = new Error(TOUTIAO_DRAFT_ABORT_MESSAGE);
  err.name = "ToutiaoDraftAbortError";
  err.noRetry = true;
  err.toutiaoDraftAbort = true;
  return err;
}

function getToutiaoCoverMode({ hasTagSelector }) {
  return hasTagSelector ? "horizontal" : "vertical";
}

function getToutiaoCoverItemSelector() {
  return "body .Dialog-container .m-server-bg-list .m-system-i";
}

function getToutiaoCoverTriggerSelector() {
  // 新版页面横屏挂在 .video-form-item-control，竖屏挂在 .xigua-poster-editor.portrait；
  // 保留老版 .video-form-basic .form-item-poster 兜底。
  return [
    ".video-form-item-control .fake-upload-trigger",
    ".xigua-poster-editor.portrait .fake-upload-trigger",
    ".video-form-basic .form-item-poster .fake-upload-trigger",
    ".xigua-poster-editor .fake-upload-trigger",
  ].join(", ");
}

function getToutiaoPosterDialogSelector() {
  return "body .Dialog-container .m-poster-upgrade";
}

function shouldClickToutiaoCoverClip({ hasTagSelector }) {
  return Boolean(hasTagSelector);
}

function isToutiaoProgressComplete(progress = {}) {
  const values = [
    progress.style,
    progress.width,
    progress.ariaValueNow,
    progress.textContent,
  ]
    .filter(value => value !== undefined && value !== null)
    .map(value => String(value).replace(/\s+/g, "").toLowerCase());

  return values.some(value =>
    value === "100" ||
    value === "100%" ||
    value.includes("width:100%") ||
    value.includes("width:100.0%")
  );
}

/** 字节传完后服务端仍可能显示这些文案；出现任一则不能点发布。 */
const TOUTIAO_UPLOAD_BUSY_MARKERS = ["上传中", "处理中", "转码中"];

/** 出现这些完成文案即视为上传已结束（不要求进度条另报 100%）。 */
const TOUTIAO_UPLOAD_DONE_MARKERS = [
  "上传成功",
  "上传完成",
  "处理完成",
  "转码完成",
  "上传完毕",
];

/**
 * 上传卡片出现这些文案即为失败（真机 2026-12-02：「上传失败 … 继续上传 / 修改视频 / 删除」，
 * 红条可能满宽也可能 0%）。失败优先于完成文案与进度 100%，绝不能当完成去点发布。
 */
const TOUTIAO_UPLOAD_FAILED_MARKERS = ["上传失败"];

const TOUTIAO_UPLOAD_FAILED_MESSAGE = "头条上传失败（已页内重传仍失败），未点击发布，可安全重发";

const TOUTIAO_UPLOAD_STILL_PROCESSING_MESSAGE =
  "头条视频仍在处理（上传中），未点击发布，可安全重发";

const TOUTIAO_UPLOAD_CARD_HTML_LIMIT = 1500;

function normalizeToutiaoStatusText(value) {
  return String(value == null ? "" : value).replace(/\s+/g, "");
}

function toutiaoStatusHasMarker(text, markers) {
  const normalized = normalizeToutiaoStatusText(text);
  if (!normalized) return false;
  return markers.some(marker => normalized.includes(marker));
}

/**
 * 头条上传是否可以离开进度等待、继续封面和发布。
 * 进度条到 100% 还不够：状态区仍含「上传中 / 处理中 / 转码中」时点发布会被页面忽略。
 * 没有状态文案时，仅进度 100% 即完成，兼容只渲染进度条的旧版页面。
 *
 * @param {object} [snapshot]
 * @param {string} [snapshot.statusText] 上传卡片 innerText
 * @param {object} [snapshot.progress] 进度条度量；省略时读取 snapshot 自身的 width/style 等字段
 */
function isToutiaoUploadFailed(snapshot) {
  const record = snapshot && typeof snapshot === "object" ? snapshot : {};
  return toutiaoStatusHasMarker(record.statusText, TOUTIAO_UPLOAD_FAILED_MARKERS);
}

function isToutiaoUploadReady(snapshot) {
  const record = snapshot && typeof snapshot === "object" ? snapshot : {};
  const statusText = record.statusText;
  // 失败态一律未完成，优先于完成文案与进度 100%（满宽红条也是失败）。
  if (isToutiaoUploadFailed(record)) return false;
  // 仍在转圈/处理时一律未完成，即使进度已经是 100%。
  if (toutiaoStatusHasMarker(statusText, TOUTIAO_UPLOAD_BUSY_MARKERS)) {
    return false;
  }
  if (toutiaoStatusHasMarker(statusText, TOUTIAO_UPLOAD_DONE_MARKERS)) {
    return true;
  }
  const progress =
    record.progress && typeof record.progress === "object" ? record.progress : record;
  return isToutiaoProgressComplete(progress);
}

/**
 * 上传等待超时。此时还没点发布，故意不打 noRetry，外层可以按现有规则重试。
 * 点过发布之后的判定与重试不走这条错误。
 */
function createToutiaoUploadStillProcessingError() {
  const err = new Error(TOUTIAO_UPLOAD_STILL_PROCESSING_MESSAGE);
  err.name = "TimeoutError";
  return err;
}

/** 上传失败且页内重传用尽。还没点发布，不打 noRetry，交外层现有重试规则。 */
function createToutiaoUploadFailedError(detail = "") {
  const err = new Error(
    detail ? `${TOUTIAO_UPLOAD_FAILED_MESSAGE}：${detail}` : TOUTIAO_UPLOAD_FAILED_MESSAGE
  );
  err.name = "ToutiaoUploadFailedError";
  return err;
}

function truncateToutiaoUploadCardHtml(html, limit = TOUTIAO_UPLOAD_CARD_HTML_LIMIT) {
  const text = String(html == null ? "" : html);
  const max = Number(limit) > 0 ? Number(limit) : TOUTIAO_UPLOAD_CARD_HTML_LIMIT;
  return text.slice(0, max);
}

function shouldRetryToutiaoProgressMissing({ missingCount, maxMissingCount = 10 }) {
  return Number(missingCount) >= maxMissingCount;
}

module.exports = {
  getToutiaoCoverItemSelector,
  getToutiaoCoverMode,
  getToutiaoCoverTriggerSelector,
  getToutiaoPosterDialogSelector,
  createToutiaoUploadStillProcessingError,
  isToutiaoProgressComplete,
  isToutiaoUploadReady,
  isToutiaoUploadFailed,
  createToutiaoUploadFailedError,
  TOUTIAO_UPLOAD_FAILED_MESSAGE,
  truncateToutiaoUploadCardHtml,
  TOUTIAO_UPLOAD_STILL_PROCESSING_MESSAGE,
  shouldRetryToutiaoProgressMissing,
  shouldClickToutiaoCoverClip,
  shouldSaveToutiaoDraft,
  resolveToutiaoSubmitAction,
  createToutiaoDraftAbortError,
  TOUTIAO_DRAFT_ABORT_MESSAGE,
};
