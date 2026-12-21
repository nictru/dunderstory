import { Lexer, type MarkedToken, type Token } from "marked";

type ResolveSymbol = (name: string) => (() => void) | undefined;
const role = /:(?:py:)?(?:func|meth|class|mod|attr|obj|data|exc|const|type|ref|code):$/;
const field = /^:(param(?:eter)?|type|raises?|returns?|rtype|yields?|ivar|vartype)(?:\s+([^:]+))?:\s*(.*)$/i;
const section = /^(Args|Arguments|Parameters|Keyword Args|Attributes|Returns|Yields|Raises|Examples|Notes|Warnings):\s*$/i;

// Only create known elements. Repository HTML stays literal and images never initiate requests.
export function documentation(doc: Document, source: string, resolve?: ResolveSymbol): HTMLElement {
  const body = doc.createElement("div");
  body.className = "doc-text";

  function add<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text?: string) {
    const child = doc.createElement(tag);
    if (text !== undefined) child.textContent = text;
    parent.append(child);
    return child;
  }

  function reference(parent: HTMLElement, value: string) {
    const explicit = /^(.+?)\s*<([^<>]+)>$/.exec(value);
    const name = (explicit?.[2] ?? value).replace(/^[~!]/, "").replace(/\(\)$/, "");
    const label = explicit?.[1] ?? (value.startsWith("~") ? value.split(".").at(-1)! : value.replace(/^!/, ""));
    const follow = value.startsWith("!") || parent.closest("a") ? undefined : resolve?.(name);
    if (follow) {
      const button = add(parent, "button");
      button.type = "button";
      button.title = name;
      button.addEventListener("click", follow);
      add(button, "code", label);
    } else {
      add(parent, "code", label).title = name;
    }
  }

  // Marked treats Python field lists and indented Google-style sections as prose.
  // Interpret only entire paragraph blocks, leaving examples in code blocks untouched.
  function fields(parent: HTMLElement, raw: string): boolean {
    const lines = raw.trimEnd().split("\n");
    const heading = section.exec(lines[0]);
    if (heading && lines.length > 1 && /^\s/.test(lines[1])) {
      add(parent, "h4", heading[1]);
      const indent = lines[1].length - lines[1].trimStart().length;
      const content = lines.slice(1).map((line) => line.slice(0, indent).trim() ? line : line.slice(indent));
      render(parent, Lexer.lex(content.join("\n"), { breaks: true, gfm: true }));
      return true;
    }
    if (!field.test(lines[0])) return false;
    const list = add(parent, "dl");
    for (const line of lines) {
      const match = field.exec(line);
      if (match) {
        const [, kind, name, description] = match;
        const term = add(list, "dt", kind);
        if (name) add(term, "code", name);
        render(add(list, "dd"), Lexer.lexInline(description));
      } else {
        const detail = list.lastElementChild as HTMLElement;
        detail.append(" ");
        render(detail, Lexer.lexInline(line.trim()));
      }
    }
    return true;
  }

  function render(parent: HTMLElement, tokens: Token[]) {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i] as MarkedToken;
      switch (token.type) {
        case "paragraph":
          if (!fields(parent, token.raw)) render(add(parent, "p"), token.tokens);
          break;
        case "heading":
          render(add(parent, token.depth === 1 ? "h4" : token.depth === 2 ? "h5" : "h6"), token.tokens);
          break;
        case "blockquote":
        case "strong":
        case "em":
        case "del":
          render(add(parent, token.type), token.tokens);
          break;
        case "list": {
          const list = add(parent, token.ordered ? "ol" : "ul");
          if (token.start && token.start !== 1) list.setAttribute("start", String(token.start));
          for (const item of token.items) render(add(list, "li"), item.tokens);
          break;
        }
        case "checkbox":
          parent.append(token.checked ? "☑ " : "☐ ");
          break;
        case "code":
          add(add(parent, "pre"), "code", token.text);
          break;
        case "codespan":
          add(parent, "code", token.text);
          break;
        case "table": {
          const table = add(parent, "table");
          const head = add(table, "thead");
          const rows = add(table, "tbody");
          for (const cells of [token.header, ...token.rows]) {
            const row = add(cells === token.header ? head : rows, "tr");
            for (const cell of cells) render(add(row, cell.header ? "th" : "td"), cell.tokens);
          }
          break;
        }
        case "link": {
          if (/^https?:\/\//i.test(token.href) && URL.canParse(token.href)) {
            const link = add(parent, "a");
            link.href = token.href;
            link.title = token.href;
            render(link, token.tokens);
          } else {
            render(parent, token.tokens);
          }
          break;
        }
        case "br":
        case "hr":
          add(parent, token.type);
          break;
        case "text": {
          const next = tokens[i + 1];
          if (token.tokens) render(parent, token.tokens);
          else if (next?.type === "codespan" && role.test(token.text)) {
            parent.append(token.text.replace(role, ""));
            reference(parent, next.text);
            i++;
          } else parent.append(token.text);
          break;
        }
        case "html":
        case "image":
        case "escape":
          parent.append(token.text);
          break;
      }
    }
  }

  try {
    render(body, Lexer.lex(source));
  } catch {
    body.classList.add("is-raw");
    body.textContent = source;
  }
  return body;
}

export function docPreview(doc: Document, source: string): string {
  const limit = 512;
  const paragraph = source.trimStart().slice(0, limit + 1).split(/\n\s*\n/, 1)[0];
  const text = paragraph.length > limit ? paragraph.slice(0, limit) + "…" : paragraph;
  return documentation(doc, text).textContent.replace(/\s+/g, " ").trim();
}
