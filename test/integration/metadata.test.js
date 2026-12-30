const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Emitter } = require("lumine");

let nextItem = 0;

function section(value) {
  return [{ id: "document", title: "Document", rows: [{ id: "value", label: "Value", value }] }];
}

function makeItem(options = {}) {
  const emitter = new Emitter();
  const uri = `metadata-spec://${++nextItem}`;
  const element = document.createElement("div");
  element.tabIndex = -1;
  let filePath = options.filePath;
  let value = options.value ?? "Current document";
  let revision = 0;
  const item = {
    element,
    destroyed: false,
    getTitle: () => options.title ?? "Example document",
    getURI: () => uri,
    getElement: () => element,
    getMetadata: mock.fn((request) => options.getMetadata?.(request) ?? section(value)),
    getPaneItemRevision: () => revision,
    onDidChangeMetadata: (callback) => emitter.on("metadata", callback),
    onDidChangePath: (callback) => emitter.on("path", callback),
    onDidSave: (callback) => emitter.on("save", callback),
    onDidDestroy: (callback) => emitter.on("destroy", callback),
    invalidate() {
      emitter.emit("metadata");
    },
    setValue(nextValue) {
      value = nextValue;
      this.invalidate();
    },
    replaceDocument() {
      revision++;
      this.invalidate();
    },
    setPath(nextPath) {
      filePath = nextPath;
      emitter.emit("path");
    },
    save() {
      emitter.emit("save");
    },
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      emitter.emit("destroy");
      emitter.dispose();
    },
  };
  if (Object.hasOwn(options, "filePath")) item.getPath = () => filePath;
  return item;
}

const waitForMetadata = (predicate) =>
  globalThis.conditionPromise(predicate, "metadata update", 3000, 5);

