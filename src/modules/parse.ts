import { unzipSync } from "fflate";
import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { getPref } from "../utils/prefs";
import {
  extractImagePathsFromHtml,
  prepareImageTasks,
  batchImportImages,
  replaceImageSrcs,
} from "./imageImporter";

const API_BASE = "https://mineru.net";
const MAX_FILE_SIZE = 200 * 1024 * 1024;

type MineruUploadResponse = {
  code: number;
  msg?: string;
  data?: {
    batch_id?: string;
    file_urls?: string[];
  };
};

type MineruBatchResult = {
  code: number;
  msg?: string;
  data?: {
    extract_result?: Array<{
      file_name?: string;
      data_id?: string;
      state: string;
      err_msg?: string;
      full_zip_url?: string;
      extract_progress?: {
        extracted_pages?: number;
        total_pages?: number;
      };
    }>;
  };
};

type ProgressLine = {
  changeLine: (options: { text?: string; progress?: number }) => void;
  startCloseTimer?: (ms: number) => void;
};

type ParseOptions = {
  force?: boolean;
  source?: "manual" | "import" | "batch" | "auto";
};

export type LargePdfConfirmContext = {
  item: Zotero.Item;
  pdfAttachment: Zotero.Item;
  pageCount: number;
  threshold: number;
  source: NonNullable<ParseOptions["source"]>;
};

export type ParseCallbacks = {
  onStatusChange?: (status: string, text: string) => void;
  onProgress?: (progress: number) => void;
  shouldCancel?: () => boolean;
  confirmLargePdf?: (context: LargePdfConfirmContext) => Promise<boolean>;
};

const CANCEL_ERROR_CODE = "MINERU_PARSE_CANCELLED";
const LARGE_PDF_PAGE_THRESHOLD = 50;

/** 将 ParseCallbacks 适配为 ProgressLine 接口（供 importMarkdownToNote 使用） */
function callbacksToProgressLine(
  callbacks: ParseCallbacks | undefined,
  statusLabel: string,
): ProgressLine | undefined {
  if (!callbacks) return undefined;
  return {
    changeLine: (opts: { text?: string; progress?: number }) => {
      if (opts.text) callbacks.onStatusChange?.(statusLabel, opts.text);
      if (typeof opts.progress === "number")
        callbacks.onProgress?.(opts.progress);
    },
  };
}

type MineruContentOptions = {
  model_version: string;
  is_ocr: boolean;
  enable_formula: boolean;
  enable_table: boolean;
  language: string;
  page_ranges: string;
};

type MineruPrefs = MineruContentOptions & {
  poll_interval_ms: number;
  poll_timeout_ms: number;
};

type CacheMetadata = {
  itemKey: string;
  attachmentKey: string;
  attachmentSize?: number;
  attachmentMtime?: number;
  options?: MineruContentOptions;
  mdPath: string;
  createdAt: number;
  dataId?: string;
};

type ImportResult = {
  pendingImages: number;
  remainingImages: number;
};

type ImportOptions = {
  progress?: ProgressLine;
  progressStart?: number;
  progressEnd?: number;
  shouldCancel?: () => boolean;
  createdAttachmentIDs?: number[];
};

function throwIfCancelled(shouldCancel?: () => boolean) {
  if (shouldCancel?.()) {
    throw createCancelledError();
  }
}

export async function parseSelectedItem(options: ParseOptions = {}) {
  let progress: ProgressLine | null = null;
  try {
    const item = getSelectedItem();
    if (!item) {
      alertMain(getString("error-no-selection"));
      return;
    }

    const pdfAttachment =
      getSelectedPdfAttachment() || (await getPdfAttachmentForItem(item));
    if (!pdfAttachment) {
      alertMain(getString("error-no-pdf"));
      return;
    }

    progress = new ztoolkit.ProgressWindow(config.addonName, {
      closeOnClick: true,
      closeTime: -1,
    })
      .createLine({
        text: getString("status-uploading"),
        type: "default",
        progress: 10,
      })
      .show();

    await parseItem(
      item,
      pdfAttachment,
      { ...options, source: "manual" },
      {
        onStatusChange: (_status, text) => {
          progress?.changeLine({ text });
        },
        onProgress: (value) => {
          progress?.changeLine({ progress: value });
        },
      },
    );

    progress.startCloseTimer?.(4000);
  } catch (error) {
    const isCancelled = isCancelError(error);
    const message = isCancelled
      ? getString("status-cancelled-parse")
      : error instanceof Error
        ? error.message
        : String(error || "未知错误");
    Zotero.debug(`[Mineru Parse] Error: ${error}`);
    if (progress) {
      progress.changeLine({ text: message, progress: 100 });
      progress.startCloseTimer?.(6000);
    }
    alertMain(message);
  }
}

