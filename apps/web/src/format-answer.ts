/**
 * Renderiza texto de resposta do agente em elementos DOM seguros (zero `innerHTML`, zero XSS).
 * Suporta parágrafos, quebras de linha, títulos simples (`#`), listas (`-`, `*`, `•`, `1.`)
 * e negrito (`**texto**`) em tempo linear O(n), sem regex sujeita a ReDoS.
 */
function appendInlineFormatted(parent: HTMLElement, text: string): void {
  let cursor = 0;

  while (cursor < text.length) {
    const start = text.indexOf('**', cursor);
    if (start === -1) {
      parent.append(document.createTextNode(text.slice(cursor)));
      return;
    }

    const end = text.indexOf('**', start + 2);
    if (end === -1) {
      // Remove marcador `**` órfão para nunca exibir asteriscos crus na tela
      parent.append(document.createTextNode(text.slice(cursor).replaceAll('**', '')));
      return;
    }

    if (start > cursor) {
      parent.append(document.createTextNode(text.slice(cursor, start)));
    }

    const boldText = text.slice(start + 2, end);
    if (boldText.length > 0) {
      const strong = document.createElement('strong');
      strong.textContent = boldText;
      parent.append(strong);
    }

    cursor = end + 2;
  }
}

function parseBulletItem(trimmed: string): string | null {
  if (trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('• ')) {
    return trimmed.slice(2).trim();
  }
  return null;
}

function parseOrderedItem(trimmed: string): string | null {
  let idx = 0;
  while (idx < trimmed.length) {
    const code = trimmed.codePointAt(idx) ?? 0;
    if (code < 48 || code > 57) break;
    idx += 1;
  }
  if (idx > 0 && trimmed.slice(idx, idx + 2) === '. ') {
    return trimmed.slice(idx + 2).trim();
  }
  return null;
}

function parseHeading(trimmed: string): string | null {
  let hashes = 0;
  while (hashes < trimmed.length && hashes < 6 && trimmed.codePointAt(hashes) === 35) {
    hashes += 1;
  }
  if (hashes > 0 && trimmed[hashes] === ' ') {
    return trimmed.slice(hashes + 1).trim();
  }
  return null;
}

export function renderFormattedAnswer(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  // Normaliza tanto quebras reais (\r\n) quanto sequências escapadas literalmente (\\n, \\r\\n)
  const normalized = text
    .replaceAll('\\r\\n', '\n')
    .replaceAll('\\n', '\n')
    .replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');

  let activeList: HTMLUListElement | HTMLOListElement | null = null;
  let activeListType: 'ul' | 'ol' | null = null;

  const closeList = (): void => {
    activeList = null;
    activeListType = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      closeList();
      continue;
    }

    const headingText = parseHeading(trimmed);
    if (headingText !== null) {
      closeList();
      const heading = document.createElement('h4');
      heading.className = 'answer-heading';
      appendInlineFormatted(heading, headingText);
      fragment.append(heading);
      continue;
    }

    const bulletText = parseBulletItem(trimmed);
    if (bulletText !== null) {
      if (activeListType !== 'ul' || !activeList) {
        activeList = document.createElement('ul');
        activeList.className = 'answer-list';
        activeListType = 'ul';
        fragment.append(activeList);
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, bulletText);
      activeList.append(li);
      continue;
    }

    const orderedText = parseOrderedItem(trimmed);
    if (orderedText !== null) {
      if (activeListType !== 'ol' || !activeList) {
        activeList = document.createElement('ol');
        activeList.className = 'answer-list';
        activeListType = 'ol';
        fragment.append(activeList);
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, orderedText);
      activeList.append(li);
      continue;
    }

    closeList();
    const paragraph = document.createElement('p');
    paragraph.className = 'answer-paragraph';
    appendInlineFormatted(paragraph, trimmed);
    fragment.append(paragraph);
  }

  return fragment;
}
