import { assert } from "chai";
import { config } from "../package.json";
import {
  clearCache,
  discardItemNote,
  enforceCacheLimit,
  getCacheSummary,
  hasExistingParsedNote,
  parseItem,
} from "../src/modules/parse";
import { prepareImageTasks } from "../src/modules/imageImporter";
import { setPref } from "../src/utils/prefs";

Object.assign(globalThis, {
  addon: {
    data: {
      config,
    },
  },
});

const DEFAULT_OPTIONS = {
  model_version: "pipeline",
  is_ocr: false,
  enable_formula: true,
  enable_table: true,
  language: "ch",
  page_ranges: "",
};

type Fixture = {
  item: Zotero.Item;
  attachment: Zotero.Item;
  filePath: string;
  cacheBase: string;
};

const cleanupPaths: string[] = [];
let fixtureCounter = 0;
const originalFetch = globalThis.fetch;

function installBetterNotes(markdownToHtml: (md: string) => Promise<string>) {
  Object.assign(Zotero, {
    BetterNotes: {
      api: {
        convert: {
          md2html: markdownToHtml,
        },
      },
    },
  });
}

async function createFixture(): Promise<Fixture> {
  const suffix = `${Date.now()}-${fixtureCounter++}`;
  const root = PathUtils.join(
    Zotero.getTempDirectory().path,
    `mineru-parse-test-${suffix}`,
  );
  const cacheBase = PathUtils.join(root, "cache");
  cleanupPaths.push(root);
  await IOUtils.makeDirectory(cacheBase, {
    createAncestors: true,
    ignoreExisting: true,
  });

  const filePath = PathUtils.join(root, "paper.pdf");
  await IOUtils.write(
    filePath,
    new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"),
  );

  const item = new Zotero.Item("book");
  item.libraryID = Zotero.Libraries.userLibraryID;
  await item.saveTx();
  const attachment = await Zotero.Attachments.importFromFile({
    file: filePath,
    parentItemID: item.id,
  });
  if (!attachment) {
    throw new Error("Failed to create PDF fixture");
  }

  setPref("cache_dir", cacheBase);
  setPref("token", "");
  setPref("model_version", DEFAULT_OPTIONS.model_version);
  setPref("is_ocr", DEFAULT_OPTIONS.is_ocr);
  setPref("enable_formula", DEFAULT_OPTIONS.enable_formula);
  setPref("enable_table", DEFAULT_OPTIONS.enable_table);
  setPref("language", DEFAULT_OPTIONS.language);
  setPref("page_ranges", DEFAULT_OPTIONS.page_ranges);
  return { item, attachment, filePath, cacheBase };
}

async function writeCache(
  fixture: Fixture,
  metadata: Record<string, unknown>,
): Promise<void> {
  const storedPath = await fixture.attachment.getFilePathAsync();
  if (!storedPath) {
    throw new Error("Failed to resolve stored PDF fixture");
  }
  const stat = await IOUtils.stat(storedPath);
  const cacheDir = PathUtils.join(
    fixture.cacheBase,
    `MineruParse-${fixture.item.key}-cached`,
  );
  await IOUtils.makeDirectory(cacheDir, {
    createAncestors: true,
    ignoreExisting: true,
  });
  const mdPath = PathUtils.join(cacheDir, "full.md");
  await IOUtils.write(
    mdPath,
    new TextEncoder().encode("# Parsed title\n\nBody\n"),
  );
  await IOUtils.writeJSON(PathUtils.join(cacheDir, "cache-info.json"), {
    itemKey: fixture.item.key,
    attachmentKey: fixture.attachment.key,
    attachmentSize: stat.size,
    attachmentMtime: stat.lastModified,
    mdPath,
    createdAt: Date.now(),
    ...metadata,
  });
}

async function writeLegacyCache(fixture: Fixture): Promise<void> {
  const cacheDir = PathUtils.join(
    fixture.cacheBase,
    `MineruParse-${fixture.item.key}-legacy`,
  );
  await IOUtils.makeDirectory(cacheDir, {
    createAncestors: true,
    ignoreExisting: true,
  });
  await IOUtils.write(
    PathUtils.join(cacheDir, "full.md"),
    new TextEncoder().encode("# Legacy title\n"),
  );
}