/**
 * 参数化的单条解析入口，供批量调用。
 * 不创建 UI、不 alertMain，通过 callbacks 回报进度，错误以 throw 传播。
 */
export async function parseItem(
  item: Zotero.Item,
  pdfAttachment: Zotero.Item,
  options: ParseOptions = {},
  callbacks?: ParseCallbacks,
): Promise<void> {
  const betterNotes = (Zotero as any).BetterNotes;
  if (!betterNotes?.api?.convert?.md2html) {
    throw new Error(getString("error-better-notes-missing"));
  }

  const filePath = await pdfAttachment.getFilePathAsync();
  if (!filePath) {
    throw new Error(getString("error-no-pdf"));
  }

  const fileStat = await IOUtils.stat(filePath);
  const fileSize =
    typeof fileStat.size === "number" ? fileStat.size : Number.NaN;
  if (Number.isFinite(fileSize) && fileSize > MAX_FILE_SIZE) {
    throw new Error(
      `文件大小超过 200MB：${Math.round(fileSize / 1024 / 1024)}MB`,
    );
  }

  const fileName = PathUtils.filename(filePath);
  const prefs = getMineruPrefs();
  throwIfCancelled(callbacks?.shouldCancel);

  const cacheHit =
    !options.force &&
    (await findCachedMarkdown({
      itemKey: item.key,
      attachmentKey: pdfAttachment.key,
      attachmentSize: Number.isFinite(fileSize) ? fileSize : undefined,
      attachmentMtime: fileStat.lastModified,
      options: getContentOptions(prefs),
    }));

  if (cacheHit) {
    callbacks?.onStatusChange?.("importing", getString("status-cache-hit"));
    callbacks?.onProgress?.(40);

    callbacks?.onStatusChange?.("importing", getString("status-importing"));
    callbacks?.onProgress?.(70);
    throwIfCancelled(callbacks?.shouldCancel);
    const progress = callbacksToProgressLine(callbacks, "importing");
    const createdAttachmentIDs: number[] = [];
    const importResult = await importIntoNewNote(betterNotes, item, cacheHit, {
      progress,
      progressStart: 70,
      progressEnd: 99,
      shouldCancel: callbacks?.shouldCancel,
      createdAttachmentIDs,
    });
    callbacks?.onStatusChange?.("done", getImportStatusText(importResult));
    callbacks?.onProgress?.(100);
    return;
  }

  throwIfCancelled(callbacks?.shouldCancel);
  await confirmLargePdfBeforeUpload(item, pdfAttachment, options, callbacks);
  throwIfCancelled(callbacks?.shouldCancel);

  const token = String(getPref("token") || "").trim();
  if (!token) {
    throw new Error(getString("error-no-token"));
  }

  const dataId = `${item.key}-${Date.now()}`;

  callbacks?.onStatusChange?.("uploading", getString("status-uploading"));
  callbacks?.onProgress?.(10);
  throwIfCancelled(callbacks?.shouldCancel);

  const { batchId, uploadUrl } = await createUploadUrl(
    token,
    fileName,
    dataId,
    prefs,
  );
  throwIfCancelled(callbacks?.shouldCancel);
  await uploadFile(uploadUrl, filePath);
  throwIfCancelled(callbacks?.shouldCancel);

  callbacks?.onStatusChange?.("queued", getString("status-queued"));
  callbacks?.onProgress?.(30);

  const pollProgress: ProgressLine = {
    changeLine: (opts: { text?: string; progress?: number }) => {
      if (opts.text) callbacks?.onStatusChange?.("parsing", opts.text);
      if (typeof opts.progress === "number")
        callbacks?.onProgress?.(opts.progress);
    },
  };
  const fullZipUrl = await pollBatchResult(
    token,
    batchId,
    dataId,
    fileName,
    pollProgress,
    prefs,
    callbacks?.shouldCancel,
  );
  throwIfCancelled(callbacks?.shouldCancel);

  callbacks?.onStatusChange?.("downloading", getString("status-downloading"));
  callbacks?.onProgress?.(70);
  const zipBuffer = await downloadFile(fullZipUrl);
  throwIfCancelled(callbacks?.shouldCancel);
  const outputDir = await createTempDir(dataId);
  let extracted = false;
  try {
    const mdPath = await extractMarkdown(zipBuffer, outputDir);
    extracted = true;
    await writeCacheMetadata(outputDir, {
      itemKey: item.key,
      attachmentKey: pdfAttachment.key,
      attachmentSize: Number.isFinite(fileSize) ? fileSize : undefined,
      attachmentMtime: fileStat.lastModified,
      options: getContentOptions(prefs),
      mdPath,
      createdAt: Date.now(),
      dataId,
    });
    await enforceCacheLimit(outputDir);

    callbacks?.onStatusChange?.("importing", getString("status-importing"));
    callbacks?.onProgress?.(85);
    throwIfCancelled(callbacks?.shouldCancel);
    const importProgress = callbacksToProgressLine(callbacks, "importing");
    const createdAttachmentIDs: number[] = [];
    const importResult = await importIntoNewNote(betterNotes, item, mdPath, {
      progress: importProgress,
      progressStart: 85,
      progressEnd: 99,
      shouldCancel: callbacks?.shouldCancel,
      createdAttachmentIDs,
    });

    callbacks?.onStatusChange?.("done", getImportStatusText(importResult));
    callbacks?.onProgress?.(100);
  } catch (error) {
    if (!extracted) {
      await IOUtils.remove(outputDir, {
        recursive: true,
        ignoreAbsent: true,
      }).catch(() => {
        // Best-effort cleanup of an incomplete extraction.
      });
    }
    throw error;
  }
}

