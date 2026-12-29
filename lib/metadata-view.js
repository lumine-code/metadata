const fs = require("node:fs/promises");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

const URI = "lumine://metadata";

function alive(item) {
  return item != null && item.isDestroyed?.() !== true && item.destroyed !== true;
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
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

async function fileSection(item, filePath) {
  if (typeof item.getPath !== "function") return null;
  const rows = [{ id: "path", label: "Path", value: filePath || "Not saved" }];
  if (filePath) {
    try {
      const stat = await fs.stat(filePath);
      rows.push(
        { id: "size", label: "Saved size", value: stat.size, format: "bytes" },
        {
          id: "modified",
          label: "Saved modified",
          value: stat.mtime.toISOString(),
          format: "date",
        },
      );
      if (stat.birthtimeMs > 0)
        rows.push({
          id: "created",
          label: "Created",
          value: stat.birthtime.toISOString(),
          format: "date",
        });
    } catch (error) {
      rows.push({
        id: "status",
        label: "Saved file",
        value: error.code === "ENOENT" ? "Not present on disk" : "Information unavailable",
      });
    }
  }
  return { id: "metadata:file", title: "File on Disk", rows };
}

module.exports = class MetadataView {
  constructor() {
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.sourceSubscriptions = new CompositeDisposable();
    this.source = null;
    this.sections = [];
    this.dirty = true;
    this.visible = false;
    this.destroyed = false;
    this.retired = false;
    this.revision = 0;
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
        else this.cancelRequest();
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
    this.sourceSubscriptions.dispose();
    this.sourceSubscriptions = new CompositeDisposable();
    this.cancelRequest();
    this.source = next;
    this.sections = [];
    this.error = null;
    if (next) {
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
        if (typeof next[method] === "function")
          this.sourceSubscriptions.add(next[method](() => this.invalidate()));
      }
      if (typeof next.onDidDestroy === "function")
        this.sourceSubscriptions.add(
          next.onDidDestroy(() => {
            if (this.source === next) this.setSource(null);
          }),
        );
    }
    this.invalidate();
  }

  invalidate() {
    if (this.retired) return;
    this.cancelRequest();
    this.dirty = true;
    if (!this.visible) return;
    if (!this.sections.length) this.render();
    this.scheduleRefresh();
  }

  cancelRequest() {
    this.revision++;
    this.request?.abort();
    this.request = null;
    this.loading = false;
  }

  scheduleRefresh() {
    if (this.refreshScheduled || this.retired) return;
    this.refreshScheduled = true;
    queueMicrotask(() => {
      this.refreshScheduled = false;
      if (!this.retired && this.visible && this.dirty) void this.refresh();
    });
  }

  async refresh() {
    if (this.retired || !this.visible) return;
    this.cancelRequest();
    this.dirty = false;
    this.error = null;
    const item = this.source;
    if (!alive(item)) {
      this.sections = [];
      this.render();
      return;
    }
    const controller = (this.request = new AbortController());
    const revision = this.revision;
    const filePath = item.getPath?.();
    const itemRevision = item.getPaneItemRevision?.();
    this.loading = true;
    // Keep an existing page and text selection intact until its replacement
    // is complete. An initial load already mounted its status in invalidate().
    const results = await Promise.allSettled([
      fileSection(item, filePath),
      Promise.resolve().then(() => item.getMetadata?.({ signal: controller.signal }) ?? []),
    ]);
    if (
      this.retired ||
      controller.signal.aborted ||
      this.revision !== revision ||
      this.source !== item ||
      !alive(item) ||
      !this.visible
    )
      return;
    if (item.getPath?.() !== filePath || item.getPaneItemRevision?.() !== itemRevision) {
      this.invalidate();
      return;
    }
    this.request = null;
    this.loading = false;
    this.sections = [];
    if (results[0].status === "fulfilled" && results[0].value) this.sections.push(results[0].value);
    if (results[1].status === "fulfilled") this.sections.push(...sectionsFrom(results[1].value));
    else this.error = "Document metadata could not be loaded.";
    this.render();
  }

  // A text edit typically changes just the length, line count or file state.
  // Leave native text selections in the rest of the inspector intact.
  updateSections(title) {
    const groups = this.sectionElements;
    if (!groups || this.error || groups.length !== this.sections.length) return false;
    for (const [index, section] of this.sections.entries()) {
      const group = groups[index];
      if (
        group.id !== section.id ||
        group.rows.length !== section.rows.length ||
        !section.rows.every((row, i) => row.id === group.rows[i].id)
      )
        return false;
    }

    setText(this.element.firstElementChild, title);
    for (const [index, section] of this.sections.entries()) {
      const group = groups[index];
      setText(group.heading, section.title);
      for (const [i, row] of section.rows.entries()) {
        setText(group.rows[i].label, row.label);
        setText(group.rows[i].value, formatValue(row));
      }
    }
    return true;
  }

  render() {
    if (this.retired) return;
    const titleText = this.source?.getTitle?.() || "No document";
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
      const rows = [];
      for (const row of section.rows) {
        const label = doc.createElement("dt");
        label.textContent = row.label;
        const value = doc.createElement("dd");
        value.textContent = formatValue(row);
        value.dataset.row = row.id;
        list.append(label, value);
        rows.push({ id: row.id, label, value });
      }
      group.append(list);
      fragment.append(group);
      groups.push({ id: section.id, heading, rows });
    }
    const initialLoading =
      alive(this.source) && !this.sections.length && (this.loading || this.dirty);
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
    this.element.setAttribute("aria-busy", String(initialLoading || Boolean(this.loading)));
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
    this.cancelRequest();
    this.subscriptions.dispose();
    this.sourceSubscriptions.dispose();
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
