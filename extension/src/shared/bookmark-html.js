// Netscape Bookmark HTML export / import (no DOM dependency; testable in Node).

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function unescapeHtml(value) {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function safeHttpUrl(url) {
  const value = String(url || '').trim();
  return /^https?:\/\//i.test(value) && value.length <= 8192 ? value : '';
}

/** Build Netscape bookmark HTML from UI roots [{title, url, children}]. */
export function buildBookmarksHtml(roots, { title = 'Siu Bookmarks' } = {}) {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    `<TITLE>${escapeHtml(title)}</TITLE>`,
    `<H1>${escapeHtml(title)}</H1>`,
    '<DL><p>',
  ];
  const walk = (nodes, depth) => {
    const indent = '    '.repeat(depth);
    for (const node of nodes || []) {
      if (node.url) {
        lines.push(`${indent}<DT><A HREF="${escapeHtml(node.url)}">${escapeHtml(node.title || node.url)}</A>`);
      } else {
        lines.push(`${indent}<DT><H3>${escapeHtml(node.title || 'Folder')}</H3>`);
        lines.push(`${indent}<DL><p>`);
        walk(node.children || [], depth + 1);
        lines.push(`${indent}</DL><p>`);
      }
    }
  };
  for (const root of roots || []) {
    lines.push(`    <DT><H3>${escapeHtml(root.title || 'Folder')}</H3>`);
    lines.push('    <DL><p>');
    walk(root.children || [], 2);
    lines.push('    </DL><p>');
  }
  lines.push('</DL><p>');
  return lines.join('\n') + '\n';
}

/**
 * Parse Netscape bookmark HTML into a tree of items:
 *   {type:'folder', title, children:[...]} | {type:'bookmark', title, url}
 */
export function parseBookmarksHtml(html, { maxItems = 5000, maxDepth = 20 } = {}) {
  const text = String(html || '');
  const tokenRe = /<DL[^>]*>|<\/DL>|<DT>\s*<H3[^>]*>([\s\S]*?)<\/H3>|<DT>\s*<A\s+([^>]*)>([\s\S]*?)<\/A>/gi;
  const root = [];
  const stack = [root];
  let pendingFolder = null;
  let count = 0;
  let match;
  while ((match = tokenRe.exec(text))) {
    const token = match[0];
    if (/^<DL/i.test(token)) {
      if (pendingFolder) {
        if (stack.length < maxDepth) stack.push(pendingFolder.children);
        pendingFolder = null;
      }
      // The outermost <DL> corresponds to the root array already on the stack.
      continue;
    }
    if (/^<\/DL/i.test(token)) {
      if (stack.length > 1) stack.pop();
      pendingFolder = null;
      continue;
    }
    if (pendingFolder) pendingFolder = null;
    if (/^<DT>\s*<H3/i.test(token)) {
      if (count >= maxItems) break;
      count += 1;
      const folder = {
        type: 'folder',
        title: unescapeHtml(match[1].replace(/<[^>]+>/g, '').trim()) || 'Folder',
        children: [],
      };
      stack[stack.length - 1].push(folder);
      pendingFolder = folder;
      continue;
    }
    // Bookmark link
    const attrs = match[2] || '';
    const hrefMatch = attrs.match(/HREF\s*=\s*"([^"]*)"/i) || attrs.match(/HREF\s*=\s*'([^']*)'/i);
    const url = safeHttpUrl(unescapeHtml(hrefMatch ? hrefMatch[1] : ''));
    if (!url) continue;
    if (count >= maxItems) break;
    count += 1;
    const title = unescapeHtml((match[3] || '').replace(/<[^>]+>/g, '').trim()) || url;
    stack[stack.length - 1].push({ type: 'bookmark', title: title.slice(0, 300), url });
  }
  return root;
}