function getSelectedItem(): Zotero.Item | null {
  const pane = Zotero.getActiveZoteroPane();
  const selected = pane?.getSelectedItems() || [];
  if (!selected.length) {
    return null;
  }
  const item = selected[0];
  if (item.isAttachment()) {
    return item.parentItem && item.parentItem.isRegularItem()
      ? item.parentItem
      : null;
  }
  return item.isRegularItem() ? item : null;
}

export function getItemTitle(item: Zotero.Item): string {
  const title = String(item.getField("title") || "").trim();
  if (title) return title;
  const fallback = String((item as any).getDisplayTitle?.() || "").trim();
  if (fallback) return fallback;
  return item.key;
}

function getSelectedPdfAttachment(): Zotero.Item | null {
  const pane = Zotero.getActiveZoteroPane();
  const selected = pane?.getSelectedItems() || [];
  if (!selected.length) {
    return null;
  }
  const item = selected[0];
  if (item?.isAttachment() && item.isPDFAttachment()) {
    return item;
  }
  return null;
}

export async function getPdfAttachmentForItem(
  item: Zotero.Item,
): Promise<Zotero.Item | null> {
  if (item.isAttachment()) {
    return item.isPDFAttachment() ? item : null;
  }
  const best = await item.getBestAttachment();
  if (best && best.isPDFAttachment()) {
    return best;
  }
  const attachments = item.getAttachments();
  for (const id of attachments) {
    const att = Zotero.Items.get(id);
    if (att && att.isAttachment() && att.isPDFAttachment()) {
      return att;
    }
  }
  return null;
}

export const MINERU_NOTE_TAG = "文献解析";

async function createItemNote(parentItem: Zotero.Item) {
  const noteItem = new Zotero.Item("note");
  noteItem.libraryID = parentItem.libraryID;
  noteItem.parentID = parentItem.id;
  await noteItem.saveTx();
  return noteItem;
}

export async function discardItemNote(
  noteItem: Zotero.Item,
  attachmentIDs: number[],
): Promise<void> {
  const ours = new Set(attachmentIDs);
  for (const attachmentID of attachmentIDs) {
    const attachment = Zotero.Items.get(attachmentID);
    if (!attachment) continue;
    await attachment.eraseTx().catch((error) => {
      Zotero.debug(
        `[Mineru Parse] Failed to discard image attachment: ${error}`,
      );
    });
  }
  if (!noteItem.id) return;

  const foreignAttachments = noteItem
    .getAttachments()
    .filter((attachmentID) => !ours.has(attachmentID));
  if (foreignAttachments.length) {
    // Never delete a note that holds attachments we didn't create.
    try {
      noteItem.setNote("");
      await noteItem.saveTx();
    } catch (error) {
      Zotero.debug(`[Mineru Parse] Failed to clear temporary note: ${error}`);
    }
    return;
  }

  await noteItem.eraseTx().catch((error) => {
    Zotero.debug(`[Mineru Parse] Failed to discard temporary note: ${error}`);
  });
}

async function importIntoNewNote(
  betterNotes: any,
  parentItem: Zotero.Item,
  mdPath: string,
  options: ImportOptions,
): Promise<ImportResult> {
  const noteItem = await createItemNote(parentItem);
  try {
    return await importMarkdownToNote(betterNotes, noteItem, mdPath, options);
  } catch (error) {
    await discardItemNote(noteItem, options.createdAttachmentIDs || []);
    throw error;
  }
}

