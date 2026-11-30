import { Lexer } from "./vendor/marked/marked.esm.js";

// PDF and model text are untrusted. Only Markdown tokens create elements.
// Raw HTML remains text; images contribute their description without a network request.
const tags = {paragraph: "p", strong: "strong", em: "em", del: "del", blockquote: "blockquote",
  list_item: "li", hr: "hr", br: "br", codespan: "code"};
const entityDecoder = document.createElement("textarea");

function decodeEntities(value) {
  return value.replace(/&(?:#[0-9]+|#x[\da-f]+|[a-z][\da-z]*);/gi, entity => {
    entityDecoder.innerHTML = entity;
    return entityDecoder.value;
  });
}

function appendTokens(parent, tokens) {
  for (const token of tokens) {
    if (token.type === "space" || token.type === "def") continue;
    let item;
    switch (token.type) {
      case "text":
        if (token.tokens) appendTokens(parent, token.tokens);
        else parent.append(decodeEntities(token.text));
        continue;
      case "escape":
      case "html":
        parent.append(token.text);
        continue;
      case "checkbox":
        parent.append(token.checked ? "☑ " : "☐ ");
        continue;
      case "heading": item = document.createElement("h" + token.depth); break;
      case "list":
        item = document.createElement(token.ordered ? "ol" : "ul");
        if (token.ordered && token.start !== 1) item.start = token.start;
        appendTokens(item, token.items);
        parent.append(item);
        continue;
      case "code":
        item = document.createElement("pre");
        item.append(document.createElement("code"));
        item.firstChild.textContent = token.text;
        parent.append(item);
        continue;
      case "link": {
        let url;
        try { url = new URL(decodeEntities(token.href)); } catch { /* Relative or malformed link. */ }
        if (!url || !["https:", "http:", "mailto:"].includes(url.protocol)) {
          appendTokens(parent, token.tokens);
          continue;
        }
        item = document.createElement("a");
        item.href = url.href;
        item.target = "_blank";
        item.rel = "noopener noreferrer";
        break;
      }
      case "image": parent.append(decodeEntities(token.text)); continue;
      case "table": {
        const scroll = document.createElement("div");
        scroll.className = "annotation-table";
        const table = document.createElement("table");
        const header = table.createTHead(), body = table.createTBody();
        for (const cells of [token.header, ...token.rows]) {
          const row = (cells === token.header ? header : body).insertRow();
          for (const cell of cells) {
            const field = document.createElement(cell.header ? "th" : "td");
            if (cell.align) field.style.textAlign = cell.align;
            appendTokens(field, cell.tokens);
            row.append(field);
          }
        }
        scroll.append(table);
        parent.append(scroll);
        continue;
      }
      default:
        if (!Object.hasOwn(tags, token.type)) { parent.append(token.raw); continue; }
        item = document.createElement(tags[token.type]);
    }
    if (token.tokens) appendTokens(item, token.tokens);
    else if (token.text) item.textContent = token.text;
    parent.append(item);
  }
}

export function renderMarkdown(source) {
  const result = document.createDocumentFragment();
  try { appendTokens(result, Lexer.lex(source, {gfm: true})); }
  catch { result.replaceChildren(document.createTextNode(source)); }
  return result;
}
