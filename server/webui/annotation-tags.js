const presets = ["存在疑问", "重点内容", "已经理解", "实验方法", "潜在创新点"];
const maxTags = 12, maxLength = 32;

function unique(tags) {
  const values = new Map();
  for (const tag of tags) {
    const value = tag.trim(), key = value.toLowerCase();
    if (value && !values.has(key)) values.set(key, value);
  }
  return [...values.values()];
}

export function createTagEditor({api, element, toast, dialog}) {
  function button(label, style, action) {
    const control = element("button", style, label);
    control.type = "button";
    control.onclick = action;
    return control;
  }

  return function editTags(item, onSaved) {
    const body = dialog("管理标签"), modal = body.closest("dialog");
    const editor = element("fieldset", "tag-editor");
    const chosen = element("div", "tag-selected");
    const counter = element("span", "tag-counter");
    const field = element("label", "field");
    const input = element("input");
    input.id = "annotation-tag-input";
    input.autocomplete = "off";
    input.placeholder = "输入标签，用逗号或回车添加";
    input.setAttribute("aria-label", "标签名称");
    field.append(element("span", "", "自定义标签"), input);
    const error = element("p", "dialog-error");
    error.id = "annotation-tag-error";
    error.setAttribute("role", "alert");
    const suggestions = element("div", "tag-suggestions");
    const suggestionTitle = element("p", "muted", "已有标签和建议");
    const conflict = element("div", "tag-conflict");
    conflict.setAttribute("role", "alert");
    conflict.hidden = true;
    const actions = element("div", "dialog-actions");
    const save = button("保存标签", "button primary", submit);
    save.id = "save-annotation-tags";
    actions.append(button("取消", "button", () => modal.close()), save);
    editor.append(counter, chosen, field, error, suggestionTitle, suggestions, conflict, actions);
    body.append(editor);

    let expected = item.tags || [], selected = [...expected], available = presets;

    function render() {
      counter.textContent = "已选 " + selected.length + " / " + maxTags + " · 每个标签最多 " + maxLength + " 个字";
      chosen.replaceChildren(...selected.map(tag => {
        const chip = button(tag, "", () => {
          selected = selected.filter(value => value !== tag);
          error.textContent = "";
          render();
          input.focus();
        });
        chip.dataset.tag = tag;
        chip.setAttribute("aria-label", "移除标签 " + tag);
        return chip;
      }));
      const names = new Set(selected.map(tag => tag.toLowerCase()));
      const choices = unique([...expected, ...available]).filter(tag => !names.has(tag.toLowerCase()));
      suggestionTitle.hidden = !choices.length;
      suggestions.replaceChildren(...choices.map(tag => {
        const chip = button(tag, "", () => { add([tag]); input.focus(); });
        chip.dataset.tag = tag;
        return chip;
      }));
    }

    function add(tags) {
      const next = unique([...selected, ...tags]);
      if (next.length > maxTags) error.textContent = "每条标注最多添加 12 个标签。";
      else if (next.some(tag => [...tag].length > maxLength)) error.textContent = "每个标签最多 32 个字。";
      else if (next.some(tag => /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(tag))) {
        error.textContent = "标签不能包含换行或控制字符。";
      }
      else {
        error.textContent = "";
        selected = next;
        render();
        return true;
      }
      return false;
    }

    function commit(finish) {
      const parts = input.value.split(/[,，]/u);
      if (!finish && parts.length === 1) return;
      const rest = finish ? "" : parts.pop();
      if (!add(parts)) { input.focus(); return false; }
      input.value = rest;
      return true;
    }
    input.addEventListener("input", event => {
      if (!event.isComposing) commit(false);
    });
    input.addEventListener("compositionend", () => commit(false));
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      commit(true);
    });

    function showConflict(latest) {
      expected = latest;
      conflict.hidden = false;
      conflict.replaceChildren(
        element("p", "", "其他窗口已修改标签。最新标签为 " + (latest.join("、") || "（无）")),
        button("使用最新标签", "button small", () => {
          selected = [...expected];
          conflict.hidden = true;
          save.textContent = "保存标签";
          error.textContent = "";
          render();
        }),
      );
      save.textContent = "覆盖最新标签";
      render();
    }

    async function submit() {
      if (editor.disabled || !commit(true)) return;
      editor.disabled = true;
      const path = "/api/documents/" + encodeURIComponent(item.document_id) +
        "/annotations/" + encodeURIComponent(item.id) + "/tags";
      let result;
      try {
        result = await api(path, "PUT", {tags: selected, expected_tags: expected});
      } catch (failure) {
        const latest = failure.result?.annotation?.tags;
        if (failure.status === 409 && Array.isArray(latest)) showConflict(latest);
        else error.textContent = failure.message;
        return;
      } finally {
        editor.disabled = false;
      }
      if (editor.isConnected && modal.open) modal.close();
      onSaved(result.annotation);
      toast("标注标签已保存。");
    }

    render();
    input.focus();
    api("/api/annotations/filters").then(({tags}) => {
      available = [...presets, ...tags];
      render();
    }).catch(() => { suggestionTitle.textContent = "暂时无法读取已有标签，可使用以下建议或自行输入。"; });
  };
}