async function importMarkdownToNote(
  betterNotes: any,
  noteItem: Zotero.Item,
  mdPath: string,
  options: ImportOptions = {},
): Promise<ImportResult> {
  throwIfCancelled(options.shouldCancel);
  const timingStart = Date.now();
  let timingLast = timingStart;
  const logTiming = (step: string) => {
    const now = Date.now();
    Zotero.debug(
      `[Mineru Parse][timing] ${step} +${now - timingLast}ms total=${
        now - timingStart
      }ms`,
    );
    timingLast = now;
  };

  const exists = await IOUtils.exists(mdPath);
  if (!exists) {
    throw new Error(`未找到解析结果文件: ${mdPath}`);
  }
  logTiming("md-path-ready");

  const progressStart =
    typeof options.progressStart === "number" ? options.progressStart : 0;
  const progressEnd =
    typeof options.progressEnd === "number" ? options.progressEnd : 100;
  const progressSpan = Math.max(0, progressEnd - progressStart);

  const updateProgress = async (
    text?: string,
    value?: number,
  ): Promise<void> => {
    throwIfCancelled(options.shouldCancel);
    if (!options.progress) {
      return;
    }
    const progressValue =
      typeof value === "number"
        ? Math.min(progressEnd, Math.max(progressStart, value))
        : value;
    options.progress.changeLine({ text, progress: progressValue });
    await Zotero.Promise.delay(0);
  };

  // 阶段 1：读取 Markdown 文件
  const contentRaw = (await Zotero.File.getContentsAsync(
    mdPath,
    "utf-8",
  )) as string;
  throwIfCancelled(options.shouldCancel);
  logTiming("read-md");
  await updateProgress(getString("status-importing"), progressStart);

  // 阶段 2：使用 Better Notes 的 md2html 转换
  if (!betterNotes.api?.convert?.md2html) {
    throw new Error("Better Notes API 不完整，无法导入 Markdown");
  }

  const content = stripBeforeFirstHeading(contentRaw);
  let htmlContent = await betterNotes.api.convert.md2html(content);
  throwIfCancelled(options.shouldCancel);
  logTiming("md2html");

  const convertProgressEnd = progressStart + Math.round(progressSpan * 0.15);
  await updateProgress(getString("status-importing"), convertProgressEnd);

  // 阶段 3：提取图片路径并准备导入任务
  // fileDir 使用 PathUtils.parent（与 BN 的 getMDStatus 一致）
  const fileDir = PathUtils.parent(mdPath) || "";
  const imageSrcs = extractImagePathsFromHtml(htmlContent);
  const imageTasks = prepareImageTasks(imageSrcs, fileDir);
  logTiming(`prepare-images (${imageTasks.length} images)`);
  throwIfCancelled(options.shouldCancel);

  // 阶段 4：高性能批量导入图片
  const imageProgressStart = convertProgressEnd;
  const imageProgressEnd = progressStart + Math.round(progressSpan * 0.9);
  const imageProgressSpan = imageProgressEnd - imageProgressStart;

  const importResult = {
    pendingImages: imageTasks.length,
    remainingImages: 0,
  };

  if (imageTasks.length > 0) {
    throwIfCancelled(options.shouldCancel);
    const batchResult = await batchImportImages(noteItem, imageTasks, {
      concurrency: 8,
      onProgress: (done, total, phase) => {
        const ratio = total > 0 ? done / total : 0;
        let phaseOffset = 0;
        let phaseSpan = imageProgressSpan;

        if (phase === "reading") {
          phaseSpan = imageProgressSpan * 0.4;
        } else if (phase === "importing") {
          phaseOffset = imageProgressSpan * 0.4;
          phaseSpan = imageProgressSpan * 0.6;
        }

        const progress = Math.round(
          imageProgressStart + phaseOffset + ratio * phaseSpan,
        );
        const phaseText =
          phase === "reading"
            ? getString("status-reading-images")
            : getString("status-importing-images");
        updateProgress(`${phaseText} (${done}/${total})`, progress);
      },
    });
    logTiming(
      `batch-import (${batchResult.successCount}/${batchResult.totalCount})`,
    );
    options.createdAttachmentIDs?.push(...batchResult.attachmentIDs);
    throwIfCancelled(options.shouldCancel);

    // 阶段 5：替换 HTML 中的图片路径为附件引用
    htmlContent = replaceImageSrcs(htmlContent, batchResult.srcToKey);
    logTiming("replace-image-srcs");

    importResult.remainingImages = batchResult.failed.length;
    if (batchResult.failed.length > 0) {
      Zotero.debug(
        `[Mineru Parse] Failed to import ${batchResult.failed.length} images: ${JSON.stringify(batchResult.failed)}`,
      );
    }
  }

  await updateProgress(getString("status-importing"), imageProgressEnd);
  throwIfCancelled(options.shouldCancel);

  // 阶段 6：保存笔记
  const noteStatus = betterNotes.api?.sync?.getNoteStatus?.(noteItem.id) || {
    meta: '<div data-schema-version="9">',
    tail: "</div>",
  };

  noteItem.setNote(
    `${noteStatus.meta}${htmlContent}${noteStatus.tail || "</div>"}`,
  );
  noteItem.addTag(MINERU_NOTE_TAG, 0);
  await noteItem.saveTx({
    notifierData: {
      autoSyncDelay: Zotero.Notes.AUTO_SYNC_DELAY,
    },
  });
  logTiming("save-note");
  await updateProgress(getString("status-importing"), progressEnd);

  return importResult;
}

