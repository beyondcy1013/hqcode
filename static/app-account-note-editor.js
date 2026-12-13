// Shared inline note editor for LLM_API account tables.
// Loaded before app-codex-account-manager.js and app-agy-manager.js.

(function initAccountNoteEditor() {
  const MAX_NOTE_LENGTH = 500;

  function normalizeAccountNote(value) {
    if (value == null) return "";
    return String(value).trim();
  }

  function formatAccountNoteDisplay(cell, note, { placeholder = "-", emptyTitle = "点击添加备注" } = {}) {
    const normalized = normalizeAccountNote(note);
    const textEl = document.createElement("span");
    textEl.className = normalized ? "account-note-text" : "account-note-text is-empty";
    textEl.textContent = normalized || placeholder;
    cell.textContent = "";
    cell.appendChild(textEl);
    cell.title = normalized ? `${normalized}\n（点击编辑备注）` : emptyTitle;
  }

  function hasCellTextSelection(cell) {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
    const selection = window.getSelection();
    return Boolean(
      selection
      && !selection.isCollapsed
      && typeof cell.contains === "function"
      && cell.contains(selection.anchorNode)
      && cell.contains(selection.focusNode),
    );
  }

  function bindAccountNoteCell(cell, options = {}) {
    if (!cell) return cell;
    const {
      note = "",
      placeholder = "-",
      emptyTitle = "点击添加备注",
      maxLength = MAX_NOTE_LENGTH,
      onSave,
    } = options;

    let currentNote = normalizeAccountNote(note);
    cell.classList.add("account-note-cell");
    if (typeof onSave === "function") {
      cell.classList.add("account-note-editable");
      cell.tabIndex = 0;
      cell.setAttribute("role", "button");
      cell.setAttribute("aria-label", "编辑账号备注");
    }
    formatAccountNoteDisplay(cell, currentNote, { placeholder, emptyTitle });

    if (typeof onSave !== "function") {
      return cell;
    }

    const startEdit = () => {
      if (cell.dataset?.editing === "1") return;
      if (cell.dataset) cell.dataset.editing = "1";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "account-note-input text-input";
      input.maxLength = maxLength;
      input.placeholder = "输入备注…";
      input.value = currentNote;
      input.setAttribute("aria-label", "账号备注");

      cell.textContent = "";
      cell.appendChild(input);

      let settled = false;
      const finishDisplay = (nextValue) => {
        if (cell.dataset) cell.dataset.editing = "0";
        cell.classList.remove("is-saving");
        formatAccountNoteDisplay(cell, nextValue, { placeholder, emptyTitle });
      };

      const cancel = () => {
        if (settled) return;
        settled = true;
        finishDisplay(currentNote);
      };

      const commit = async () => {
        if (settled) return;
        settled = true;
        const nextNote = normalizeAccountNote(input.value);
        if (nextNote === currentNote) {
          finishDisplay(currentNote);
          return;
        }
        input.disabled = true;
        cell.classList.add("is-saving");
        try {
          const persisted = await onSave(nextNote);
          currentNote = persisted === undefined ? nextNote : normalizeAccountNote(persisted);
          finishDisplay(currentNote);
        } catch (_) {
          finishDisplay(currentNote);
        }
      };

      input.addEventListener("click", (event) => event.stopPropagation());
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          void commit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          cancel();
        }
      });
      input.addEventListener("blur", () => {
        void commit();
      });

      input.focus();
      input.select();
    };

    cell.addEventListener("click", (event) => {
      if (hasCellTextSelection(cell) || event.detail > 1) return;
      startEdit();
    });
    cell.addEventListener("keydown", (event) => {
      if (event.target !== cell) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        startEdit();
      }
    });

    return cell;
  }

  function createAccountNoteCell(options = {}) {
    const cell = document.createElement("td");
    return bindAccountNoteCell(cell, options);
  }

  globalThis.normalizeAccountNote = normalizeAccountNote;
  globalThis.bindAccountNoteCell = bindAccountNoteCell;
  globalThis.createAccountNoteCell = createAccountNoteCell;
})();