describe("Metadata inspector", () => {
  let main;
  let items;
  let gates;
  let leases;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    items = [];
    gates = [];
    leases = [];
    main = (await lumine.packages.activatePackage("metadata")).mainModule;
  });

  afterEach(async () => {
    for (const resolve of gates) resolve([]);
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("metadata");
    await lumine.workspace.discardEditorWindows();
    for (const item of items) {
      const pane = lumine.workspace.paneForItem(item);
      if (pane) await pane.destroyItem(item, true);
      else item.destroy();
    }
  });

  async function open(options = {}) {
    const item = makeItem(options);
    items.push(item);
    await lumine.workspace.open(item);
    return item;
  }

  function deferred() {
    const { promise, resolve } = Promise.withResolvers();
    gates.push(resolve);
    return { promise, resolve };
  }

  async function show(item) {
    const view = await main.showForItem(item);
    await waitForMetadata(() => !view.loading && !view.dirty);
    return view;
  }

  it("registers commands before constructing an inspector", () => {
    assert.equal(main.view, undefined);
    assert.equal(lumine.commands.canDispatch(lumine.workspace.getElement(), "metadata:show"), true);
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "metadata:toggle"),
      true,
    );
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "metadata:toggle-focus"),
      true,
    );
  });

  it("opens a serializable singleton pane item in the right dock", async () => {
    const item = await open();
    const view = await show(item);
    assert.equal(lumine.workspace.paneContainerForItem(view), lumine.workspace.getRightDock());
    assert.deepEqual(view.getAllowedLocations(), ["right", "left"]);
    assert.deepEqual(view.serialize(), { deserializer: "metadata/MetadataView" });
    assert.equal(main.deserializeMetadataView(), view);
    assert.equal(view.getSingletonKey(), "lumine://metadata");
    assert.ok(view.element.textContent.includes("Current document"));
    assert.equal(
      lumine.workspace.getModalPanels().some((panel) => panel.getItem() === view),
      false,
    );
  });

  it("scrolls readonly metadata through the shared navigation binding and excludes controls", async (t) => {
    const item = await open();
    const view = await show(item);
    const element = view.element;
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    item.setValue("Updated metadata");
    await waitForMetadata(() => element.textContent.includes("Updated metadata"));
    assert.equal(reveal.mock.callCount(), 0);
    const filler = document.createElement("div");
    filler.style.minHeight = "1200px";
    element.append(filler);
    element.style.height = "120px";
    element.style.maxHeight = "120px";
    element.scrollTop = 0;
    lumine.keymaps.loadBundledKeymaps();
    element.focus();
    const key = new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true });
    Object.defineProperty(key, "target", { value: element });
    lumine.keymaps.handleKeyboardEvent(key);
    assert.equal(key.defaultPrevented, true);
    assert.ok(element.scrollTop > 0);
    assert.deepEqual(globalThis.callArgs(reveal), [[element]]);
    const button = element.querySelector("button");
    assert.equal(lumine.commands.canDispatch(button, "core:move-down"), false);
    await lumine.commands.dispatch(button, "core:move-down");
    assert.equal(reveal.mock.callCount(), 1);
  });

  it("releases readonly navigation when the inspector closes", async () => {
    const view = await show(await open());
    const element = view.element;
    assert.equal(lumine.scrollbars.navigationBindings.has(element), true);
    await lumine.workspace.paneForItem(view).destroyItem(view, true);
    assert.equal(lumine.scrollbars.navigationBindings.has(element), false);
  });

  it("shows background text for no document or metadata and restores it after source destruction", async () => {
    const view = main.getView();
    await view.show();
    await waitForMetadata(() => !view.dirty && !view.loading);
    const empty = () => view.element.querySelector(".panel-empty-state");
    assert.equal(empty().textContent, "Open a document to inspect its metadata.");
    const item = await open({ getMetadata: () => [] });
    await show(item);
    assert.equal(empty().textContent, "No metadata available for this document.");
    assert.equal(
      view.element.querySelector(".metadata-document-title").textContent,
      "Example document",
    );
    item.getMetadata.mock.mockImplementation(() => section("Available metadata"));
    item.invalidate();
    await waitForMetadata(() => view.element.textContent.includes("Available metadata"));
    assert.equal(empty(), null);
    item.destroy();
    assert.equal(empty().textContent, "Open a document to inspect its metadata.");
  });

  it("keeps loading and failure statuses separate from the empty background", async () => {
    const gate = deferred();
    const item = await open({ getMetadata: () => gate.promise });
    const view = await main.showForItem(item);
    await waitForMetadata(() => item.getMetadata.mock.callCount() === 1 && view.loading);
    assert.equal(view.element.querySelector(".panel-empty-state"), null);
    assert.equal(view.element.querySelector(".dock-loading").textContent, "Loading metadata…");
    gate.resolve([]);
    await waitForMetadata(() => !view.loading);
    assert.equal(
      view.element.querySelector(".panel-empty-state").textContent,
      "No metadata available for this document.",
    );
    item.getMetadata.mock.mockImplementation(() => Promise.reject(new Error("Read failed")));
    item.invalidate();
    await waitForMetadata(() => Boolean(view.error));
    assert.equal(view.element.querySelector(".panel-empty-state"), null);
    assert.equal(
      view.element.querySelector(".metadata-status").textContent,
      "Document metadata could not be loaded.",
    );
  });

  it("queries metadata only while the inspector is visible", async (t) => {
    const item = await open();
    const subscribe = t.mock.method(item, "onDidChangeMetadata");
    const view = main.getView();
    await Promise.resolve();
    assert.equal(item.getMetadata.mock.callCount(), 0);
    assert.equal(subscribe.mock.callCount(), 0);
    await view.show();
    await waitForMetadata(() => item.getMetadata.mock.callCount() === 1 && !view.loading);
    assert.equal(subscribe.mock.callCount(), 1);
    view.hide();
    const render = t.mock.method(view, "render");
    const invalidate = t.mock.method(view, "invalidate");
    item.setValue("Changed while hidden");
    item.save();
    await Promise.resolve();
    assert.equal(item.getMetadata.mock.callCount(), 1);
    assert.equal(invalidate.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 0);
    await view.show();
    await waitForMetadata(() => view.element.textContent.includes("Changed while hidden"));
    assert.equal(item.getMetadata.mock.callCount(), 2);
    assert.equal(subscribe.mock.callCount(), 2);
    item.setValue("Live again");
    await waitForMetadata(() => view.element.textContent.includes("Live again"));
    assert.equal(item.getMetadata.mock.callCount(), 3);
  });

  it("toggles the same inspector and clears a source destroyed while hidden", async () => {
    const item = await open();
    const toggle = () => lumine.commands.dispatch(lumine.workspace.getElement(), "metadata:toggle");
    await toggle();
    const view = main.view;
    await waitForMetadata(() => view.element.textContent.includes("Current document"));
    await toggle();
    assert.equal(view.visible, false);
    item.destroy();
    assert.ok(view.source === null, "The hidden inspector must release a destroyed item");
    await toggle();
    assert.ok(main.view === view, "Toggle should reuse the inspector");
    assert.equal(view.visible, true);
    assert.ok(view.element.textContent.includes("Open a document"));
  });

  it("shows the final document in place on the first frame while disk details are pending", async (t) => {
    const saved = path.join(__dirname, "../../spec/fixtures", "saved.txt");
    const alternate = path.join(__dirname, "../../spec/fixtures", "alternate.txt");
    const next = await open({ filePath: alternate, title: "Next", value: "Next document" });
    const previous = await open({ filePath: saved, title: "Previous", value: "Previous document" });
    const gate = deferred();
    const details = { birthtime: new Date(500), birthtimeMs: 500, mtime: new Date(1000) };
    t.mock.method(main.getView(), "readSavedFile", async (file) => ({
      stat: { ...details, size: file === saved ? 12 : await gate.promise },
    }));
    const view = await show(previous);
    const value = () => view.element.querySelector('[data-row="value"]');
    const row = value();
    view.hide();
    const subscribe = t.mock.method(previous, "onDidChangeMetadata");
    const replace = t.mock.method(view.element, "replaceChildren");
    view.show();
    lumine.workspace.paneForItem(next).activateItem(next, { activatePane: true });
    next.element.focus();
    await waitForFrames(() => true, {
      frames: 1,
      description: "metadata after a dock and document switch",
    });
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(previous.getMetadata.mock.callCount(), 1);
    assert.equal(next.getMetadata.mock.callCount(), 1);
    assert.ok(document.activeElement === next.element, "Metadata must leave focus in the document");
    assert.ok(value() === row, "The new value should reuse the mounted row");
    assert.equal(row.textContent, "Next document");
    assert.equal(view.element.querySelector("h1").textContent, "Next");
    assert.equal(view.element.querySelector('[data-row="path"]').textContent, alternate);
    assert.equal(view.element.querySelector('[data-row="size"]').textContent, "—");
    assert.equal(view.element.ariaBusy, "true");
    assert.equal(replace.mock.callCount(), 0);
    const selection = document.getSelection();
    selection.setBaseAndExtent(row.firstChild, 13, row.firstChild, 5);
    try {
      gate.resolve(99);
      await waitForMetadata(() => !view.loading);
      assert.equal(view.element.querySelector('[data-row="size"]').textContent, "99 B");
      assert.equal(view.element.ariaBusy, "false");
      assert.equal(replace.mock.callCount(), 0);
      assert.equal(selection.toString(), "document");
      assert.equal(selection.anchorOffset, 13);
      assert.equal(selection.focusOffset, 5);
    } finally {
      selection.removeAllRanges();
    }
  });

  it("keeps a document selection when a delayed disk read returns fewer rows", async (t) => {
    const filePath = path.join(__dirname, "../../spec/fixtures", "saved.txt");
    const item = await open({ filePath, value: "Some selected text" });
    const view = main.getView();
    const selection = document.getSelection();
    let gate;
    t.mock.method(view, "readSavedFile", () => gate.promise);
    for (const [result, ids] of [
      [{ stat: { size: 12, mtime: new Date(500), birthtimeMs: 0 } }, ["path", "size", "modified"]],
      [{ error: { code: "ENOENT" } }, ["path", "status"]],
    ]) {
      gate = deferred();
      item.replaceDocument();
      view.show();
      await waitForFrames(() => view.element.querySelector('[data-row="created"]'), {
        frames: 1,
        description: "pending disk rows before a shorter response",
      });
      const selected = view.element.querySelector('[data-row="value"]').firstChild;
      selection.setBaseAndExtent(selected, 13, selected, 5);
      try {
        gate.resolve(result);
        await waitForMetadata(() => !view.loading);
        const rows = view.element.querySelectorAll('[data-section="metadata:file"] dd');
        assert.deepEqual(
          Array.from(rows, (row) => row.dataset.row),
          ids,
        );
        assert.ok(selection.anchorNode === selected, "The selected text should remain mounted");
        assert.equal(selection.toString(), "selected");
        assert.equal(selection.anchorOffset, 13);
        assert.equal(selection.focusOffset, 5);
      } finally {
        selection.removeAllRanges();
      }
    }
  });

  it("ignores an earlier read of the same item after a hide and immediate return", async () => {
    const gate = deferred();
    const item = await open({ getMetadata: () => gate.promise });
    const view = main.showForItem(item);
    await waitForMetadata(() => item.getMetadata.mock.callCount() === 1);
    const signal = item.getMetadata.mock.calls[0].arguments[0].signal;
    view.hide();
    item.getMetadata.mock.mockImplementation(() => section("Current result"));
    view.show();
    assert.equal(signal.aborted, true);
    await waitForMetadata(() => view.element.textContent.includes("Current result"));
    gate.resolve(section("Stale result"));
    await globalThis.flushMicrotasks(5);
    assert.equal(view.element.querySelector('[data-row="value"]').textContent, "Current result");
    assert.equal(item.getMetadata.mock.callCount(), 2);
  });

  it("keeps a completed empty page while the same document refreshes", async () => {
    const item = await open({ getMetadata: () => [] });
    const view = await show(item);
    const empty = view.element.querySelector(".panel-empty-state");
    const gate = deferred();
    item.getMetadata.mock.mockImplementation(() => gate.promise);
    item.invalidate();
    await waitForMetadata(() => view.loading);
    assert.ok(empty && empty.isConnected, "A refresh should keep the existing empty page");
    assert.ok(!view.element.querySelector(".dock-loading"), "A refresh must not flash the loader");
    gate.resolve(section("Ready"));
    await waitForMetadata(() => view.element.textContent.includes("Ready"));
  });

  it("discards late disk details after a replacement at the same path", async (t) => {
    const filePath = path.join(__dirname, "../../spec/fixtures", "saved.txt");
    const item = await open({ filePath, value: "First version" });
    const old = deferred();
    const replacement = deferred();
    let active = old;
    t.mock.method(main.getView(), "readSavedFile", () => active.promise);
    const view = main.showForItem(item);
    await waitForMetadata(() => view.element.textContent.includes("First version"));
    active = replacement;
    item.setValue("New version");
    item.replaceDocument();
    await waitForFrames(() => view.element.textContent.includes("New version"), {
      frames: 1,
      description: "replacement metadata before either disk read completes",
    });
    replacement.resolve({ stat: { size: 44, mtime: new Date(500), birthtimeMs: 0 } });
    await waitForMetadata(() => !view.loading);
    old.resolve({ stat: { size: 77, mtime: new Date(1000), birthtimeMs: 0 } });
    await globalThis.flushMicrotasks(5);
    assert.equal(view.element.querySelector('[data-row="size"]').textContent, "44 B");
    assert.equal(view.element.querySelector('[data-row="value"]').textContent, "New version");
  });

  it("retains a completed section until a refresh of the same document is ready", async () => {
    const item = await open({ value: "Old result" });
    const view = main.showForItem(item);
    await waitForMetadata(() => view.element.textContent.includes("Old result"));
    const original = view.element.querySelector(".metadata-section");
    const gate = deferred();
    item.getMetadata.mock.mockImplementation(() => gate.promise);
    item.invalidate();
    await waitForMetadata(() => view.loading);
    assert.ok(view.element.querySelector(".metadata-section") === original);
    assert.ok(original.textContent.includes("Old result"));
    gate.resolve(section("New result"));
    await waitForMetadata(() => view.element.textContent.includes("New result"));
    assert.ok(!view.element.textContent.includes("Old result"));
  });

  it("preserves selected values when only a neighboring metadata row changes", async () => {
    let lines = 20;
    const item = await open({
      getMetadata() {
        const [document] = section("Some selected text");
        document.rows.push({ id: "lines", label: "Lines", value: lines });
        return [document];
      },
    });
    const view = await show(item);
    const value = () => view.element.querySelector('[data-row="value"]');
    const selected = value().firstChild;
    const selection = document.getSelection();
    selection.setBaseAndExtent(selected, 5, selected, 13);
    try {
      lines = 21;
      item.invalidate();
      await waitForMetadata(
        () => view.element.querySelector('[data-row="lines"]')?.textContent === "21",
      );
      assert.equal(value().firstChild, selected);
      assert.equal(selection.toString(), "selected");
      item.getMetadata.mock.mockImplementation(() => section("New document shape"));
      item.invalidate();
      await waitForMetadata(() => value().textContent === "New document shape");
      assert.equal(view.element.querySelector('[data-row="lines"]'), null);
    } finally {
      selection.removeAllRanges();
    }
  });

  it("waits for the restored dock to reveal its contents before reading metadata", async () => {
    const item = await open();
    const dock = lumine.workspace.getRightDock();
    dock.beginInitialRestore({ visible: true, size: 250 });
    try {
      main.showForItem(item);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(dock.isVisible(), true);
      assert.equal(item.getMetadata.mock.callCount(), 0);
    } finally {
      dock.endInitialRestore();
    }
    await waitForMetadata(() => item.getMetadata.mock.callCount() === 1 && !main.view.loading);
  });

  it("keeps the remembered document while its own pane receives focus", async () => {
    const item = await open();
    const view = await show(item);
    lumine.workspace.paneForItem(view).activate();
    view.focus();
    assert.equal(view.source, item);
    assert.equal(view.isFocused(), true);
    view.unfocus();
    assert.equal(lumine.workspace.getCenter().getActivePaneItem(), item);
    assert.equal(view.source, item);
  });

  it("follows a newly activated document without taking focus", async () => {
    const first = await open({ value: "First document" });
    const view = await show(first);
    const second = await open({ value: "Second document" });
    second.element.focus();
    await waitForMetadata(() => view.element.textContent.includes("Second document"));
    assert.equal(view.source, second);
    assert.equal(document.activeElement, second.element);
  });

  it("aborts a source request and ignores its late response", async () => {
    const gate = deferred();
    const first = await open({ getMetadata: () => gate.promise });
    const view = await main.showForItem(first);
    await waitForMetadata(() => first.getMetadata.mock.callCount() === 1);
    const signal = first.getMetadata.mock.calls.at(-1).arguments[0].signal;
    const second = await open({ value: "New source" });
    await waitForMetadata(() => view.element.textContent.includes("New source"));
    assert.equal(signal.aborted, true);
    gate.resolve(section("Stale source"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(view.source, second);
    assert.ok(!view.element.textContent.includes("Stale source"));
  });

  it("refreshes a replacement document at the same item identity", async () => {
    const gate = deferred();
    let replacement = false;
    const item = await open({
      getMetadata: () => (replacement ? section("Replacement") : gate.promise),
    });
    const view = await main.showForItem(item);
    await waitForMetadata(() => item.getMetadata.mock.callCount() === 1);
    replacement = true;
    item.replaceDocument();
    await waitForMetadata(() => view.element.textContent.includes("Replacement"));
    gate.resolve(section("Discarded generation"));
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(!view.element.textContent.includes("Discarded generation"));
  });

  it("cancels pending metadata when its dock is hidden", async () => {
    const gate = deferred();
    const item = await open({ getMetadata: () => gate.promise });
    const view = await main.showForItem(item);
    await waitForMetadata(() => item.getMetadata.mock.callCount() === 1);
    const signal = item.getMetadata.mock.calls.at(-1).arguments[0].signal;
    lumine.workspace.getRightDock().hide();
    assert.equal(signal.aborted, true);
    gate.resolve(section("Hidden result"));
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(view.sections, []);
  });

  it("shows saved file details separately from current document properties", async () => {
    const filePath = path.join(__dirname, "../../spec/fixtures", "saved.txt");
    const item = await open({ filePath, value: "Unsaved content" });
    const view = await show(item);
    assert.equal(view.sections[0].id, "metadata:file");
    assert.ok(view.element.textContent.includes("File on Disk"));
    assert.ok(view.element.textContent.includes("Saved size"));
    assert.ok(view.element.textContent.includes("Saved modified"));
    assert.ok(view.element.textContent.includes("Unsaved content"));
    assert.equal(view.element.querySelector('[data-row="path"]').textContent, filePath);
  });

  it("refreshes file details after path changes and saves", async () => {
    const item = await open({ filePath: undefined });
    const view = await show(item);
    assert.ok(view.element.textContent.includes("Not saved"));
    const filePath = path.join(__dirname, "../../spec/fixtures", "saved.txt");
    item.setPath(filePath);
    await waitForMetadata(() => view.element.textContent.includes("Saved size"));
    const calls = item.getMetadata.mock.callCount();
    item.save();
    await waitForMetadata(() => item.getMetadata.mock.callCount() > calls && !view.loading);
    assert.equal(view.element.querySelector('[data-row="path"]').textContent, filePath);
  });

  it("keeps document metadata when the saved file is absent", async () => {
    const item = await open({ filePath: path.join(__dirname, "../../spec", "does-not-exist.txt") });
    const view = await show(item);
    assert.ok(view.element.textContent.includes("Not present on disk"));
    assert.ok(view.element.textContent.includes("Current document"));
  });

  it("preserves the file section when an item metadata query fails", async () => {
    const item = await open({
      filePath: undefined,
      getMetadata: () => Promise.reject(new Error("Read failed")),
    });
    const view = await show(item);
    assert.ok(view.element.textContent.includes("Not saved"));
    assert.ok(view.element.textContent.includes("Document metadata could not be loaded."));
  });

  it("renders metadata as text and rejects malformed scalar values", async () => {
    const item = await open({
      getMetadata: () => [
        {
          id: "safe",
          title: "<img src=x>",
          rows: [
            { id: "safe", label: "<script>", value: "<strong>Text only</strong>" },
            { id: "unsafe", label: "Object", value: { toString: () => "Unsafe" } },
            { id: "flag", label: "Flag", value: true },
            { id: "none", label: "Empty", value: null },
            { id: "size", label: "Size", value: 2048, format: "bytes" },
          ],
        },
      ],
    });
    const view = await show(item);
    assert.equal(view.element.querySelector("img, script, strong"), null);
    assert.ok(view.element.textContent.includes("<strong>Text only</strong>"));
    assert.ok(!view.element.textContent.includes("Unsafe"));
    assert.ok(!view.element.textContent.includes("Object"));
    assert.ok(view.element.textContent.includes("Yes"));
    assert.ok(view.element.textContent.includes("—"));
    assert.ok(view.element.textContent.includes("2 KiB"));
  });

  it("clears a destroyed source and cancels its request", async () => {
    const gate = deferred();
    const item = await open({ getMetadata: () => gate.promise });
    const view = await main.showForItem(item);
    await waitForMetadata(() => item.getMetadata.mock.callCount() === 1);
    const signal = item.getMetadata.mock.calls.at(-1).arguments[0].signal;
    item.destroy();
    assert.equal(signal.aborted, true);
    assert.equal(view.source, null);
    assert.ok(view.element.textContent.includes("Open a document"));
  });

  it("moves the same pane item and root between the side docks", async () => {
    const item = await open();
    const view = await show(item);
    const element = view.element;
    const leftPane = lumine.workspace.getLeftDock().getActivePane();
    const rightPane = lumine.workspace.paneForItem(view);
    await lumine.workspace.movePaneItem(view, { targetPane: leftPane });
    assert.equal(lumine.workspace.paneForItem(view), leftPane);
    assert.equal(view.source, item);
    assert.equal(view.element, element);
    assert.equal(main.getView(), view);
    await lumine.workspace.movePaneItem(view, {
      targetPane: rightPane,
    });
    assert.equal(view.element, element);
    assert.equal(view.isDestroyed(), false);
  });

  it("rejects movement into the center and bottom dock without changing ownership", async () => {
    const item = await open();
    const view = await show(item);
    const pane = lumine.workspace.paneForItem(view);
    const element = view.element;
    for (const targetPane of [
      lumine.workspace.paneForItem(item),
      lumine.workspace.getBottomDock().getActivePane(),
    ]) {
      await assert.rejects(lumine.workspace.movePaneItem(view, { targetPane }));
      assert.equal(lumine.workspace.paneForItem(view), pane);
      assert.equal(view.element, element);
      assert.equal(view.isDestroyed(), false);
    }
  });

  it("creates a fresh inspector after normal pane closure", async () => {
    const item = await open();
    const view = await show(item);
    await lumine.workspace.paneForItem(view).destroyItem(view, true);
    assert.equal(view.isDestroyed(), true);
    assert.equal(main.view, null);
    const next = await show(item);
    assert.notEqual(next, view);
    assert.notEqual(next.element, view.element);
  });

  it("keeps a retired service reference from opening the next generation", async () => {
    const item = await open();
    const service = main.provideMetadata();
    const view = await service.showForItem(item);
    await lumine.packages.deactivatePackage("metadata");
    main = (await lumine.packages.activatePackage("metadata")).mainModule;
    assert.equal(await service.showForItem(item), null);
    assert.equal(view.isDestroyed(), true);
    const next = await main.provideMetadata().showForItem(item);
    assert.notEqual(next, view);
  });

  it("shows loading immediately, then leaves focus where the user moves it", async () => {
    const gate = deferred();
    const item = await open({ getMetadata: () => gate.promise });
    item.element.focus();
    const view = main.showForItem(item);
    assert.equal(lumine.workspace.paneContainerForItem(view).isVisible(), true);
    assert.notEqual(view.element.querySelector(".dock-loading"), null);
    assert.equal(document.activeElement, item.element);
    await waitForMetadata(() => view.loading);
    const other = await open({ value: "Another document" });
    other.element.focus();
    gate.resolve(section("Old source"));
    await waitForMetadata(() => view.element.textContent.includes("Another document"));
    assert.equal(document.activeElement, other.element);
    assert.ok(!view.element.textContent.includes("Old source"));
  });

  it("focuses the inspector synchronously only when requested", async () => {
    const item = await open();
    item.element.focus();
    const view = main.showForItem(item, { focus: true });
    assert.equal(document.activeElement, view.element);
  });

  it("retires an inspector while the document read is pending", async () => {
    const gate = deferred();
    const item = await open({ getMetadata: () => gate.promise });
    const view = main.showForItem(item);
    await waitForMetadata(() => view.loading);
    await lumine.packages.deactivatePackage("metadata");
    gate.resolve(section("Discarded"));
    assert.equal(view.isDestroyed(), true);
    assert.equal(lumine.workspace.paneForItem(view), undefined);
    main = (await lumine.packages.activatePackage("metadata")).mainModule;
  });

  it("activates an explicitly requested center item before following the active center", async () => {
    const first = await open({ value: "First" });
    const second = await open({ value: "Second" });
    const secondPane = lumine.workspace.paneForItem(second).splitRight();
    await lumine.workspace.movePaneItem(second, { targetPane: secondPane });
    assert.equal(lumine.workspace.getCenter().getActivePaneItem(), second);
    await main.provideMetadata().showForItem(first);
    assert.equal(main.view.source, first);
    assert.equal(lumine.workspace.getCenter().getActivePaneItem(), first);
    secondPane.activate();
    assert.equal(main.view.source, second);
  });

  it("keeps inspecting the active center item when another dock receives focus", async () => {
    const item = await open({ value: "Center document" });
    const dockItem = makeItem({ value: "Dock document" });
    dockItem.getDefaultLocation = () => "bottom";
    items.push(dockItem);
    await lumine.workspace.open(dockItem, { location: "bottom" });
    const view = await show(item);
    lumine.workspace.paneForItem(dockItem).activate();
    dockItem.element.focus();
    assert.equal(lumine.workspace.getActivePaneItem(), dockItem);
    assert.equal(lumine.workspace.getCenter().getActivePaneItem(), item);
    assert.equal(view.source, item);
    assert.equal(main.commandItem({ context: { documentItem: dockItem } }), item);
    await main.provideMetadata().showForItem(dockItem);
    assert.equal(view.source, item);
    assert.equal(dockItem.getMetadata.mock.callCount(), 0);
  });

  it("does not inspect an unowned item supplied to the metadata service", async () => {
    const item = await open({ value: "Active center document" });
    const unowned = makeItem({ value: "Unowned document" });
    items.push(unowned);
    const view = await show(unowned);
    assert.equal(view.source, item);
    assert.ok(view.element.textContent.includes("Active center document"));
    assert.equal(unowned.getMetadata.mock.callCount(), 0);
  });

  it("clears a live source when it leaves an empty active center pane", async () => {
    const item = await open();
    item.getAllowedLocations = () => ["center", "bottom"];
    const view = await show(item);
    await lumine.workspace.movePaneItem(item, {
      targetPane: lumine.workspace.getBottomDock().getActivePane(),
    });
    assert.equal(item.destroyed, false);
    assert.equal(lumine.workspace.getCenter().getActivePaneItem(), undefined);
    assert.equal(view.source, null);
    assert.ok(view.element.textContent.includes("Open a document"));
  });

  it("follows an editor detached after the inspector started observing", async () => {
    const editor = await lumine.workspace.open();
    items.push(editor);
    editor.setText("const signal = 42;\n");
    const view = await show(editor);
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(editor));
    assert.equal(view.source, editor);
    editor.setText("const signal = 43;\n");
    await waitForMetadata(() => !view.dirty && !view.loading);
    assert.equal(view.source, editor);
    assert.equal(view.element.ownerDocument, document);
    assert.equal(extra.getEditorContainer().getActivePaneItem(), editor);
    await lumine.workspace.attachWindow(extra);
    assert.equal(view.source, editor);
  });

  it("focuses the physical presentation when moving between the inspector and its source", async (t) => {
    const item = await open();
    const view = await show(item);
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(item));
    const mainFocus = t.mock.method(lumine.workspace.getMainWindow(), "focus", () => {});
    const sourceFocus = t.mock.method(extra, "focus", () => {});
    view.focus();
    assert.equal(mainFocus.mock.callCount(), 1);
    view.unfocus();
    assert.equal(sourceFocus.mock.callCount(), 1);
    assert.equal(view.source, item);
    await lumine.workspace.attachWindow(extra);
  });
});