function getImportStatusText(result: ImportResult) {
  if (!result || result.remainingImages <= 0) {
    return getString("status-success");
  }
  return getString("status-images-pending", {
    args: { count: result.remainingImages },
  });
}

function getMineruPrefs(): MineruPrefs {
  return {
    model_version: String(getPref("model_version") || "pipeline"),
    is_ocr: Boolean(getPref("is_ocr")),
    enable_formula: Boolean(getPref("enable_formula")),
    enable_table: Boolean(getPref("enable_table")),
    language: String(getPref("language") || "ch"),
    page_ranges: String(getPref("page_ranges") || "").trim(),
    poll_interval_ms: Number(getPref("poll_interval_ms") || 3000),
    poll_timeout_ms: Number(getPref("poll_timeout_ms") || 900000),
  };
}

function getContentOptions(prefs: MineruPrefs): MineruContentOptions {
  return {
    model_version: prefs.model_version,
    is_ocr: prefs.is_ocr,
    enable_formula: prefs.enable_formula,
    enable_table: prefs.enable_table,
    language: prefs.language,
    page_ranges: prefs.page_ranges,
  };
}

function isSameContentOptions(
  cached: MineruContentOptions | undefined,
  current: MineruContentOptions,
): boolean {
  return Boolean(
    cached &&
    cached.model_version === current.model_version &&
    cached.is_ocr === current.is_ocr &&
    cached.enable_formula === current.enable_formula &&
    cached.enable_table === current.enable_table &&
    cached.language === current.language &&
    cached.page_ranges === current.page_ranges,
  );
}

async function createUploadUrl(
  token: string,
  fileName: string,
  dataId: string,
  prefs: ReturnType<typeof getMineruPrefs>,
) {
  const body: Record<string, any> = {
    files: [
      {
        name: fileName,
        data_id: dataId,
        is_ocr: prefs.is_ocr,
        page_ranges: prefs.page_ranges || undefined,
      },
    ],
    model_version: prefs.model_version,
    enable_formula: prefs.enable_formula,
    enable_table: prefs.enable_table,
    language: prefs.language,
  };
  if (!prefs.page_ranges) {
    delete body.files[0].page_ranges;
  }
  const res = await fetchJson<MineruUploadResponse>(
    `${API_BASE}/api/v4/file-urls/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (res.code !== 0) {
    throw new Error(`申请上传链接失败: ${res.msg || res.code}`);
  }
  const uploadUrl = res.data?.file_urls?.[0];
  const batchId = res.data?.batch_id;
  if (!uploadUrl || !batchId) {
    throw new Error("申请上传链接失败: 返回数据不完整");
  }
  return { uploadUrl, batchId };
}

async function uploadFile(uploadUrl: string, filePath: string) {
  const data = await IOUtils.read(filePath);
  const res = await fetch(uploadUrl, {
    method: "PUT",
    body: data,
  });
  if (!res.ok) {
    throw new Error(`文件上传失败: ${res.status}`);
  }
}

async function pollBatchResult(
  token: string,
  batchId: string,
  dataId: string,
  fileName: string,
  progress: ProgressLine,
  prefs: ReturnType<typeof getMineruPrefs>,
  shouldCancel?: () => boolean,
) {
  const start = Date.now();
  while (Date.now() - start < prefs.poll_timeout_ms) {
    if (shouldCancel?.()) {
      throw createCancelledError();
    }
    const res = await fetchJson<MineruBatchResult>(
      `${API_BASE}/api/v4/extract-results/batch/${batchId}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "*/*",
        },
      },
    );
    if (res.code !== 0) {
      throw new Error(`任务查询失败: ${res.msg || res.code}`);
    }
    const result =
      res.data?.extract_result?.find(
        (entry) => entry.data_id === dataId || entry.file_name === fileName,
      ) || res.data?.extract_result?.[0];
    if (!result) {
      throw new Error("任务查询失败: 未找到结果");
    }
    if (result.state === "done") {
      if (!result.full_zip_url) {
        throw new Error("任务完成但未返回下载链接");
      }
      return result.full_zip_url;
    }
    if (result.state === "failed") {
      throw new Error(`解析失败: ${result.err_msg || "未知原因"}`);
    }
    if (result.state === "pending") {
      progress.changeLine({ text: getString("status-queued"), progress: 40 });
    } else if (result.state === "running") {
      const extracted = result.extract_progress?.extracted_pages;
      const total = result.extract_progress?.total_pages;
      if (
        typeof extracted === "number" &&
        typeof total === "number" &&
        total > 0
      ) {
        const ratio = Math.min(1, Math.max(0, extracted / total));
        const percent = 40 + Math.round(ratio * 20);
        progress.changeLine({
          text: getString("status-running-progress", {
            args: { current: extracted, total },
          }),
          progress: percent,
        });
      } else {
        progress.changeLine({
          text: getString("status-running"),
          progress: 55,
        });
      }
    } else if (result.state === "converting") {
      progress.changeLine({
        text: getString("status-converting"),
        progress: 60,
      });
    }
    await Zotero.Promise.delay(prefs.poll_interval_ms);
  }
  throw new Error("任务超时，请稍后重试");
}

