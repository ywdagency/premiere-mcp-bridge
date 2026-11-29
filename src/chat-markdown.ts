import { Lexer, defaults, type Token } from 'marked';

function element(parent: Node, tag: string): HTMLElement {
  const node = document.createElement(tag);
  parent.appendChild(node);
  return node;
}

function text(parent: Node, value: string): void {
  parent.appendChild(document.createTextNode(value));
}

function render(parent: Node, tokens: Token[] = []): void {
  for (const token of tokens) {
    switch (token.type) {
      case 'paragraph':
        render(element(parent, 'p'), token.tokens);
        break;
      case 'strong':
      case 'em':
      case 'del':
      case 'blockquote':
        render(element(parent, token.type), token.tokens);
        break;
      case 'heading':
        render(element(parent, 'h' + token.depth), token.tokens);
        break;
      case 'list': {
        const list = element(parent, token.ordered ? 'ol' : 'ul');
        if (token.ordered && token.start !== 1) list.setAttribute('start', String(token.start));
        for (const item of token.items) render(element(list, 'li'), item.tokens);
        break;
      }
      case 'table': {
        const table = element(parent, 'table');
        const head = element(element(table, 'thead'), 'tr');
        for (const cell of token.header) render(element(head, 'th'), cell.tokens);
        const body = element(table, 'tbody');
        for (const row of token.rows) {
          const line = element(body, 'tr');
          for (const cell of row) render(element(line, 'td'), cell.tokens);
        }
        break;
      }
      case 'codespan':
        element(parent, 'code').textContent = token.text;
        break;
      case 'code':
        element(element(parent, 'pre'), 'code').textContent = token.text;
        break;
      case 'hr':
      case 'br':
        element(parent, token.type);
        break;
      case 'checkbox':
        text(parent, token.checked ? '☑ ' : '☐ ');
        break;
      case 'link':
        // Keep the destination readable without granting panel content navigation.
        render(parent, token.tokens);
        if (token.href !== token.text) text(parent, ' (' + token.href + ')');
        break;
      case 'image':
        text(parent, token.text || token.raw);
        break;
      case 'text':
        if (token.tokens?.length) render(parent, token.tokens);
        else text(parent, token.text);
        break;
      case 'escape':
      case 'html':
        text(parent, token.text);
        break;
      case 'space':
      case 'def':
        break;
      default:
        text(parent, token.raw);
    }
  }
}

export function renderChatMarkdown(body: HTMLElement, message: string): void {
  // The lexer is data-only here. Never pass its generated HTML to the panel.
  const content = document.createDocumentFragment();
  try {
    render(content, Lexer.lex(message, { ...defaults, gfm: true, breaks: true }));
  } catch {
    body.textContent = message;
    return;
  }
  body.textContent = '';
  body.appendChild(content);
}
