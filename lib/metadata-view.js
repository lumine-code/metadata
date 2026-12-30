const fs = require("node:fs/promises");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

const URI = "lumine://metadata";

function alive(item) {
  return item != null && item.isDestroyed?.() !== true && item.destroyed !== true;
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

// Disk details may omit the creation date or report a missing file. Replace
// just the changed tail of that list, keeping the path and other sections.
function updateRows(group, rows) {
  let index = 0;
  while (index < rows.length && group.rows[index]?.id === rows[index].id) {
    const row = rows[index];
    setText(group.rows[index].label, row.label);
    setText(group.rows[index].value, formatValue(row));
    index++;
  }
  while (group.rows.length > index) {
    const { label, value } = group.rows.pop();
    label.remove();
    value.remove();
  }
  const doc = group.list.ownerDocument;
  for (; index < rows.length; index++) {
    const row = rows[index];
    const label = doc.createElement("dt");
    label.textContent = row.label;
    const value = doc.createElement("dd");
    value.textContent = formatValue(row);
    value.dataset.row = row.id;
    group.list.append(label, value);
    group.rows.push({ id: row.id, label, value });
  }
}

function sectionsFrom(value) {
  if (!Array.isArray(value)) return [];
  const ids = new Set(["metadata:file"]);
  const sections = [];
  for (const section of value) {
    if (
      !section ||
      typeof section.id !== "string" ||
      !section.id ||
      ids.has(section.id) ||
      typeof section.title !== "string" ||
      !Array.isArray(section.rows)
    )
      continue;
    ids.add(section.id);
    const rowIds = new Set();
    const rows = section.rows.filter((row) => {
      if (
        !row ||
        typeof row.id !== "string" ||
        !row.id ||
        rowIds.has(row.id) ||
        typeof row.label !== "string" ||
        !(
          row.value === null ||
          typeof row.value === "string" ||
          typeof row.value === "boolean" ||
          (typeof row.value === "number" && Number.isFinite(row.value))
        )
      )
        return false;
      rowIds.add(row.id);
      return true;
    });
    if (rows.length) sections.push({ id: section.id, title: section.title, rows });
  }
  return sections;
}

function formatValue({ value, format }) {
  if (value === null) return "—";
  if (format === "bytes" && typeof value === "number" && value >= 0) {
    if (value < 1024) return `${value.toLocaleString()} B`;
    const units = ["KiB", "MiB", "GiB", "TiB"];
    let size = value / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit++;
    }
    return `${size.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${units[unit]}`;
  }
  if (format === "date" && (typeof value === "string" || typeof value === "number")) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return date.toLocaleString();
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

function fileDetails(filePath, { stat, error } = {}) {
  const rows = [{ id: "path", label: "Path", value: filePath || "Not saved" }];
  if (error) {
    rows.push({
      id: "status",
      label: "Saved file",
      value: error.code === "ENOENT" ? "Not present on disk" : "Information unavailable",
    });
  } else if (filePath) {
    rows.push(
      { id: "size", label: "Saved size", value: stat?.size ?? null, format: "bytes" },
      {
        id: "modified",
        label: "Saved modified",
        value: stat?.mtime.toISOString() ?? null,
        format: "date",
      },
    );
    if (!stat || stat.birthtimeMs > 0)
      rows.push({
        id: "created",
        label: "Created",
        value: stat?.birthtime.toISOString() ?? null,
        format: "date",
      });
  }
  return { id: "metadata:file", title: "File on Disk", rows };
}

module.exports = class MetadataView {
  constructor() {
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.source = null;
    this.sections = [];
    this.dirty = true;
    this.visible = false;
    this.destroyed = false;
    this.retired = false;
    this.element = document.createElement("div");
    this.element.className = "metadata native-key-bindings";
    this.element.setAttribute("data-scrollbar", "auto");
    this.element.tabIndex = -1;
    this.element.setAttribute("aria-label", "Document metadata");
    this.render();

    this.subscriptions.add(
      lumine.scrollbars.bindNavigation(this.element, { wheel: true }),
      lumine.workspace.getCenter().observeActivePaneItem((item) => this.setSource(item)),
      lumine.workspace.observeDockItemVisibility(this, (visible) => {
        this.visible = visible;
        if (visible) this.invalidate();
        else this.stopObserving();
      }),
    );
  }

  getElement() {
    return this.element;
  }

  getTitle() {
    return "Metadata";
  }

  getURI() {
    return URI;
  }

  getSingletonKey() {
    return URI;
  }

  getIconName() {
    return "info";
  }

  getDefaultLocation() {
    return "right";
  }

  getAllowedLocations() {
    return ["right", "left"];
  }

  serialize() {
    return { deserializer: "metadata/MetadataView" };
  }

  onDidDestroy(callback) {
    return this.destroyed ? new Disposable() : this.emitter.on("did-destroy", callback);
  }

  isDestroyed() {
    return this.destroyed;
  }

  setSource(item) {
    if (this.retired) return;
    const next =
      item === lumine.workspace.getCenter().getActivePaneItem() && alive(item) ? item : null;
    if (next === this.source) return;
    this.sourceDestroyed?.dispose();
    this.source = next;
    this.snapshot = null;
    this.sections = [];
    this.error = null;
    this.sourceDestroyed = next?.onDidDestroy?.(() => {
      if (this.source === next) this.setSource(null);
    });
    this.stopObserving();
    if (this.source === next) this.invalidate();
  }

  observeChanges(item) {
    if (this.sourceSubscriptions) return;
    const subscriptions = (this.sourceSubscriptions = new CompositeDisposable());
    const invalidate = () => {
      if (subscriptions === this.sourceSubscriptions) this.invalidate();
    };
    for (const method of [
      "onDidChangeMetadata",
      "onDidChangePath",
      "onDidChangeURI",
      "onDidChangeTitle",
      "onDidChangeModified",
      "onDidChangeFileState",
      "onDidSave",
      "onDidReload",
    ]) {
      if (typeof item[method] !== "function") continue;
      const subscription = item[method](invalidate);
      if (subscriptions.disposed) {
        subscription.dispose();
        return;
      }
      subscriptions.add(subscription);
    }
  }

  stopObserving() {
    const subscriptions = this.sourceSubscriptions;
    this.sourceSubscriptions = null;
    subscriptions?.dispose();
    this.cancelRequest();
  }

  invalidate() {
    if (this.retired) return;
    this.cancelRequest();
    this.dirty = true;
    if (!this.visible) return;
    if (!this.source) {
      this.dirty = false;
      this.render();
      return;
    }
    // The first open needs a status synchronously. An existing page can
    // usually be updated in place in the refresh microtask before paint.
    if (!this.snapshot && !this.sectionElements) this.render();
    this.scheduleRefresh();
  }

  cancelRequest() {
    const request = this.request;
    this.request = null;
    this.loading = false;
    request?.abort();
  }

  scheduleRefresh() {
    if (this.refreshScheduled || this.retired) return;
    this.refreshScheduled = true;
    queueMicrotask(() => {
      this.refreshScheduled = false;
      if (!this.retired && this.visible && this.dirty) void this.refresh();
    });
  }

  async readSavedFile(filePath) {
    try {
      return { stat: await fs.stat(filePath) };
    } catch (error) {
      return { error };
    }
  }

  async refresh() {
    const item = this.source;
    if (!alive(item)) {
      this.setSource(null);
      return;
    }
    // A dock reveal and a center selection can happen in the same turn.
    // Subscribe only to the final document, before reading its snapshot.
    this.observeChanges(item);
    if (!this.visible || this.source !== item || !this.sourceSubscriptions) return;
    this.dirty = false;
    this.error = null;
    const controller = (this.request = new AbortController());
    this.loading = true;
    const filePath = item.getPath?.();
    const itemRevision = item.getPaneItemRevision?.();
    if (
      this.snapshot &&
      (this.snapshot.filePath !== filePath || this.snapshot.itemRevision !== itemRevision)
    ) {
      this.snapshot = null;
      this.sections = [];
    }
    const current = () => {
      if (this.request !== controller) return false;
      if (!alive(item)) {
        this.setSource(null);
        return false;
      }
      if (item.getPath?.() === filePath && item.getPaneItemRevision?.() === itemRevision)
        return true;
      this.invalidate();
      return false;
    };
    let file, saved;
    if (filePath) {
      saved = this.readSavedFile(filePath).then((result) => {
        file = fileDetails(filePath, result);
      });
    } else if (typeof item.getPath === "function") file = fileDetails(filePath);
    let metadata;
    let error = null;
    try {
      metadata = item.getMetadata?.({ signal: controller.signal });
      if (metadata?.then) {
        if (!this.snapshot && !this.loadingStatus && current()) this.render();
        metadata = await metadata;
      }
    } catch {
      error = "Document metadata could not be loaded.";
    }
    if (!current()) return;
    const sections = sectionsFrom(metadata);
    const initial = !this.snapshot;
    this.snapshot ??= { filePath, itemRevision };
    // Publish the current document before slow disk I/O. Reserve the saved
    // rows so the document and its selection stay put when the stat arrives.
    if (saved && !file) {
      if (initial) {
        this.sections = [fileDetails(filePath), ...sections];
        this.render();
      }
      await saved;
      if (!current()) return;
    }
    this.request = null;
    this.loading = false;
    this.error = error;
    this.sections = file ? [file, ...sections] : sections;
    this.render();
  }

  // A text edit typically changes just the length, line count or file state.
  // Leave native text selections in the rest of the inspector intact.
  updateSections(title) {
    const groups = this.sectionElements;
    if (
      !groups ||
      this.error ||
      groups.length !== this.sections.length ||
      !this.sections.every((section, index) => section.id === groups[index].id)
    )
      return false;

    setText(this.element.firstElementChild, title);
    for (const [index, section] of this.sections.entries()) {
      const group = groups[index];
      setText(group.heading, section.title);
      updateRows(group, section.rows);
    }
    return true;
  }

  render() {
    if (this.retired) return;
    const titleText = this.source?.getTitle?.() || "No document";
    const initialLoading = alive(this.source) && !this.snapshot;
    if (initialLoading && this.loadingStatus) {
      setText(this.element.firstElementChild, titleText);
      return;
    }
    this.loadingStatus = initialLoading;
    const busy = String(initialLoading || Boolean(this.loading));
    if (this.element.ariaBusy !== busy) this.element.ariaBusy = busy;
    if (this.updateSections(titleText)) return;
    const groups = [];
    const doc = this.element.ownerDocument;
    const fragment = doc.createDocumentFragment();
    const title = doc.createElement("h1");
    title.className = "metadata-document-title";
    title.textContent = titleText;
    fragment.append(title);
    for (const section of this.sections) {
      const group = doc.createElement("section");
      group.className = "metadata-section";
      group.dataset.section = section.id;
      const heading = doc.createElement("h2");
      heading.textContent = section.title;
      group.append(heading);
      const list = doc.createElement("dl");
      const elements = { id: section.id, heading, list, rows: [] };
      updateRows(elements, section.rows);
      group.append(list);
      fragment.append(group);
      groups.push(elements);
    }
    if (initialLoading) {
      fragment.append(
        lumine.views.createDockLoadingView({
          icon: this.getIconName(),
          message: "Loading metadata…",
        }),
      );
    }
    const message = initialLoading
      ? ""
      : this.error ||
        (this.sections.length
          ? ""
          : this.source
            ? "No metadata available for this document."
            : "Open a document to inspect its metadata.");
    if (message) {
      const empty = !this.error;
      const status = doc.createElement(empty ? "div" : "p");
      status.className = empty ? "panel-empty-state" : "metadata-status text-subtle";
      status.setAttribute("role", "status");
      if (empty) {
        const tips = doc.createElement("background-tips");
        const list = doc.createElement("ul");
        list.className = "centered background-message";
        const item = doc.createElement("li");
        item.textContent = message;
        list.append(item);
        tips.append(list);
        status.append(tips);
      } else {
        status.textContent = message;
      }
      fragment.append(status);
    }
    this.sectionElements = groups.length && !message ? groups : null;
    this.element.replaceChildren(fragment);
  }

  isFocused() {
    return this.element.contains(this.element.ownerDocument.activeElement);
  }

  focus() {
    if (this.retired) return;
    lumine.workspace.getWindowForElement(this.element)?.focus();
    this.element.focus();
  }

  unfocus() {
    const pane = this.source && lumine.workspace.paneForItem(this.source);
    if (!pane) return;
    pane.activateItem(this.source);
    pane.activate();
    const element = lumine.views.getView(this.source);
    lumine.workspace.getWindowForElement(element)?.focus();
    element?.focus?.();
  }

  show({ focus = false } = {}) {
    if (this.retired) return null;
    return lumine.workspace.showDockItem(this, { focus });
  }

  hide() {
    lumine.workspace.hide(this);
  }

  async toggleFocus() {
    if (this.isFocused()) this.unfocus();
    else await this.show({ focus: true });
  }

  retire() {
    if (this.retired) return;
    this.retired = true;
    this.subscriptions.dispose();
    this.sourceDestroyed?.dispose();
    this.stopObserving();
    this.source = null;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.retire();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
    this.element.remove();
  }
};