function createCancelledError(): Error {
  const error = new Error(getString("error-cancelled")) as Error & {
    code?: string;
  };
  error.name = "CancelledError";
  error.code = CANCEL_ERROR_CODE;
  return error;
}

export function isCancelError(error: unknown): boolean {
  if (error instanceof Error) {
    const code = (error as Error & { code?: string }).code;
    if (error.name === "CancelledError" || code === CANCEL_ERROR_CODE) {
      return true;
    }
    return isCancelErrorMessage(error.message || "");
  }
  if (typeof error === "string") {
    return isCancelErrorMessage(error);
  }
  return false;
}

export function isCancelErrorMessage(message: string): boolean {
  const lower = String(message || "").toLowerCase();
  return (
    lower.includes("cancelled") ||
    lower.includes("canceled") ||
    message.includes("已取消")
  );
}

async function confirmLargePdfBeforeUpload(
  item: Zotero.Item,
  pdfAttachment: Zotero.Item,
  options: ParseOptions,
  callbacks?: ParseCallbacks,
): Promise<void> {
  const pageCount = await getPdfPageCount(pdfAttachment);
  if (!pageCount) {
    Zotero.debug(
      `[Mineru Parse] Page count unavailable for attachment ${pdfAttachment.id}; continue parsing`,
    );
    return;
  }
  if (pageCount <= LARGE_PDF_PAGE_THRESHOLD) {
    return;
  }

  const source = options.source || "manual";
  const context: LargePdfConfirmContext = {
    item,
    pdfAttachment,
    pageCount,
    threshold: LARGE_PDF_PAGE_THRESHOLD,
    source,
  };
  const confirmed = callbacks?.confirmLargePdf
    ? await callbacks.confirmLargePdf(context)
    : defaultLargePdfConfirm(context);
  if (!confirmed) {
    throw createCancelledError();
  }
}

async function getPdfPageCount(
  pdfAttachment: Zotero.Item,
): Promise<number | null> {
  try {
    const pageInfo = await Zotero.FullText.getPages(pdfAttachment.id);
    const total = Number(pageInfo && (pageInfo as { total?: number }).total);
    if (Number.isFinite(total) && total > 0) {
      return Math.round(total);
    }
  } catch (error) {
    Zotero.debug(
      `[Mineru Parse] getPages failed for attachment ${pdfAttachment.id}: ${error}`,
    );
  }

  const fieldValue = Number(pdfAttachment.getField("numPages"));
  if (Number.isFinite(fieldValue) && fieldValue > 0) {
    return Math.round(fieldValue);
  }
  return null;
}

function defaultLargePdfConfirm(context: LargePdfConfirmContext): boolean {
  const title = getItemTitle(context.item);
  const header = getString("large-pdf-confirm-title");
  const body = getString("large-pdf-confirm-body", {
    args: {
      title,
      pages: context.pageCount,
      threshold: context.threshold,
    },
  });
  return Zotero.getMainWindow().confirm(`${header}\n\n${body}`);
}

async function downloadFile(url: string) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`下载失败: ${res.status}`);
  }
  return await res.arrayBuffer();
}

async function createTempDir(dataId: string) {
  const baseDir = await getCacheBaseDir();
  const dir = PathUtils.join(baseDir, `${config.addonRef}-${dataId}`);
  await ensureDir(dir);
  return dir;
}

async function getCacheBaseDir() {
  const customDir = String(getPref("cache_dir") || "").trim();
  if (customDir) {
    try {
      await ensureDir(customDir);
      return customDir;
    } catch (error) {
      Zotero.debug(`[Mineru Parse] Cache dir not available: ${error}`);
    }
  }
  return Zotero.getTempDirectory().path;
}