async function expectTokenError(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.match(message, /token/i);
    return;
  }
  assert.fail("Expected a cache miss and missing-token error");
}

describe("parse cache and note commit safety", function () {
  this.timeout(20_000);

  beforeEach(function () {
    installBetterNotes(async (md) => `<p>${md}</p>`);
  });

  afterEach(async function () {
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(Zotero, "BetterNotes");
    setPref("cache_dir", "");
    setPref("page_ranges", "");
    while (cleanupPaths.length) {
      const path = cleanupPaths.pop();
      if (path && path.startsWith(Zotero.getTempDirectory().path)) {
        await IOUtils.remove(path, {
          recursive: true,
          ignoreAbsent: true,
        }).catch((error) => {
          Zotero.debug(
            `[Mineru Parse] test cleanup failed for ${path}: ${error}`,
          );
        });
      }
    }
  });

  it("does not trust a cache directory without metadata", async function () {
    const fixture = await createFixture();
    await writeLegacyCache(fixture);
    await expectTokenError(parseItem(fixture.item, fixture.attachment));
  });

  it("treats old metadata without parse options as a cache miss", async function () {
    const fixture = await createFixture();
    await writeCache(fixture, {});
    await expectTokenError(parseItem(fixture.item, fixture.attachment));
  });

  it("does not reuse results after page ranges change", async function () {
    const fixture = await createFixture();
    await writeCache(fixture, { options: DEFAULT_OPTIONS });
    setPref("page_ranges", "1-5");
    await expectTokenError(parseItem(fixture.item, fixture.attachment));
  });

  it("does not mark a failed note import as parsed", async function () {
    const fixture = await createFixture();
    await writeCache(fixture, { options: DEFAULT_OPTIONS });
    let conversionAttempted = false;
    installBetterNotes(async () => {
      conversionAttempted = true;
      throw new Error("conversion failed");
    });

    try {
      await parseItem(fixture.item, fixture.attachment);
    } catch {
      // Expected conversion failure.
    }
    assert.isTrue(conversionAttempted);
    assert.isFalse(hasExistingParsedNote(fixture.item));
  });

  it("marks the note as parsed only after a successful import", async function () {
    const fixture = await createFixture();
    await writeCache(fixture, { options: DEFAULT_OPTIONS });
    await parseItem(fixture.item, fixture.attachment);
    assert.isTrue(hasExistingParsedNote(fixture.item));
  });

  it("removes temporary note and images when the import fails", async function () {
    const fixture = await createFixture();
    const cacheDir = PathUtils.join(
      fixture.cacheBase,
      `MineruParse-${fixture.item.key}-images`,
    );
    await IOUtils.makeDirectory(cacheDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await IOUtils.makeDirectory(PathUtils.join(cacheDir, "images"), {
      createAncestors: true,
      ignoreExisting: true,
    });
    await IOUtils.write(
      PathUtils.join(cacheDir, "images", "figure.png"),
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    const mdPath = PathUtils.join(cacheDir, "full.md");
    await IOUtils.write(
      mdPath,
      new TextEncoder().encode("# Title\n\n![fig](images/figure.png)\n"),
    );
    const storedPath = await fixture.attachment.getFilePathAsync();
    const stat = await IOUtils.stat(storedPath!);
    await IOUtils.writeJSON(PathUtils.join(cacheDir, "cache-info.json"), {
      itemKey: fixture.item.key,
      attachmentKey: fixture.attachment.key,
      attachmentSize: stat.size,
      attachmentMtime: stat.lastModified,
      options: DEFAULT_OPTIONS,
      mdPath,
      createdAt: Date.now(),
    });
    let saveAttempted = false;
    installBetterNotes(async (md) => `<p>${md}</p>`);
    const originalSetNote = Zotero.Item.prototype.setNote;
    Zotero.Item.prototype.setNote = function (_note: string) {
      saveAttempted = true;
      throw new Error("save failed");
    };

    try {
      await parseItem(fixture.item, fixture.attachment);
    } catch {
      // Expected save failure.
    } finally {
      Zotero.Item.prototype.setNote = originalSetNote;
    }

    assert.isTrue(saveAttempted);
    assert.isFalse(hasExistingParsedNote(fixture.item));
    const notes = fixture.item
      .getNotes()
      .map((id) => Zotero.Items.get(id))
      .filter((note): note is Zotero.Item => Boolean(note?.isNote()));
    assert.lengthOf(notes, 0);
    assert.lengthOf(fixture.item.getAttachments(), 1);
  });

  it("removes temporary note when parsing is cancelled before save", async function () {
    const fixture = await createFixture();
    const cacheDir = PathUtils.join(
      fixture.cacheBase,
      `MineruParse-${fixture.item.key}-cancel`,
    );
    await IOUtils.makeDirectory(cacheDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    const mdPath = PathUtils.join(cacheDir, "full.md");
    await IOUtils.write(
      mdPath,
      new TextEncoder().encode("# Cancelled title\n"),
    );
    const storedPath = await fixture.attachment.getFilePathAsync();
    const stat = await IOUtils.stat(storedPath!);
    await IOUtils.writeJSON(PathUtils.join(cacheDir, "cache-info.json"), {
      itemKey: fixture.item.key,
      attachmentKey: fixture.attachment.key,
      attachmentSize: stat.size,
      attachmentMtime: stat.lastModified,
      options: DEFAULT_OPTIONS,
      mdPath,
      createdAt: Date.now(),
    });

    let cancelled = false;
    installBetterNotes(async (md) => {
      cancelled = true;
      return `<p>${md}</p>`;
    });

    try {
      await parseItem(
        fixture.item,
        fixture.attachment,
        {},
        {
          shouldCancel: () => cancelled,
        },
      );
    } catch {
      // Expected cancellation after Markdown conversion.
    }

    assert.isTrue(cancelled);
    assert.isFalse(hasExistingParsedNote(fixture.item));
    assert.lengthOf(fixture.item.getNotes(), 0);
  });

  it("reports and clears only MinerU cache directories", async function () {
    const cacheBase = PathUtils.join(
      Zotero.getTempDirectory().path,
      `mineru-cache-test-${Date.now()}-${Math.random()}`,
    );
    cleanupPaths.push(cacheBase);
    await IOUtils.makeDirectory(cacheBase, {
      createAncestors: true,
      ignoreExisting: true,
    });
    setPref("cache_dir", cacheBase);

    const mineruDir = PathUtils.join(cacheBase, "MineruParse-entry");
    const unrelated = PathUtils.join(cacheBase, "unrelated");
    await IOUtils.makeDirectory(PathUtils.join(mineruDir, "images"), {
      createAncestors: true,
      ignoreExisting: true,
    });
    const mdPath = PathUtils.join(mineruDir, "images", "figure.png");
    await IOUtils.write(mdPath, new Uint8Array([1, 2, 3, 4]));
    await IOUtils.writeJSON(PathUtils.join(mineruDir, "cache-info.json"), {
      itemKey: "test",
      attachmentKey: "test",
      mdPath,
      createdAt: Date.now(),
    });
    const lookalike = PathUtils.join(cacheBase, "MineruParse-manual");
    await IOUtils.makeDirectory(lookalike, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await IOUtils.write(
      PathUtils.join(lookalike, "keep.txt"),
      new TextEncoder().encode("keep"),
    );
    await IOUtils.makeDirectory(unrelated, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await IOUtils.write(
      PathUtils.join(unrelated, "keep.txt"),
      new TextEncoder().encode("keep"),
    );

    const before = await getCacheSummary();
    assert.equal(before.entries, 1);
    assert.isAtLeast(before.bytes, 4);

    await clearCache();
    assert.isTrue(await IOUtils.exists(unrelated));
    assert.isTrue(await IOUtils.exists(lookalike));
    assert.isFalse(await IOUtils.exists(mineruDir));
    assert.equal((await getCacheSummary()).entries, 0);
  });

  it("evicts old cache entries when the size limit is exceeded", async function () {
    const cacheBase = PathUtils.join(
      Zotero.getTempDirectory().path,
      `mineru-cache-limit-${Date.now()}-${Math.random()}`,
    );
    cleanupPaths.push(cacheBase);
    await IOUtils.makeDirectory(cacheBase, {
      createAncestors: true,
      ignoreExisting: true,
    });
    setPref("cache_dir", cacheBase);
    setPref("cache_max_mb", 1);

    const oldDir = PathUtils.join(cacheBase, "MineruParse-old");
    const newDir = PathUtils.join(cacheBase, "MineruParse-new");
    for (const [dir, createdAt] of [
      [oldDir, Date.now() - 60_000],
      [newDir, Date.now()],
    ] as const) {
      await IOUtils.makeDirectory(dir, {
        createAncestors: true,
        ignoreExisting: true,
      });
      const mdPath = PathUtils.join(dir, "full.md");
      await IOUtils.write(mdPath, new Uint8Array(600 * 1024));
      await IOUtils.writeJSON(PathUtils.join(dir, "cache-info.json"), {
        itemKey: "test",
        attachmentKey: "test",
        mdPath,
        createdAt,
      });
    }

    await enforceCacheLimit();
    assert.isFalse(await IOUtils.exists(oldDir));
    assert.isTrue(await IOUtils.exists(newDir));

    const currentDir = PathUtils.join(cacheBase, "MineruParse-current");
    await IOUtils.makeDirectory(currentDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    const currentMd = PathUtils.join(currentDir, "full.md");
    await IOUtils.write(currentMd, new Uint8Array(900 * 1024));
    await IOUtils.writeJSON(PathUtils.join(currentDir, "cache-info.json"), {
      itemKey: "current",
      attachmentKey: "current",
      mdPath: currentMd,
      createdAt: Date.now() + 60_000,
    });
    await enforceCacheLimit(currentDir);
    assert.isTrue(await IOUtils.exists(currentDir));
    assert.isFalse(await IOUtils.exists(newDir));
    assert.isBelow((await getCacheSummary()).bytes, 1024 * 1024);
  });

  it("preserves user images when discarding a temporary note", async function () {
    const fixture = await createFixture();
    const note = new Zotero.Item("note");
    note.libraryID = fixture.item.libraryID;
    note.parentID = fixture.item.id;
    await note.saveTx();
    const userImage = await Zotero.Attachments.importEmbeddedImage({
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      parentItemID: note.id,
    });
    assert.isOk(userImage);

    const noteID = note.id;
    await discardItemNote(note, []);

    assert.isOk(Zotero.Items.get(noteID), "temporary note should remain");
    assert.isOk(
      Zotero.Items.get(userImage.id),
      "user image should be preserved",
    );
  });

  it("does not propagate cleanup failures when user images remain", async function () {
    const fixture = await createFixture();
    const note = new Zotero.Item("note");
    note.libraryID = fixture.item.libraryID;
    note.parentID = fixture.item.id;
    await note.saveTx();
    const userImage = await Zotero.Attachments.importEmbeddedImage({
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      parentItemID: note.id,
    });
    const noteID = note.id;
    const originalSetNote = Zotero.Item.prototype.setNote;
    Zotero.Item.prototype.setNote = function (_note: string) {
      throw new Error("note cleanup failed");
    };

    let cleanupError: unknown;
    try {
      await discardItemNote(note, []);
    } catch (error) {
      cleanupError = error;
    } finally {
      Zotero.Item.prototype.setNote = originalSetNote;
    }

    assert.isUndefined(cleanupError, "cleanup failure should not escape");
    assert.isOk(Zotero.Items.get(noteID), "temporary note should remain");
    assert.isOk(Zotero.Items.get(userImage.id), "user image should remain");
  });

  describe("image path containment", function () {
    it("keeps images inside the result directory", function () {
      try {
        const fileDir = Zotero.getTempDirectory().path;
        const tasks = prepareImageTasks(["images/figure.png"], fileDir);
        assert.lengthOf(tasks, 1);
        assert.include(tasks[0].absolutePath, "figure.png");
      } catch (error) {
        assert.fail(
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        );
      }
    });

    it("rejects traversal and absolute image paths", function () {
      try {
        const fileDir = Zotero.getTempDirectory().path;
        const tasks = prepareImageTasks(
          [
            "../outside.png",
            "%2e%2e/outside.png",
            "/etc/outside.png",
            "C:\\outside.png",
            "\\\\server\\share\\outside.png",
          ],
          fileDir,
        );
        assert.deepEqual(tasks, []);
      } catch (error) {
        assert.fail(
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        );
      }
    });
  });
});