async function extractMarkdown(zipBuffer: ArrayBuffer, outputDir: string) {
  const files = unzipSync(new Uint8Array(zipBuffer));
  const mdCandidates: string[] = [];
  const createdDirs = new Set<string>();

  const ensureDirOnce = async (dir: string) => {
    if (createdDirs.has(dir)) return;
    await ensureDir(dir);
    createdDirs.add(dir);
  };

  for (const [entryPath, data] of Object.entries(files)) {
    const segments = normalizeZipEntryPath(entryPath);
    if (!segments.length) {
      if (entryPath && !entryPath.endsWith("/")) {
        throw new Error("压缩包包含不安全的路径，已中止解压");
      }
      continue;
    }
    if (entryPath.endsWith("/")) {
      await ensureDirOnce(PathUtils.join(outputDir, ...segments));
      continue;
    }
    const outPath = PathUtils.join(outputDir, ...segments);
    const parentDir = PathUtils.parent(outPath);
    if (parentDir) {
      await ensureDirOnce(parentDir);
    }
    await IOUtils.write(outPath, data);
    if (entryPath.toLowerCase().endsWith(".md")) {
      mdCandidates.push(segments.join("/"));
    }
  }
  const selected = selectMarkdown(mdCandidates);
  if (!selected) {
    throw new Error("未找到 Markdown 结果文件");
  }
  return PathUtils.join(outputDir, ...selected.split("/"));
}

function selectMarkdown(paths: string[]) {
  if (!paths.length) {
    return "";
  }
  const preferred = paths.find((p) => {
    const normalized = p.replace(/\\/g, "/").toLowerCase();
    return /(^|\/)markdown\//.test(normalized);
  });
  return (
    preferred ||
    paths
      .slice()
      .sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }))[0]
  );
}

function normalizeZipEntryPath(entryPath: string): string[] {
  const normalized = entryPath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!normalized) {
    return [];
  }
  if (normalized.startsWith("/") || normalized.startsWith("\\")) {
    return [];
  }
  if (/^[a-zA-Z]:/.test(normalized)) {
    return [];
  }
  const segments = normalized.split("/").filter(Boolean);
  if (!segments.length) {
    return [];
  }
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return [];
  }
  return segments;
}

async function fetchJson<T>(url: string, options: RequestInit): Promise<T> {
  const res = await fetch(url, options);
  if (!res.ok) {
    throw new Error(`请求失败: ${res.status}`);
  }
  return (await res.json()) as T;
}

async function ensureDir(path: string) {
  await IOUtils.makeDirectory(path, {
    createAncestors: true,
    ignoreExisting: true,
  });
}

function alertMain(message: string) {
  Zotero.getMainWindow().alert(message);
}

async function findCachedMarkdown(info: {
  itemKey: string;
  attachmentKey: string;
  attachmentSize?: number;
  attachmentMtime?: number;
  options: MineruContentOptions;
}) {
  const baseDir = await getCacheBaseDir();
  if (!(await IOUtils.exists(baseDir))) {
    return "";
  }

  const cachePrefix = `${config.addonRef}-`;
  let bestPath = "";
  let bestScore = -1;
  const entries = await IOUtils.getChildren(baseDir).catch(() => []);

  for (const entry of entries) {
    if (!PathUtils.filename(entry).startsWith(cachePrefix)) {
      continue;
    }

    const stat = await IOUtils.stat(entry).catch(() => null);
    if (!stat || stat.type !== "directory") {
      continue;
    }

    const meta = await readCacheMetadata(entry);
    if (!meta) {
      continue;
    }
    if (
      meta.itemKey !== info.itemKey ||
      meta.attachmentKey !== info.attachmentKey ||
      !isSameAttachment(meta, info) ||
      !isSameContentOptions(meta.options, info.options)
    ) {
      continue;
    }
    if (meta.mdPath && (await IOUtils.exists(meta.mdPath))) {
      const score = meta.createdAt || stat.lastModified || 0;
      if (score > bestScore) {
        bestScore = score;
        bestPath = meta.mdPath;
      }
    }
  }

  return bestPath;
}

async function readCacheMetadata(dir: string): Promise<CacheMetadata | null> {
  const metaPath = PathUtils.join(dir, "cache-info.json");
  if (!(await IOUtils.exists(metaPath))) {
    return null;
  }
  try {
    const data = (await IOUtils.readJSON(metaPath)) as CacheMetadata;
    if (!data?.mdPath) {
      return null;
    }
    return data;
  } catch (error) {
    Zotero.debug(`[Mineru Parse] Read cache metadata failed: ${error}`);
    return null;
  }
}

function isSameAttachment(
  meta: { attachmentSize?: number; attachmentMtime?: number },
  info: { attachmentSize?: number; attachmentMtime?: number },
) {
  const sizeMatch =
    typeof meta.attachmentSize !== "number" ||
    typeof info.attachmentSize !== "number" ||
    meta.attachmentSize === info.attachmentSize;
  const mtimeMatch =
    typeof meta.attachmentMtime !== "number" ||
    typeof info.attachmentMtime !== "number" ||
    meta.attachmentMtime === info.attachmentMtime;
  return sizeMatch && mtimeMatch;
}

async function writeCacheMetadata(dir: string, meta: CacheMetadata) {
  const metaPath = PathUtils.join(dir, "cache-info.json");
  try {
    await IOUtils.writeJSON(metaPath, meta);
  } catch (error) {
    Zotero.debug(`[Mineru Parse] Write cache metadata failed: ${error}`);
  }
}

export type CacheSummary = {
  entries: number;
  bytes: number;
};

type CacheEntry = {
  path: string;
  size: number;
  created: number;
};

async function listCacheEntries(): Promise<CacheEntry[]> {
  const baseDir = await getCacheBaseDir();
  if (!(await IOUtils.exists(baseDir))) return [];

  const entries: CacheEntry[] = [];
  const children = await IOUtils.getChildren(baseDir).catch(() => []);
  for (const child of children) {
    if (!PathUtils.filename(child).startsWith(`${config.addonRef}-`)) continue;
    const stat = await IOUtils.stat(child).catch(() => null);
    if (!stat || stat.type !== "directory") continue;
    const meta = await readCacheMetadata(child);
    if (!meta) continue;
    entries.push({
      path: child,
      size: await directorySize(child),
      created: meta.createdAt || stat.lastModified || 0,
    });
  }
  return entries;
}

function summarizeCache(entries: CacheEntry[]): CacheSummary {
  return {
    entries: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
  };
}

export async function getCacheSummary(): Promise<CacheSummary> {
  return summarizeCache(await listCacheEntries());
}

export async function clearCache(): Promise<CacheSummary> {
  const entries = await listCacheEntries();
  const summary = summarizeCache(entries);
  for (const entry of entries) {
    await IOUtils.remove(entry.path, {
      recursive: true,
      ignoreAbsent: true,
    }).catch((error) => {
      Zotero.debug(
        `[Mineru Parse] Failed to clear cache ${entry.path}: ${error}`,
      );
    });
  }
  return summary;
}

async function directorySize(dir: string): Promise<number> {
  let bytes = 0;
  const queue = [dir];
  while (queue.length) {
    const current = queue.pop();
    if (!current) continue;
    const children = await IOUtils.getChildren(current).catch(() => []);
    for (const child of children) {
      const stat = await IOUtils.stat(child).catch(() => null);
      if (!stat) continue;
      if (stat.type === "directory") {
        queue.push(child);
      } else if (typeof stat.size === "number") {
        bytes += stat.size;
      }
    }
  }
  return bytes;
}

export async function enforceCacheLimit(protectedDir?: string): Promise<void> {
  const limitMB = Number(getPref("cache_max_mb") || 512);
  const limitBytes =
    Number.isFinite(limitMB) && limitMB > 0
      ? limitMB * 1024 * 1024
      : 512 * 1024 * 1024;
  const allEntries = await listCacheEntries();
  let total = allEntries.reduce((sum, entry) => sum + entry.size, 0);
  if (total <= limitBytes) return;

  const entries = allEntries.filter((entry) => entry.path !== protectedDir);
  entries.sort((a, b) => a.created - b.created);
  for (const entry of entries) {
    if (total <= limitBytes) break;
    try {
      await IOUtils.remove(entry.path, {
        recursive: true,
        ignoreAbsent: true,
      });
      total -= entry.size;
    } catch (error) {
      Zotero.debug(
        `[Mineru Parse] Failed to evict cache ${entry.path}: ${error}`,
      );
    }
  }
}

// 裁剪第一个 Markdown 标题之前的噪声内容（页眉、页码、DOI 等）
// 使笔记显示标题为论文真正标题
function stripBeforeFirstHeading(md: string): string {
  const idx = md.search(/^#{1,6}\s/m);
  return idx > 0 ? md.slice(idx) : md;
}

/** 检查条目是否已有 MinerU 解析笔记 */
export function hasExistingParsedNote(item: Zotero.Item): boolean {
  if (!item.isRegularItem()) return false;
  const noteIDs = item.getNotes();
  return noteIDs.some((id) => {
    const note = Zotero.Items.get(id);
    if (!note) return false;
    return (
      note.isNote() && note.getTags().some((t) => t.tag === MINERU_NOTE_TAG)
    );
  });
}
