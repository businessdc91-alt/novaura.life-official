// symbolIndex.js — Multi-language Workspace Semantic Symbol Indexer for Cybeni.
// Zero-dependency static analyzer covering JS, JSX, MJS, TS, TSX, C, C++, H, HPP, C#, CSS, and HTML.
// Extracts symbols, import/export dependency graphs, unresolved imports, missing named exports,
// circular dependencies, go-to-definition, workspace references, file ranking, and budgeted LLM context.

import { normalizePath, resolveImport } from './previewBuilder.js';

const JS_TS_EXT_RE = /\.(m?jsx?|tsx?)$/i;
const CPP_EXT_RE = /\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/i;
const CSHARP_EXT_RE = /\.(cs|csx)$/i;
const CSS_EXT_RE = /\.css$/i;
const HTML_EXT_RE = /\.html?$/i;

export const JS_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
  'return', 'throw', 'try', 'catch', 'finally', 'new', 'delete', 'typeof', 'void',
  'instanceof', 'in', 'of', 'await', 'yield', 'super', 'this', 'import', 'export',
  'from', 'as', 'class', 'function', 'const', 'let', 'var', 'extends', 'implements',
  'interface', 'type', 'enum', 'async', 'static', 'get', 'set', 'public', 'private',
  'protected', 'readonly', 'abstract', 'declare', 'namespace', 'true', 'false', 'null', 'undefined',
]);

export const NATIVE_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
  'return', 'throw', 'try', 'catch', 'finally', 'sizeof', 'alignof', 'decltype',
  'static_assert', 'typedef', 'using', 'namespace', 'class', 'struct', 'enum', 'union',
  'public', 'private', 'protected', 'virtual', 'override', 'final', 'const', 'constexpr',
  'static', 'inline', 'extern', 'template', 'typename', 'new', 'delete', 'operator',
  'where', 'when', 'lock', 'fixed', 'foreach', 'unchecked', 'checked', 'nameof', 'typeof',
  'void', 'int', 'long', 'short', 'char', 'bool', 'float', 'double', 'auto', 'string', 'true', 'false', 'nullptr',
]);

export function isKeyword(name) {
  return JS_KEYWORDS.has(name) || NATIVE_KEYWORDS.has(name);
}

const ASSET_STUB_RE = /^data:(image|audio|video|font|application\/octet-stream)/i;
const ENTRY_BOOST_RE = /^(src\/)?(main|index|App|Program)\.(jsx?|tsx?|cpp|c|cs|html)$/i;

export function detectLanguage(path) {
  const p = String(path || '').toLowerCase();
  if (p.endsWith('.tsx')) return 'tsx';
  if (p.endsWith('.ts')) return 'typescript';
  if (p.endsWith('.jsx')) return 'jsx';
  if (p.endsWith('.js') || p.endsWith('.mjs') || p.endsWith('.cjs')) return 'javascript';
  if (p.endsWith('.c')) return 'c';
  if (CPP_EXT_RE.test(p)) return 'cpp';
  if (CSHARP_EXT_RE.test(p)) return 'csharp';
  if (CSS_EXT_RE.test(p)) return 'css';
  if (HTML_EXT_RE.test(p)) return 'html';
  return 'text';
}

function isJsLike(lang) {
  return lang === 'javascript' || lang === 'jsx' || lang === 'typescript' || lang === 'tsx';
}

function computeLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, hi);
  return { line: idx + 1, column: offset - lineStarts[idx] + 1 };
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function relativeImportPath(fromPath, toPath) {
  const fromParts = normalizePath(fromPath).split('/').slice(0, -1);
  const toParts = normalizePath(toPath).split('/');
  let common = 0;
  while (common < fromParts.length && common < toParts.length - 1 && fromParts[common] === toParts[common]) {
    common++;
  }
  const ups = fromParts.length - common;
  const prefix = ups === 0 ? './' : '../'.repeat(ups);
  return prefix + toParts.slice(common).join('/');
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

const REGEX_PRECEDING_WORDS = new Set([
  'return', 'typeof', 'case', 'throw', 'await', 'yield', 'in', 'of', 'delete', 'void', 'new', 'else', 'do',
]);

const JSX_PRECEDING_WORDS = new Set([
  'return', 'case', 'throw', 'yield', 'await', 'default', 'else', 'do',
]);

function prevNonWsIndex(out, pos) {
  let k = pos - 1;
  while (k >= 0) {
    const c = out[k];
    if (typeof c === 'string' && c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') return k;
    k--;
  }
  return -1;
}

function readPrevWord(out, endIdx) {
  let start = endIdx;
  while (start > 0 && typeof out[start - 1] === 'string' && /[A-Za-z0-9_$]/.test(out[start - 1])) start--;
  return out.slice(start, endIdx + 1).join('');
}

function looksLikeRegexStart(out, pos, lang = 'javascript') {
  const k = prevNonWsIndex(out, pos);
  if (k < 0) return true;
  const ch = out[k];
  const isJsx = lang === 'jsx' || lang === 'tsx';
  if (isJsx) {
    if (ch === '<') return false;
    if (ch === '>') return k > 0 && out[k - 1] === '=';
  }
  if ((ch === '+' && k > 0 && out[k - 1] === '+') || (ch === '-' && k > 0 && out[k - 1] === '-')) {
    return false;
  }
  if ('([,=;:!&|?{}+-*%^~'.includes(ch)) return true;
  if (!isJsx && (ch === '<' || ch === '>')) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    return REGEX_PRECEDING_WORDS.has(readPrevWord(out, k));
  }
  return false;
}

function looksLikeJsxStart(out, pos) {
  const k = prevNonWsIndex(out, pos);
  if (k < 0) return true;
  const ch = out[k];
  if ('([,{=:?&|!;'.includes(ch)) return true;
  if (ch === '>' && k > 0 && out[k - 1] === '=') return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    return JSX_PRECEDING_WORDS.has(readPrevWord(out, k));
  }
  return false;
}

function isJsxTagOpen(src, pos) {
  const next = src[pos + 1];
  if (next === '>') return true; // Fragment <>
  if (!next || !/[A-Za-z_$]/.test(next)) return false;
  let j = pos + 2;
  while (j < src.length && /[A-Za-z0-9_.$-]/.test(src[j])) j++;
  const after = src[j];
  if (!after) return false;
  if (after === '>' || after === '/' || after === '<') return true;
  if (after === ' ' || after === '\t' || after === '\n' || after === '\r') {
    let w = j;
    while (w < src.length && (src[w] === ' ' || src[w] === '\t' || src[w] === '\n' || src[w] === '\r')) w++;
    // Reject TS generic arrow `<T extends Foo>(x: T) => ...`
    if (src.startsWith('extends', w) && /[\s<]/.test(src[w + 7] || '')) return false;
    return true;
  }
  return false;
}

/**
 * Replace comments and string interiors with spaces while keeping `\n` intact,
 * preserving exact 1-based line and column offsets across JS/JSX/TS/TSX/C/C++/C#/CSS/HTML.
 */
export function stripCommentsAndStringsPreserveLines(code, lang = 'javascript', { keepStrings = false } = {}) {
  const src = String(code || '');
  const out = new Array(src.length);
  const isHtml = lang === 'html';
  const isCss = lang === 'css';
  const isCpp = lang === 'cpp' || lang === 'c';
  const isCsharp = lang === 'csharp';
  const isJs = isJsLike(lang);
  const isJsx = lang === 'jsx' || lang === 'tsx';

  let i = 0;
  let inHtmlTag = false;
  const modeStack = []; // { kind: 'template-expr' | 'jsx-tag' | 'jsx-text' | 'jsx-expr', braceDepth?: number }

  const pushBlank = (pos, ch) => {
    out[pos] = ch === '\n' ? '\n' : ' ';
  };
  const emitChar = (pos, ch) => {
    out[pos] = keepStrings ? ch : (ch === '\n' ? '\n' : ' ');
  };

  const consumeJsxOpenTag = () => {
    if (src[i + 1] === '>') {
      out[i] = '<';
      out[i + 1] = '>';
      i += 2;
      modeStack.push({ kind: 'jsx-text' });
      return;
    }
    out[i] = '<';
    i++;
    while (i < src.length && /[A-Za-z0-9_.$-]/.test(src[i])) {
      out[i] = src[i];
      i++;
    }
    // Optional TSX generic arguments on JSX component: <Table<Row> ...>
    if (src[i] === '<') {
      let angle = 0;
      while (i < src.length) {
        const c = src[i];
        out[i] = c;
        i++;
        if (c === '<') angle++;
        else if (c === '>') {
          angle--;
          if (angle === 0) break;
        }
      }
    }
    modeStack.push({ kind: 'jsx-tag' });
  };

  const consumeTemplateBody = () => {
    while (i < src.length) {
      const tc = src[i];
      if (tc === '\\') {
        emitChar(i, tc);
        i++;
        if (i < src.length) { emitChar(i, src[i]); i++; }
        continue;
      }
      if (tc === '$' && src[i + 1] === '{') {
        out[i] = '$';
        out[i + 1] = '{';
        modeStack.push({ kind: 'template-expr', braceDepth: 1 });
        i += 2;
        return;
      }
      if (tc === '`') {
        out[i] = '`';
        i++;
        return;
      }
      emitChar(i, tc);
      i++;
    }
  };

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    // HTML mode: only treat quotes as string literals inside <...> tag headers
    if (isHtml) {
      if (ch === '<' && src.startsWith('<!--', i)) {
        const close = src.indexOf('-->', i + 4);
        const end = close === -1 ? src.length : close + 3;
        while (i < end) {
          pushBlank(i, src[i]);
          i++;
        }
        continue;
      }
      if (!inHtmlTag) {
        if (ch === '<' && next && /[A-Za-z/?!]/.test(next)) {
          inHtmlTag = true;
        }
        out[i] = ch;
        i++;
        continue;
      }
      if (ch === '>') {
        inHtmlTag = false;
        out[i] = ch;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        out[i] = quote;
        i++;
        while (i < src.length) {
          const sc = src[i];
          if (sc === quote) {
            out[i] = quote;
            i++;
            break;
          }
          emitChar(i, sc);
          i++;
        }
        continue;
      }
      out[i] = ch;
      i++;
      continue;
    }

    const top = modeStack.length > 0 ? modeStack[modeStack.length - 1] : null;

    // JSX text interior (>text< outside {...}): apostrophes, quotes, slashes are plain text
    if (top && top.kind === 'jsx-text') {
      if (ch === '{') {
        out[i] = '{';
        i++;
        modeStack.push({ kind: 'jsx-expr', braceDepth: 1 });
        continue;
      }
      if (ch === '}') {
        // Recover cleanly from unclosed JSX tags before an enclosing block's closing brace
        while (modeStack.length > 0 && modeStack[modeStack.length - 1].kind === 'jsx-text') {
          modeStack.pop();
        }
        continue;
      }
      if (ch === '<' && next === '/') {
        out[i] = '<';
        out[i + 1] = '/';
        i += 2;
        while (i < src.length && src[i] !== '>' && src[i] !== '<' && src[i] !== '}') {
          out[i] = src[i];
          i++;
        }
        if (i < src.length && src[i] === '>') {
          out[i] = '>';
          i++;
        }
        modeStack.pop();
        continue;
      }
      if (ch === '<' && isJsxTagOpen(src, i)) {
        consumeJsxOpenTag();
        continue;
      }
      emitChar(i, ch);
      i++;
      continue;
    }

    // JSX opening tag header (<Tag attr="x" prop={expr} />)
    if (top && top.kind === 'jsx-tag') {
      if (ch === '/' && next === '/') {
        while (i < src.length && src[i] !== '\n') { out[i] = ' '; i++; }
        continue;
      }
      if (ch === '/' && next === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
          pushBlank(i, src[i]);
          i++;
        }
        if (i < src.length) { out[i] = ' '; i++; }
        if (i < src.length) { out[i] = ' '; i++; }
        continue;
      }
      if (ch === '/' && next === '>') {
        out[i] = '/';
        out[i + 1] = '>';
        i += 2;
        modeStack.pop();
        continue;
      }
      if (ch === '>') {
        out[i] = '>';
        i++;
        top.kind = 'jsx-text';
        continue;
      }
      if (ch === '{') {
        out[i] = '{';
        i++;
        modeStack.push({ kind: 'jsx-expr', braceDepth: 1 });
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        out[i] = quote;
        i++;
        while (i < src.length) {
          const sc = src[i];
          if (sc === quote) {
            out[i] = quote;
            i++;
            break;
          }
          emitChar(i, sc);
          i++;
        }
        continue;
      }
      out[i] = ch;
      i++;
      continue;
    }

    // Line comment //
    if (!isCss && ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        pushBlank(i, src[i]);
        i++;
      }
      if (i < src.length) { out[i] = ' '; i++; }
      if (i < src.length) { out[i] = ' '; i++; }
      continue;
    }

    // Brace tracking inside template literal ${...} or JSX expression {...}
    if (isJs && top && (top.kind === 'template-expr' || top.kind === 'jsx-expr')) {
      if (ch === '{') {
        top.braceDepth++;
        out[i] = '{';
        i++;
        continue;
      }
      if (ch === '}') {
        top.braceDepth--;
        out[i] = '}';
        i++;
        if (top.braceDepth === 0) {
          modeStack.pop();
          if (top.kind === 'template-expr') {
            consumeTemplateBody();
          }
        }
        continue;
      }
    }

    // JSX opening tag in JS expression context
    if (isJsx && ch === '<' && looksLikeJsxStart(out, i) && isJsxTagOpen(src, i)) {
      consumeJsxOpenTag();
      continue;
    }

    // JS regex literal /.../flags
    if (isJs && ch === '/' && next !== '/' && next !== '*' && looksLikeRegexStart(out, i, lang)) {
      out[i] = '/';
      i++;
      let inClass = false;
      while (i < src.length) {
        const rc = src[i];
        if (rc === '\n') break;
        if (rc === '\\') {
          emitChar(i, rc);
          i++;
          if (i < src.length && src[i] !== '\n') { emitChar(i, src[i]); i++; }
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          out[i] = '/';
          i++;
          break;
        }
        emitChar(i, rc);
        i++;
      }
      continue;
    }

    // C++ raw string R"delim(...)delim"
    if (isCpp && ch === 'R' && next === '"') {
      const openParen = src.indexOf('(', i + 2);
      if (openParen > i + 1 && openParen - (i + 2) <= 16) {
        const delim = src.slice(i + 2, openParen);
        const endMarker = `)${delim}"`;
        const closePos = src.indexOf(endMarker, openParen + 1);
        if (closePos !== -1) {
          out[i] = keepStrings ? 'R' : ' ';
          out[i + 1] = '"';
          i += 2;
          const end = closePos + endMarker.length;
          while (i < end - 1) {
            emitChar(i, src[i]);
            i++;
          }
          out[i] = '"';
          i++;
          continue;
        }
      }
    }

    // C++14 digit separator: 1'000'000
    if (isCpp && ch === "'" && i > 0 && /[0-9a-fA-F]/.test(src[i - 1]) && next && /[0-9a-fA-F]/.test(next)) {
      out[i] = ch;
      i++;
      continue;
    }

    // JS template literal `...`
    if (isJs && ch === '`') {
      out[i] = '`';
      i++;
      consumeTemplateBody();
      continue;
    }

    // C# verbatim string @"..."
    if (isCsharp && ch === '@' && next === '"') {
      out[i] = keepStrings ? '@' : ' ';
      out[i + 1] = '"';
      i += 2;
      while (i < src.length) {
        const sc = src[i];
        if (sc === '"' && src[i + 1] === '"') {
          emitChar(i, sc);
          emitChar(i + 1, src[i + 1]);
          i += 2;
          continue;
        }
        if (sc === '"') {
          out[i] = '"';
          i++;
          break;
        }
        emitChar(i, sc);
        i++;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out[i] = quote;
      i++;
      while (i < src.length) {
        const sc = src[i];
        if (sc === '\\') {
          emitChar(i, sc);
          i++;
          if (i < src.length) { emitChar(i, src[i]); i++; }
          continue;
        }
        if (sc === quote) {
          out[i] = quote;
          i++;
          break;
        }
        if (sc === '\n') {
          out[i] = '\n';
          i++;
          break;
        }
        emitChar(i, sc);
        i++;
      }
      continue;
    }

    out[i] = ch;
    i++;
  }

  return out.join('');
}

function computeBraceDepths(stripped) {
  const depths = new Int32Array(stripped.length);
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    depths[i] = depth;
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
  }
  return depths;
}

function findMatchingBraceOffset(stripped, openBraceOffset) {
  if (openBraceOffset < 0 || stripped[openBraceOffset] !== '{') return -1;
  let depth = 0;
  for (let i = openBraceOffset; i < stripped.length; i++) {
    if (stripped[i] === '{') depth++;
    else if (stripped[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return stripped.length - 1;
}

function computeBlockEndLine(stripped, startOffset, lineStarts, fallbackEndOffset = -1) {
  const openPos = stripped.indexOf('{', startOffset);
  const semiPos = stripped.indexOf(';', startOffset);
  if (openPos !== -1 && (semiPos === -1 || openPos < semiPos)) {
    const closePos = findMatchingBraceOffset(stripped, openPos);
    if (closePos !== -1) return offsetToLineCol(lineStarts, closePos).line;
  }
  if (fallbackEndOffset >= 0) return offsetToLineCol(lineStarts, fallbackEndOffset).line;
  if (semiPos !== -1) return offsetToLineCol(lineStarts, semiPos).line;
  return offsetToLineCol(lineStarts, startOffset).line;
}

function buildSignature(origLines, line, maxChars = 150) {
  const raw = String(origLines[line - 1] || '').trim();
  const cut = raw.replace(/\{[\s\S]*$/, '').trim() || raw;
  return cut.length > maxChars ? `${cut.slice(0, maxChars - 1)}…` : cut;
}

function makeSymbol({ path, name, kind, line, column, endLine, exported = false, exportKind = null, signature = '', container = null, language }) {
  return {
    id: `${path}:${line}:${column}:${kind}:${name}`,
    name,
    kind,
    path,
    line,
    column,
    endLine: Math.max(line, endLine || line),
    exported: Boolean(exported),
    exportKind: exported ? (exportKind || 'named') : null,
    signature,
    container: container || null,
    language,
  };
}

function parseImportClause(clause) {
  const bindings = [];
  const raw = clause.trim();
  if (!raw) return bindings;

  const braceStart = raw.indexOf('{');
  const braceEnd = raw.lastIndexOf('}');
  let beforeBrace = raw;
  if (braceStart !== -1 && braceEnd > braceStart) {
    beforeBrace = raw.slice(0, braceStart).replace(/,\s*$/, '').trim();
    const namedBody = raw.slice(braceStart + 1, braceEnd);
    for (const part of namedBody.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      if (asMatch) {
        bindings.push({ kind: 'named', imported: asMatch[1], local: asMatch[2] });
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
        bindings.push({ kind: 'named', imported: cleaned, local: cleaned });
      }
    }
  }

  if (beforeBrace) {
    for (const part of beforeBrace.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const nsMatch = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      if (nsMatch) {
        bindings.push({ kind: 'namespace', imported: '*', local: nsMatch[1] });
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
        bindings.push({ kind: 'default', imported: 'default', local: cleaned });
      }
    }
  }
  return bindings;
}

function skipExprUntil(stripped, startPos, stopChars) {
  let i = startPos;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === '(') paren++;
    else if (ch === ')') {
      if (paren === 0 && stopChars.includes(')')) break;
      paren = Math.max(0, paren - 1);
    } else if (ch === '[') bracket++;
    else if (ch === ']') {
      if (bracket === 0 && stopChars.includes(']')) break;
      bracket = Math.max(0, bracket - 1);
    } else if (ch === '{') brace++;
    else if (ch === '}') {
      if (brace === 0 && stopChars.includes('}')) break;
      brace = Math.max(0, brace - 1);
    } else if (paren === 0 && bracket === 0 && brace === 0 && stopChars.includes(ch)) {
      break;
    }
    i++;
  }
  return i;
}

function parseBindingPattern(stripped, startPos) {
  let i = startPos;
  while (i < stripped.length && /\s/.test(stripped[i])) i++;
  const names = [];
  if (i >= stripped.length) return { names, endPos: i, destructured: false };

  const ch = stripped[i];
  if (ch === '{') {
    i++;
    while (i < stripped.length) {
      while (i < stripped.length && (/\s/.test(stripped[i]) || stripped[i] === ',')) i++;
      if (i >= stripped.length || stripped[i] === '}') {
        if (stripped[i] === '}') i++;
        break;
      }
      if (stripped.startsWith('...', i)) {
        i += 3;
        while (i < stripped.length && /\s/.test(stripped[i])) i++;
        const idStart = i;
        while (i < stripped.length && /[A-Za-z0-9_$]/.test(stripped[i])) i++;
        const name = stripped.slice(idStart, i);
        if (name && !JS_KEYWORDS.has(name)) names.push({ name, offset: idStart });
        continue;
      }
      if (stripped[i] === '[') {
        i = skipExprUntil(stripped, i + 1, ']');
        if (stripped[i] === ']') i++;
        while (i < stripped.length && /\s/.test(stripped[i])) i++;
        if (stripped[i] === ':') {
          const inner = parseBindingPattern(stripped, i + 1);
          names.push(...inner.names);
          i = inner.endPos;
        }
      } else if (/[A-Za-z_$]/.test(stripped[i])) {
        const keyStart = i;
        while (i < stripped.length && /[A-Za-z0-9_$]/.test(stripped[i])) i++;
        const keyName = stripped.slice(keyStart, i);
        while (i < stripped.length && /\s/.test(stripped[i])) i++;
        if (stripped[i] === ':') {
          const inner = parseBindingPattern(stripped, i + 1);
          names.push(...inner.names);
          i = inner.endPos;
        } else if (keyName && !JS_KEYWORDS.has(keyName)) {
          names.push({ name: keyName, offset: keyStart });
        }
      } else {
        i = skipExprUntil(stripped, i + 1, ',}');
      }
      while (i < stripped.length && /\s/.test(stripped[i])) i++;
      if (stripped[i] === '=') {
        i = skipExprUntil(stripped, i + 1, ',}');
      }
    }
    return { names, endPos: i, destructured: true };
  }

  if (ch === '[') {
    i++;
    while (i < stripped.length) {
      while (i < stripped.length && /\s/.test(stripped[i])) i++;
      if (i >= stripped.length || stripped[i] === ']') {
        if (stripped[i] === ']') i++;
        break;
      }
      if (stripped[i] === ',') {
        i++;
        continue;
      }
      if (stripped.startsWith('...', i)) i += 3;
      const inner = parseBindingPattern(stripped, i);
      names.push(...inner.names);
      if (inner.endPos <= i) {
        i = skipExprUntil(stripped, i + 1, ',]');
      } else {
        i = inner.endPos;
      }
      while (i < stripped.length && /\s/.test(stripped[i])) i++;
      if (stripped[i] === '=') {
        i = skipExprUntil(stripped, i + 1, ',]');
      }
    }
    return { names, endPos: i, destructured: true };
  }

  if (/[A-Za-z_$]/.test(ch)) {
    const idStart = i;
    while (i < stripped.length && /[A-Za-z0-9_$]/.test(stripped[i])) i++;
    const name = stripped.slice(idStart, i);
    if (name && !JS_KEYWORDS.has(name)) names.push({ name, offset: idStart });
    return { names, endPos: i, destructured: false };
  }

  return { names, endPos: i, destructured: false };
}

function parseVarStatementDeclarators(stripped, startPos) {
  const declarators = [];
  let i = startPos;
  const contPrev = '=+-*/%&|^?:,.([{>';
  const contNext = ',.?:&|+-*/';

  while (i < stripped.length) {
    const pat = parseBindingPattern(stripped, i);
    if (!pat.names.length || pat.endPos <= i) break;
    i = pat.endPos;
    while (i < stripped.length && (stripped[i] === ' ' || stripped[i] === '\t')) i++;
    // Optional TS definite assignment `!` or type annotation `: Type`
    if (stripped[i] === '!') {
      i++;
      while (i < stripped.length && (stripped[i] === ' ' || stripped[i] === '\t')) i++;
    }
    if (stripped[i] === ':') {
      i++;
      let angle = 0;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      while (i < stripped.length) {
        const c = stripped[i];
        if (c === '<') angle++;
        else if (c === '>') angle = Math.max(0, angle - 1);
        else if (c === '(') paren++;
        else if (c === ')') paren = Math.max(0, paren - 1);
        else if (c === '[') bracket++;
        else if (c === ']') bracket = Math.max(0, bracket - 1);
        else if (c === '{') brace++;
        else if (c === '}') brace = Math.max(0, brace - 1);
        else if (angle === 0 && paren === 0 && bracket === 0 && brace === 0 && (c === '=' || c === ',' || c === ';' || c === '\n')) {
          break;
        }
        i++;
      }
    }
    while (i < stripped.length && (stripped[i] === ' ' || stripped[i] === '\t')) i++;

    let rhsStart = -1;
    if (stripped[i] === '=') {
      i++;
      while (i < stripped.length && /\s/.test(stripped[i])) i++;
      rhsStart = i;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      let lastNonWs = '=';
      while (i < stripped.length) {
        const c = stripped[i];
        if (c === '(') paren++;
        else if (c === ')') paren = Math.max(0, paren - 1);
        else if (c === '[') bracket++;
        else if (c === ']') bracket = Math.max(0, bracket - 1);
        else if (c === '{') brace++;
        else if (c === '}') brace = Math.max(0, brace - 1);
        else if (paren === 0 && bracket === 0 && brace === 0) {
          if (c === ';' || c === ',') break;
          if (c === '\n') {
            let look = i + 1;
            while (look < stripped.length && (stripped[look] === ' ' || stripped[look] === '\t' || stripped[look] === '\r')) look++;
            const nextCh = stripped[look] || '';
            if (!contPrev.includes(lastNonWs) && (!nextCh || !contNext.includes(nextCh))) {
              break;
            }
          }
        }
        if (c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n') lastNonWs = c;
        i++;
      }
    }

    declarators.push({ names: pat.names, destructured: pat.destructured, rhsStart, endPos: i });

    while (i < stripped.length && (stripped[i] === ' ' || stripped[i] === '\t')) i++;
    if (stripped[i] === ',') {
      i++;
      continue;
    }
    break;
  }

  return declarators;
}

function extractJsTsSymbolsAndImports(path, content, language, fileSet) {
  const stripped = stripCommentsAndStringsPreserveLines(content, language);
  const lineStarts = computeLineStarts(content);
  const origLines = content.split('\n');
  const depths = computeBraceDepths(stripped);

  const symbols = [];
  const namedExports = new Set();
  const exportAliases = new Map(); // exportedName -> localName
  let defaultExport = null;
  let hasStarExport = false;
  const imports = [];
  const isJsxLang = language === 'jsx' || language === 'tsx';

  // 1. Imports and re-exports (matched on stripped source so string literals never emit fake imports,
  //    then reading the exact specifier substring from original content at that byte offset)
  const staticImportFromRe = /\bimport\s+([^;'"`]+?)\s+from\s+(['"])([^'"\n]*)\2/g;
  let m;
  while ((m = staticImportFromRe.exec(stripped)) !== null) {
    if (depths[m.index] !== 0) continue;
    const quotePos = m.index + m[0].lastIndexOf(m[2] + m[3] + m[2]);
    const specOffset = quotePos + 1;
    const spec = content.slice(specOffset, specOffset + m[3].length);
    if (!spec) continue;
    const { line, column } = offsetToLineCol(lineStarts, specOffset);
    const isRel = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
    const resolvedPath = isRel ? resolveImport(path, spec, fileSet) : null;
    imports.push({
      spec,
      resolvedPath,
      isRelative: isRel,
      kind: 'import',
      bindings: parseImportClause(m[1]),
      line,
      column,
    });
  }

  const sideEffectImportRe = /\bimport\s+(['"])([^'"\n]*)\1/g;
  while ((m = sideEffectImportRe.exec(stripped)) !== null) {
    if (depths[m.index] !== 0) continue;
    const quotePos = m.index + m[0].indexOf(m[1] + m[2] + m[1]);
    const specOffset = quotePos + 1;
    const spec = content.slice(specOffset, specOffset + m[2].length);
    if (!spec) continue;
    const { line, column } = offsetToLineCol(lineStarts, specOffset);
    const isRel = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
    const resolvedPath = isRel ? resolveImport(path, spec, fileSet) : null;
    imports.push({ spec, resolvedPath, isRelative: isRel, kind: 'side-effect', bindings: [], line, column });
  }

  const reExportFromRe = /\bexport\s+(?:type\s+)?(\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^};'"`]*\})\s+from\s+(['"])([^'"\n]*)\2/g;
  while ((m = reExportFromRe.exec(stripped)) !== null) {
    if (depths[m.index] !== 0) continue;
    const clause = m[1].trim();
    const quotePos = m.index + m[0].lastIndexOf(m[2] + m[3] + m[2]);
    const specOffset = quotePos + 1;
    const spec = content.slice(specOffset, specOffset + m[3].length);
    if (!spec) continue;
    const { line, column } = offsetToLineCol(lineStarts, specOffset);
    const isRel = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
    const resolvedPath = isRel ? resolveImport(path, spec, fileSet) : null;
    if (clause === '*') {
      hasStarExport = true;
      imports.push({ spec, resolvedPath, isRelative: isRel, kind: 'reexport-all', bindings: [], line, column });
    } else if (clause.startsWith('*')) {
      const nsMatch = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clause);
      if (nsMatch) namedExports.add(nsMatch[1]);
      imports.push({ spec, resolvedPath, isRelative: isRel, kind: 'reexport-ns', bindings: [], line, column });
    } else {
      const bindings = parseImportClause(clause);
      for (const b of bindings) {
        if (b.local === 'default') defaultExport = { name: b.imported, line };
        else namedExports.add(b.local);
      }
      imports.push({ spec, resolvedPath, isRelative: isRel, kind: 'reexport', bindings, line, column });
    }
  }

  const dynamicImportRe = /\bimport\s*\(\s*(['"])([^'"\n]*)\1\s*\)/g;
  while ((m = dynamicImportRe.exec(stripped)) !== null) {
    const quotePos = m.index + m[0].indexOf(m[1] + m[2] + m[1]);
    const specOffset = quotePos + 1;
    const spec = content.slice(specOffset, specOffset + m[2].length);
    if (!spec) continue;
    const { line, column } = offsetToLineCol(lineStarts, specOffset);
    const isRel = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
    const resolvedPath = isRel ? resolveImport(path, spec, fileSet) : null;
    imports.push({ spec, resolvedPath, isRelative: isRel, kind: 'dynamic', bindings: [], line, column });
  }

  const hasReactImport = imports.some(imp => imp.spec === 'react');

  // 2. Classes and their methods
  const classRanges = [];
  const classDeclRe = /\b(?:(export)\s+(?:(default)\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  while ((m = classDeclRe.exec(stripped)) !== null) {
    if (depths[m.index] > 1) continue;
    const isExported = Boolean(m[1]);
    const exportKind = m[2] ? 'default' : (isExported ? 'named' : null);
    const name = m[3];
    const nameOffset = m.index + m[0].lastIndexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const openBrace = stripped.indexOf('{', m.index + m[0].length);
    const semiPos = stripped.indexOf(';', m.index + m[0].length);
    const hasBody = openBrace !== -1 && (semiPos === -1 || openBrace < semiPos);
    const closeBrace = hasBody ? findMatchingBraceOffset(stripped, openBrace) : -1;
    const endLine = closeBrace !== -1 ? offsetToLineCol(lineStarts, closeBrace).line : line;
    symbols.push(makeSymbol({
      path,
      name,
      kind: 'class',
      line,
      column,
      endLine,
      exported: isExported,
      exportKind,
      signature: buildSignature(origLines, line),
      language,
    }));
    if (isExported) {
      if (exportKind === 'default') defaultExport = { name, line };
      else namedExports.add(name);
    }
    if (hasBody && closeBrace > openBrace) {
      classRanges.push({ name, bodyStart: openBrace + 1, bodyEnd: closeBrace, bodyDepth: depths[openBrace] + 1 });
    }
  }

  for (const cls of classRanges) {
    const body = stripped.slice(cls.bodyStart, cls.bodyEnd);
    const methodRe = /(?:^|[;\n}])\s*(?:(?:public|private|protected|readonly|override|static|async|get|set)\s+)*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{;\n]+>)?\s*\(/g;
    let mm;
    while ((mm = methodRe.exec(body)) !== null) {
      const name = mm[1];
      if (JS_KEYWORDS.has(name)) continue;
      const absNameOffset = cls.bodyStart + mm.index + mm[0].lastIndexOf(name);
      if (depths[absNameOffset] !== cls.bodyDepth) continue;
      const { line, column } = offsetToLineCol(lineStarts, absNameOffset);
      const endLine = computeBlockEndLine(stripped, absNameOffset, lineStarts);
      symbols.push(makeSymbol({
        path,
        name,
        kind: 'method',
        line,
        column,
        endLine,
        signature: buildSignature(origLines, line),
        container: cls.name,
        language,
      }));
    }

    const arrowFieldRe = /(?:^|[;\n}])\s*(?:(?:public|private|protected|readonly|static)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=;\n]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g;
    while ((mm = arrowFieldRe.exec(body)) !== null) {
      const name = mm[1];
      if (JS_KEYWORDS.has(name)) continue;
      const absNameOffset = cls.bodyStart + mm.index + mm[0].indexOf(name);
      if (depths[absNameOffset] !== cls.bodyDepth) continue;
      const { line, column } = offsetToLineCol(lineStarts, absNameOffset);
      const endLine = computeBlockEndLine(stripped, absNameOffset, lineStarts);
      symbols.push(makeSymbol({
        path,
        name,
        kind: 'method',
        line,
        column,
        endLine,
        signature: buildSignature(origLines, line),
        container: cls.name,
        language,
      }));
    }
  }

  // 3. Functions (regular, export default & TS export declare function)
  const fnRe = /\b(?:(export)\s+(?:(default)\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*(\*)?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{;]+>)?\s*\(/g;
  while ((m = fnRe.exec(stripped)) !== null) {
    if (depths[m.index] > 0) continue;
    const isExported = Boolean(m[1]);
    const exportKind = m[2] ? 'default' : (isExported ? 'named' : null);
    const name = m[4];
    const nameOffset = m.index + m[0].lastIndexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const openBrace = stripped.indexOf('{', m.index + m[0].length);
    const semiPos = stripped.indexOf(';', m.index + m[0].length);
    const hasBody = openBrace !== -1 && (semiPos === -1 || openBrace < semiPos);
    const closeBrace = hasBody ? findMatchingBraceOffset(stripped, openBrace) : -1;
    const endLine = closeBrace !== -1 ? offsetToLineCol(lineStarts, closeBrace).line : line;
    const bodyText = hasBody && closeBrace > openBrace ? content.slice(openBrace, closeBrace + 1) : '';
    const isComponent = /^[A-Z]/.test(name) && (isJsxLang || hasReactImport || /<[A-Za-z]/.test(bodyText));
    symbols.push(makeSymbol({
      path,
      name,
      kind: isComponent ? 'component' : 'function',
      line,
      column,
      endLine,
      exported: isExported,
      exportKind,
      signature: buildSignature(origLines, line),
      language,
    }));
    if (isExported) {
      if (exportKind === 'default') defaultExport = { name, line };
      else namedExports.add(name);
    }
  }

  // 4. Top-level const / let / var (multi-declarator, destructured, TS declare, components, arrows, variables)
  const varStmtRe = /(?:^|[\n;])\s*(?:(export)\s+)?(?:declare\s+)?(?:const|let|var)(?=\s+(?!(?:enum|interface|type)\b))/g;
  while ((m = varStmtRe.exec(stripped)) !== null) {
    const declOffset = m.index + m[0].search(/\S/);
    if (depths[declOffset] !== 0) continue;
    const isExported = Boolean(m[1]);
    const afterKw = m.index + m[0].length;
    const declarators = parseVarStatementDeclarators(stripped, afterKw);
    for (const decl of declarators) {
      const rhsSnippet = decl.rhsStart >= 0 ? stripped.slice(decl.rhsStart, decl.rhsStart + 180) : '';
      const isFnLike = !decl.destructured && decl.rhsStart >= 0
        && /^(?:async\s+)?(?:\([^)]*\)\s*(?::[^=>{]+)?=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|function\b|(?:React\.)?(?:memo|forwardRef)\s*\()/.test(rhsSnippet);
      for (const bound of decl.names) {
        const { line, column } = offsetToLineCol(lineStarts, bound.offset);
        const kind = isFnLike ? (/^[A-Z]/.test(bound.name) ? 'component' : 'function') : 'variable';
        let endLine = line;
        if (!decl.destructured && decl.rhsStart >= 0 && (isFnLike || rhsSnippet.startsWith('{'))) {
          endLine = computeBlockEndLine(stripped, decl.rhsStart, lineStarts);
        }
        symbols.push(makeSymbol({
          path,
          name: bound.name,
          kind,
          line,
          column,
          endLine,
          exported: isExported,
          exportKind: isExported ? 'named' : null,
          signature: buildSignature(origLines, line),
          language,
        }));
        if (isExported) namedExports.add(bound.name);
      }
    }
  }

  // 5. TypeScript interfaces, types, enums
  const tsTypeRe = /(?:^|[\n;])\s*(?:(export)\s+(?:declare\s+)?)?(?:(const)\s+)?(interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  while ((m = tsTypeRe.exec(stripped)) !== null) {
    const declOffset = m.index + m[0].search(/\S/);
    if (depths[declOffset] !== 0) continue;
    const isExported = Boolean(m[1]);
    const kind = m[3];
    const name = m[4];
    const nameOffset = m.index + m[0].lastIndexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const endLine = kind === 'type' ? line : computeBlockEndLine(stripped, nameOffset, lineStarts);
    symbols.push(makeSymbol({
      path,
      name,
      kind,
      line,
      column,
      endLine,
      exported: isExported,
      exportKind: isExported ? 'named' : null,
      signature: buildSignature(origLines, line),
      language,
    }));
    if (isExported) namedExports.add(name);
  }

  // 6. Named export lists `export { a, b as c }` (not `from '...'`) & `export default Ident`
  const namedExportListRe = /\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/g;
  while ((m = namedExportListRe.exec(stripped)) !== null) {
    if (depths[m.index] !== 0) continue;
    const { line } = offsetToLineCol(lineStarts, m.index);
    for (const part of m[1].split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      const localName = asMatch ? asMatch[1] : cleaned;
      const exportedName = asMatch ? asMatch[2] : cleaned;
      if (exportedName === 'default') {
        defaultExport = { name: localName, line };
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportedName)) {
        namedExports.add(exportedName);
        exportAliases.set(exportedName, localName);
      }
      for (const sym of symbols) {
        if (sym.name === localName) {
          sym.exported = true;
          sym.exportKind = exportedName === 'default' ? 'default' : (sym.exportKind || 'named');
        }
      }
    }
  }

  const exportDefaultIdentRe = /\bexport\s+default\s+(?!(?:async\s+)?function\b|class\b)([A-Za-z_$][A-Za-z0-9_$]*)?/g;
  while ((m = exportDefaultIdentRe.exec(stripped)) !== null) {
    if (depths[m.index] !== 0) continue;
    const { line } = offsetToLineCol(lineStarts, m.index);
    const ident = m[1] || null;
    if (ident && !JS_KEYWORDS.has(ident)) {
      defaultExport = { name: ident, line };
      for (const sym of symbols) {
        if (sym.name === ident) {
          sym.exported = true;
          sym.exportKind = 'default';
        }
      }
    } else if (!defaultExport) {
      defaultExport = { name: null, line };
    }
  }

  return {
    symbols,
    imports,
    exportsMeta: { namedExports, exportAliases, defaultExport, hasStarExport },
  };
}

function extractCppSymbolsAndImports(path, content, language, fileSet) {
  const commentStripped = stripCommentsAndStringsPreserveLines(content, language, { keepStrings: true });
  const stripped = stripCommentsAndStringsPreserveLines(content, language);
  const lineStarts = computeLineStarts(content);
  const origLines = content.split('\n');
  const depths = computeBraceDepths(stripped);
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

  const symbols = [];
  const imports = [];

  // #include "local.h" (match on stripped so raw strings/comments never emit fake includes, then read from content)
  const incRe = /^[ \t]*#[ \t]*include[ \t]*"([^"\n]*)"/gm;
  let m;
  while ((m = incRe.exec(stripped)) !== null) {
    const quotePos = m.index + m[0].indexOf(`"${m[1]}"`);
    const specOffset = quotePos + 1;
    const spec = content.slice(specOffset, specOffset + m[1].length);
    if (!spec) continue;
    const clean = normalizePath(spec);
    const candidates = [
      normalizePath(dir ? `${dir}/${spec}` : spec),
      clean,
      normalizePath(`include/${spec}`),
      normalizePath(`src/${spec}`),
    ].filter(Boolean);
    const resolvedPath = candidates.find(c => fileSet.has(c)) || null;
    const { line, column } = offsetToLineCol(lineStarts, specOffset);
    imports.push({
      spec,
      resolvedPath,
      isRelative: true,
      kind: 'include',
      bindings: [],
      line,
      column,
    });
  }

  // #define MACRO
  const macroRe = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_][A-Za-z0-9_]*)/gm;
  while ((m = macroRe.exec(commentStripped)) !== null) {
    const name = m[1];
    const nameOffset = m.index + m[0].lastIndexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    symbols.push(makeSymbol({
      path,
      name,
      kind: 'macro',
      line,
      column,
      endLine: line,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language,
    }));
  }

  // Namespaces, classes, structs, enums
  const containerRanges = [];
  const nsRe = /\bnamespace\s+([A-Za-z_][A-Za-z0-9_:]*)\s*\{/g;
  while ((m = nsRe.exec(stripped)) !== null) {
    const name = m[1];
    const nameOffset = m.index + m[0].indexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = findMatchingBraceOffset(stripped, openBrace);
    const endLine = offsetToLineCol(lineStarts, closeBrace).line;
    symbols.push(makeSymbol({
      path,
      name,
      kind: 'namespace',
      line,
      column,
      endLine,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language,
    }));
    containerRanges.push({ kind: 'namespace', name, bodyStart: openBrace + 1, bodyEnd: closeBrace, bodyDepth: depths[openBrace] + 1 });
  }

  const typeRe = /\b(class|struct|enum(?:\s+(?:class|struct))?)\s+([A-Za-z_][A-Za-z0-9_]*)(?:[^{;]*?)\{/g;
  while ((m = typeRe.exec(stripped)) !== null) {
    const rawKind = m[1];
    const kind = rawKind.startsWith('enum') ? 'enum' : rawKind;
    const name = m[2];
    const nameOffset = m.index + m[0].indexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = findMatchingBraceOffset(stripped, openBrace);
    const endLine = offsetToLineCol(lineStarts, closeBrace).line;
    symbols.push(makeSymbol({
      path,
      name,
      kind,
      line,
      column,
      endLine,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language,
    }));
    if (kind === 'class' || kind === 'struct') {
      containerRanges.push({ kind, name, bodyStart: openBrace + 1, bodyEnd: closeBrace, bodyDepth: depths[openBrace] + 1 });
    }
  }

  // Functions & methods (outside function bodies; supports multi-arg templates like std::pair<int, int>)
  const fnRe = /(?:^|[;\n{}])\s*(?:template\s*<[^>]*>\s*)?(?:(?:static|inline|virtual|explicit|extern|constexpr|friend|WINAPI|APIENTRY|CALLBACK)\s+)*(?:[A-Za-z_][A-Za-z0-9_:<>,*&\s]{0,100}?)\b([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_~][A-Za-z0-9_]*)?)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?:->[^{;]+)?(\{|;)/g;
  const isHeader = /\.(h|hh|hpp|hxx)$/i.test(path);
  while ((m = fnRe.exec(stripped)) !== null) {
    const rawName = m[1];
    const terminator = m[2];
    if (terminator === ';' && !isHeader) continue;
    const shortName = rawName.includes('::') ? rawName.split('::').pop() : rawName;
    if (NATIVE_KEYWORDS.has(shortName)) continue;
    const nameOffset = m.index + m[0].lastIndexOf(rawName);
    const d = depths[nameOffset];
    // Check if inside a container (class/struct/namespace) at that container's direct member depth, or top-level (d === 0)
    const enclosing = containerRanges.filter(r => nameOffset >= r.bodyStart && nameOffset < r.bodyEnd && r.bodyDepth === d);
    if (d > 0 && enclosing.length === 0) continue;
    const clsContainer = enclosing.find(r => r.kind === 'class' || r.kind === 'struct');
    const nsContainer = enclosing.find(r => r.kind === 'namespace');
    const classPrefix = rawName.includes('::') ? rawName.slice(0, rawName.lastIndexOf('::')) : null;
    const container = clsContainer?.name || classPrefix || nsContainer?.name || null;
    const kind = (clsContainer || classPrefix) ? 'method' : 'function';
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const endLine = terminator === '{' ? computeBlockEndLine(stripped, nameOffset, lineStarts) : line;
    symbols.push(makeSymbol({
      path,
      name: shortName,
      kind,
      line,
      column,
      endLine,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      container,
      language,
    }));
  }

  return { symbols, imports, exportsMeta: { namedExports: new Set(symbols.map(s => s.name)), exportAliases: new Map(), defaultExport: null, hasStarExport: false } };
}

function extractCsharpSymbols(path, content, language) {
  const stripped = stripCommentsAndStringsPreserveLines(content, language);
  const lineStarts = computeLineStarts(content);
  const origLines = content.split('\n');
  const depths = computeBraceDepths(stripped);
  const symbols = [];
  const typeRanges = [];
  let activeNamespace = null;

  const nsRe = /\bnamespace\s+([A-Za-z_][A-Za-z0-9_.]*)\s*(\{|;)/g;
  let m;
  while ((m = nsRe.exec(stripped)) !== null) {
    const name = m[1];
    const nameOffset = m.index + m[0].indexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    let endLine = origLines.length;
    if (m[2] === '{') {
      const openBrace = m.index + m[0].length - 1;
      const closeBrace = findMatchingBraceOffset(stripped, openBrace);
      endLine = offsetToLineCol(lineStarts, closeBrace).line;
    }
    activeNamespace = name;
    symbols.push(makeSymbol({
      path,
      name,
      kind: 'namespace',
      line,
      column,
      endLine,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language,
    }));
  }

  const typeRe = /\b(?:(?:public|internal|private|protected|static|abstract|sealed|partial|readonly)\s+)*(class|struct|interface|record|enum)\s+([A-Za-z_][A-Za-z0-9_]*)[^{;]*\{/g;
  while ((m = typeRe.exec(stripped)) !== null) {
    const kind = m[1];
    const name = m[2];
    const nameOffset = m.index + m[0].lastIndexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = findMatchingBraceOffset(stripped, openBrace);
    const endLine = offsetToLineCol(lineStarts, closeBrace).line;
    const isPublic = /\bpublic\b/.test(m[0]);
    symbols.push(makeSymbol({
      path,
      name,
      kind,
      line,
      column,
      endLine,
      exported: isPublic,
      exportKind: isPublic ? 'named' : null,
      signature: buildSignature(origLines, line),
      container: activeNamespace,
      language,
    }));
    if (kind !== 'enum') {
      typeRanges.push({ name, bodyStart: openBrace + 1, bodyEnd: closeBrace, bodyDepth: depths[openBrace] + 1 });
    }
  }

  for (const tr of typeRanges) {
    const body = stripped.slice(tr.bodyStart, tr.bodyEnd);
    // Methods
    const methodRe = /(?:^|[;\n{}])\s*(?:\[[^\]]*\]\s*)*(?:(?:public|internal|private|protected|static|virtual|override|abstract|sealed|async|extern|new|partial)\s+)+[A-Za-z_][A-Za-z0-9_.<>[\]?,\s]{0,60}?\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*\([^;{}]*\)\s*(?:where\s+[^{;]+)?(\{|=>|;)/g;
    let mm;
    while ((mm = methodRe.exec(body)) !== null) {
      const name = mm[1];
      if (NATIVE_KEYWORDS.has(name)) continue;
      const absNameOffset = tr.bodyStart + mm.index + mm[0].lastIndexOf(name);
      if (depths[absNameOffset] !== tr.bodyDepth) continue;
      const { line, column } = offsetToLineCol(lineStarts, absNameOffset);
      const endLine = mm[2] === '{' ? computeBlockEndLine(stripped, absNameOffset, lineStarts) : line;
      symbols.push(makeSymbol({
        path,
        name,
        kind: 'method',
        line,
        column,
        endLine,
        exported: /\bpublic\b/.test(mm[0]),
        exportKind: /\bpublic\b/.test(mm[0]) ? 'named' : null,
        signature: buildSignature(origLines, line),
        container: tr.name,
        language,
      }));
    }

    // Properties
    const propRe = /(?:^|[;\n{}])\s*(?:(?:public|internal|private|protected|static|virtual|override|abstract|sealed|required|new)\s+)+[A-Za-z_][A-Za-z0-9_.<>[\]?,\s]{0,60}?\b([A-Za-z_][A-Za-z0-9_]*)\s*\{\s*(?:get|set|init)\b/g;
    while ((mm = propRe.exec(body)) !== null) {
      const name = mm[1];
      if (NATIVE_KEYWORDS.has(name)) continue;
      const absNameOffset = tr.bodyStart + mm.index + mm[0].lastIndexOf(name);
      if (depths[absNameOffset] !== tr.bodyDepth) continue;
      const { line, column } = offsetToLineCol(lineStarts, absNameOffset);
      symbols.push(makeSymbol({
        path,
        name,
        kind: 'property',
        line,
        column,
        endLine: line,
        exported: /\bpublic\b/.test(mm[0]),
        exportKind: /\bpublic\b/.test(mm[0]) ? 'named' : null,
        signature: buildSignature(origLines, line),
        container: tr.name,
        language,
      }));
    }
  }

  return {
    symbols,
    imports: [],
    exportsMeta: {
      namedExports: new Set(symbols.filter(s => s.exported).map(s => s.name)),
      exportAliases: new Map(),
      defaultExport: null,
      hasStarExport: false,
    },
  };
}

function extractCssSymbols(path, content) {
  const stripped = stripCommentsAndStringsPreserveLines(content, 'css');
  const lineStarts = computeLineStarts(content);
  const origLines = content.split('\n');
  const depths = computeBraceDepths(stripped);
  const symbols = [];
  const seen = new Set();

  // @keyframes name
  const kfRe = /@(?:-webkit-)?keyframes\s+([A-Za-z_-][A-Za-z0-9_-]*)/g;
  let m;
  while ((m = kfRe.exec(stripped)) !== null) {
    const name = m[1];
    const nameOffset = m.index + m[0].lastIndexOf(name);
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    const endLine = computeBlockEndLine(stripped, nameOffset, lineStarts);
    symbols.push(makeSymbol({
      path,
      name,
      kind: 'css-keyframes',
      line,
      column,
      endLine,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language: 'css',
    }));
  }

  // CSS custom properties --var:
  const varRe = /(--[A-Za-z0-9_-]+)\s*:/g;
  while ((m = varRe.exec(stripped)) !== null) {
    const name = m[1];
    const { line, column } = offsetToLineCol(lineStarts, m.index);
    const key = `css-var:${name}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    symbols.push(makeSymbol({
      path,
      name,
      kind: 'css-var',
      line,
      column,
      endLine: line,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language: 'css',
    }));
  }

  // Selectors (.class and #id) outside property declaration blocks (depth === 0 or inside @media at depth 1 before '{')
  const selRe = /(^|[,\s>+~(:])(\.|#)([A-Za-z_-][A-Za-z0-9_-]*)/g;
  while ((m = selRe.exec(stripped)) !== null) {
    const prefix = m[2];
    const name = m[3];
    const offset = m.index + m[1].length + 1;
    // Ignore anything inside declaration blocks unless it's a nested rule (O(1) scan: no ':' before next '{' or ';')
    const lineStart = lineStarts[offsetToLineCol(lineStarts, offset).line - 1];
    const beforeOnLine = stripped.slice(lineStart, offset);
    if (depths[offset] > 0 && beforeOnLine.includes(':')) continue;
    if (depths[offset] > 0) {
      let hasOpenBeforeDelim = false;
      for (let k = offset; k < stripped.length; k++) {
        const ch = stripped[k];
        if (ch === '{') { hasOpenBeforeDelim = true; break; }
        if (ch === ';' || ch === '}') break;
      }
      if (!hasOpenBeforeDelim) continue;
    }
    const kind = prefix === '.' ? 'css-class' : 'css-id';
    const { line, column } = offsetToLineCol(lineStarts, offset);
    const key = `${kind}:${name}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    symbols.push(makeSymbol({
      path,
      name,
      kind,
      line,
      column,
      endLine: line,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language: 'css',
    }));
  }

  return { symbols, imports: [], exportsMeta: { namedExports: new Set(), exportAliases: new Map(), defaultExport: null, hasStarExport: false } };
}

function extractHtmlSymbolsAndImports(path, content, fileSet) {
  const commentStripped = stripCommentsAndStringsPreserveLines(content, 'html', { keepStrings: true });
  const lineStarts = computeLineStarts(content);
  const origLines = content.split('\n');
  const symbols = [];
  const imports = [];

  const idRe = /\bid\s*=\s*(['"])([^'"\s>]+)\1/gi;
  let m;
  while ((m = idRe.exec(commentStripped)) !== null) {
    const name = m[2];
    const nameOffset = m.index + m[0].indexOf(m[1] + name + m[1]) + 1;
    const { line, column } = offsetToLineCol(lineStarts, nameOffset);
    symbols.push(makeSymbol({
      path,
      name,
      kind: 'html-id',
      line,
      column,
      endLine: line,
      exported: true,
      exportKind: 'named',
      signature: buildSignature(origLines, line),
      language: 'html',
    }));
  }

  const assetRefRe = /<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)\s*=\s*(['"])([^'"\n]+)\1/gi;
  while ((m = assetRefRe.exec(commentStripped)) !== null) {
    const spec = m[2];
    if (/^(https?:|data:|blob:|\/\/)/i.test(spec)) continue;
    const specOffset = m.index + m[0].lastIndexOf(m[1] + spec + m[1]) + 1;
    const { line, column } = offsetToLineCol(lineStarts, specOffset);
    const normalizedSpec = spec.startsWith('/') ? spec : `./${spec.replace(/^\.\//, '')}`;
    const resolvedPath = resolveImport(path, normalizedSpec, fileSet);
    imports.push({
      spec,
      resolvedPath,
      isRelative: true,
      kind: 'html-ref',
      bindings: [],
      line,
      column,
    });
  }

  return { symbols, imports, exportsMeta: { namedExports: new Set(), exportAliases: new Map(), defaultExport: null, hasStarExport: false } };
}

function normalizeFileInput(files) {
  const map = new Map();
  if (files instanceof Map) {
    for (const [rawPath, rawContent] of files.entries()) {
      const p = normalizePath(rawPath);
      if (p) map.set(p, typeof rawContent === 'string' ? rawContent : String(rawContent ?? ''));
    }
  } else if (Array.isArray(files)) {
    for (const f of files) {
      const p = normalizePath(f?.path);
      if (p) map.set(p, typeof f?.content === 'string' ? f.content : String(f?.content ?? ''));
    }
  }
  return map;
}

function stripFileExt(baseName) {
  const s = String(baseName || '');
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(0, dot) : s;
}

function isStrongNameMatch(a, b) {
  const s = String(a || '').toLowerCase();
  const t = String(b || '').toLowerCase();
  if (!s || !t) return false;
  if (s === t) return true;
  const minLen = Math.min(s.length, t.length);
  const maxLen = Math.max(s.length, t.length);
  if (minLen < 3) return false;
  const d = levenshtein(s, t);
  if (maxLen >= 4 && d / maxLen <= 0.35) return true;
  // Two adjacent letters swapped (lable <-> label): Levenshtein counts that as 2.
  if (maxLen >= 4 && singleCharEdit(s, t)?.type === 'swap') return true;
  // Strong identical prefix + identical suffix (e.g. calcTotal <-> calculateTotal)
  let pre = 0;
  while (pre < minLen && s[pre] === t[pre]) pre++;
  let suf = 0;
  while (suf < minLen - pre && s[s.length - 1 - suf] === t[t.length - 1 - suf]) suf++;
  if (pre >= 3 && suf >= 3 && pre + suf >= Math.ceil(minLen * 0.85) && d <= Math.ceil(maxLen * 0.45)) {
    return true;
  }
  return false;
}

function closestWorkspaceSpecifier(fromPath, spec, candidatePaths) {
  const cleanSpec = String(spec || '').replace(/^\.\//, '').toLowerCase();
  const specBase = cleanSpec.split('/').pop() || cleanSpec;
  const specStem = stripFileExt(specBase);
  if (specStem.length < 3) return null;

  let bestPath = null;
  let bestScore = Infinity;
  let tied = false;

  for (const cand of candidatePaths) {
    if (cand === fromPath) continue;
    const candLow = cand.toLowerCase();
    const candBase = candLow.split('/').pop() || candLow;
    const candStem = stripFileExt(candBase);
    if (candStem.length < 3) continue;
    if (!isStrongNameMatch(specStem, candStem)) continue;

    const distStem = levenshtein(specStem, candStem);
    const relCand = relativeImportPath(fromPath, cand).replace(/^\.\//, '').toLowerCase();
    const distFull = Math.min(levenshtein(cleanSpec, candLow), levenshtein(cleanSpec, relCand));
    const score = distStem * 4 + distFull;
    if (score < bestScore) {
      bestScore = score;
      bestPath = cand;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  if (tied || !bestPath) return null;
  return { targetPath: bestPath, suggestion: relativeImportPath(fromPath, bestPath) };
}

function closestExportName(name, exportedNames) {
  const target = String(name || '');
  const targetLow = target.toLowerCase();
  if (!targetLow) return null;

  // Exact case-insensitive match (unique)
  const exactCi = [];
  for (const cand of exportedNames) {
    if (cand.toLowerCase() === targetLow) exactCi.push(cand);
  }
  if (exactCi.length === 1) return exactCi[0];
  if (exactCi.length > 1) return null;

  if (target.length < 3) return null;

  let best = null;
  let bestDist = Infinity;
  let tied = false;
  for (const cand of exportedNames) {
    if (cand.length < 3) continue;
    if (!isStrongNameMatch(target, cand)) continue;
    const d = levenshtein(targetLow, cand.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = cand;
      tied = false;
    } else if (d === bestDist) {
      tied = true;
    }
  }
  return tied ? null : best;
}

// ── Is a suggested repair a typo fix, or a different name? (I10) ─────────────────
// "Did you mean X?" is fine as advice. Applying it on its own is only allowed when the
// difference is a slip of the keyboard, never when X may be a different thing: getUser vs
// getUsers (singular/plural), calc vs calculate (abbreviation), get vs set (one letter
// changed), useAuth vs userAuth (inflection), User vs user (component vs value).

// Endings that make a different word or word form rather than a typo (users, parsed,
// parser, ready, quickly, hidden).
const INFLECTION_TAILS = new Set(['s', 'es', 'd', 'ed', 'r', 'er', 'y', 'ly', 'ing', 'n', 'en']);

/** Lower-cased words of an identifier or file name: "getUserById" -> ["get", "user", "by", "id"]. */
export function splitNameTokens(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(t => t.toLowerCase());
}

/** The single edit that turns `a` into `b` (swap, substitute, missing, extra), or null if there isn't exactly one. */
function singleCharEdit(a, b) {
  if (a === b) return null;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return null;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (la === lb) {
    if (i + 1 < la && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2)) {
      return { type: 'swap', index: i };
    }
    return a.slice(i + 1) === b.slice(i + 1) ? { type: 'substitute', index: i } : null;
  }
  if (la + 1 === lb) return a.slice(i) === b.slice(i + 1) ? { type: 'missing', index: i, char: b[i] } : null;
  return a.slice(i + 1) === b.slice(i) ? { type: 'extra', index: i, char: a[i] } : null;
}

function isPluralPair(a, b) {
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (l === `${s}s` || l === `${s}es`) return true;
  if (s.endsWith('y') && l === `${s.slice(0, -1)}ies`) return true;
  if (s.endsWith('f') && l === `${s.slice(0, -1)}ves`) return true;
  if (s.endsWith('fe') && l === `${s.slice(0, -2)}ves`) return true;
  if (s.endsWith('man') && l === `${s.slice(0, -3)}men`) return true;
  if (s.endsWith('is') && l === `${s.slice(0, -2)}es`) return true;
  return (s === 'child' && l === 'children') || (s === 'person' && l === 'people')
    || (s === 'datum' && l === 'data') || (s === 'index' && l === 'indices');
}

function classifyTokenPair(a, b) {
  if (isPluralPair(a, b)) {
    return { safe: false, kind: 'plural', reason: `singular/plural pair ("${a}" vs "${b}"), which usually means one item vs a list` };
  }
  const shorter = a.length <= b.length ? a : b;
  const longer = shorter === a ? b : a;
  if (longer.startsWith(shorter)) {
    const tail = longer.slice(shorter.length);
    if (tail.length === 1 && !INFLECTION_TAILS.has(tail) && shorter.length >= 5) {
      return { safe: true, kind: 'typo', reason: `one letter missing at the end of "${a.length < b.length ? a : b}"` };
    }
    return {
      safe: false,
      kind: 'suffix',
      reason: `"${longer}" adds "${tail}" to "${shorter}", which makes a different word or word form (abbreviation, inflection or suffix), not a typo`,
    };
  }
  if (longer.endsWith(shorter)) {
    return {
      safe: false,
      kind: 'prefix',
      reason: `"${longer}" adds "${longer.slice(0, longer.length - shorter.length)}" in front of "${shorter}", which makes a different word`,
    };
  }
  const edit = singleCharEdit(a, b);
  if (!edit) return { safe: false, kind: 'different', reason: `"${a}" and "${b}" differ by more than one letter` };
  if (edit.type === 'substitute') {
    return { safe: false, kind: 'different', reason: `"${a}" and "${b}" differ by one changed character, which often makes a different word (get/set, reader/render, v2/v3)` };
  }
  if (edit.type === 'swap') {
    return longer.length >= 5
      ? { safe: true, kind: 'typo', reason: `two letters swapped ("${a}" vs "${b}")` }
      : { safe: false, kind: 'short', reason: `"${a}" and "${b}" are too short to tell a swapped-letter typo from a different word (form/from)` };
  }
  return longer.length >= 4
    ? { safe: true, kind: 'typo', reason: `one letter ${edit.type === 'missing' ? 'missing from' : 'extra in'} "${a}"` }
    : { safe: false, kind: 'short', reason: `"${a}" and "${b}" are too short to tell a typo from a different word` };
}

/**
 * Classify the repair `wrong` -> `candidate` (an identifier, or one path segment with `{ path: true }`).
 * Returns { safe, kind, reason }. `safe` means a typo or case slip that keeps the code's meaning;
 * everything else is a different name and must only ever be offered as a suggestion.
 */
export function classifyNameRepair(wrong, candidate, { path = false } = {}) {
  const a = String(wrong || '');
  const b = String(candidate || '');
  if (!a || !b) return { safe: false, kind: 'none', reason: 'there is no candidate to compare with' };
  if (a === b) return { safe: true, kind: 'same', reason: 'identical' };
  if (a.toLowerCase() === b.toLowerCase()) {
    if (!path && a[0] !== b[0]) {
      return {
        safe: false,
        kind: 'case',
        reason: `"${a}" and "${b}" differ in the case of the first letter, which usually marks a different thing (a component or class vs a value)`,
      };
    }
    return { safe: true, kind: 'case-only', reason: 'only the letter case differs' };
  }
  const ta = splitNameTokens(a);
  const tb = splitNameTokens(b);
  if (ta.length !== tb.length) {
    return {
      safe: false,
      kind: 'words',
      reason: `"${b}" ${tb.length > ta.length ? 'has more' : 'has fewer'} words than "${a}" (${ta.join(' ')} vs ${tb.join(' ')}), so it names something else`,
    };
  }
  const diffIdx = ta.map((t, i) => (t !== tb[i] ? i : -1)).filter(i => i >= 0);
  if (diffIdx.length === 0) {
    return { safe: false, kind: 'style', reason: `"${a}" and "${b}" differ in separators or capitals, which can mark different names (MAX_SIZE vs maxSize)` };
  }
  if (diffIdx.length > 1) {
    return { safe: false, kind: 'different', reason: `"${a}" and "${b}" differ in ${diffIdx.length} words` };
  }
  return classifyTokenPair(ta[diffIdx[0]], tb[diffIdx[0]]);
}

const JS_FAMILY_EXT_RE = /^(?:m?jsx?|cjs|tsx?)$/;
const HEADER_EXT_RE = /^(?:h|hh|hpp|hxx)$/;

function splitPathExt(p) {
  const base = p.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return { stem: p, ext: '' };
  return { stem: p.slice(0, p.length - (base.length - dot)), ext: base.slice(dot + 1).toLowerCase() };
}

/**
 * Classify rewriting import `spec` (written in `fromPath`) to point at `targetPath`.
 * Safe only when the two paths differ by a typo or case slip in one folder or file name,
 * or by the extension within one family (.js/.jsx/.ts…, .h/.hpp…).
 */
export function classifyPathRepair(fromPath, spec, targetPath, { kind = 'import' } = {}) {
  const specStr = String(spec || '');
  const target = normalizePath(targetPath);
  // A quoted C/C++ #include without a folder is looked up on the include path, so only the file name counts.
  const nameOnly = kind === 'include' && !specStr.includes('/');
  const fromDir = normalizePath(fromPath).split('/').slice(0, -1).join('/');
  const resolvedSpec = nameOnly
    ? specStr
    : normalizePath(specStr.startsWith('/') ? specStr.slice(1) : `${fromDir}/${specStr}`);
  const a = splitPathExt(resolvedSpec);
  const b = splitPathExt(nameOnly ? (target.split('/').pop() || target) : target);
  if (a.ext && a.ext !== b.ext) {
    const family = e => (JS_FAMILY_EXT_RE.test(e) ? 'js' : HEADER_EXT_RE.test(e) ? 'h' : e);
    if (family(a.ext) !== family(b.ext)) {
      return { safe: false, kind: 'extension', reason: `"${specStr}" names a .${a.ext} file but the closest match is a .${b.ext || '(none)'} file` };
    }
  }
  const segA = a.stem.split('/');
  const segB = b.stem.split('/');
  if (segA.length !== segB.length) {
    return { safe: false, kind: 'folder', reason: `"${specStr}" and "${target}" are in different folders` };
  }
  const diffs = segA.map((s, i) => [s, segB[i]]).filter(([x, y]) => x !== y);
  if (diffs.length === 0) return { safe: true, kind: 'extension', reason: 'only the file extension differs' };
  if (diffs.length > 1) {
    return { safe: false, kind: 'folder', reason: `"${specStr}" and "${target}" differ in ${diffs.length} folder or file names` };
  }
  const [[x, y]] = diffs;
  const r = classifyNameRepair(x, y, { path: true });
  return { ...r, reason: `"${x}" -> "${y}": ${r.reason}` };
}

/** Whether renaming import `imported` to the suggested export may be applied without asking. */
function assessExportRename(imported, suggestion, namedExports, targetPath, byName) {
  if (!suggestion) return { autoFixable: false, suggestionKind: null, autoFixReason: null };
  const cls = classifyNameRepair(imported, suggestion);
  if (!cls.safe) {
    return { autoFixable: false, suggestionKind: cls.kind, autoFixReason: `"${suggestion}" is a different export: ${cls.reason}` };
  }
  const low = imported.toLowerCase();
  const rivals = [...namedExports].filter(n => n !== suggestion && levenshtein(n.toLowerCase(), low) <= 2);
  if (rivals.length) {
    return {
      autoFixable: false,
      suggestionKind: 'ambiguous',
      autoFixReason: `ambiguous: "${imported}" is also close to "${rivals[0]}"${rivals.length > 1 ? ` and ${rivals.length - 1} more` : ''} in ${targetPath}`,
    };
  }
  const elsewhere = (byName.get(imported) || []).filter(s => s.exported && s.path !== targetPath);
  if (elsewhere.length) {
    return {
      autoFixable: false,
      suggestionKind: 'ambiguous',
      autoFixReason: `"${imported}" is exported by ${elsewhere[0].path}, so the import may point at the wrong module`,
    };
  }
  return { autoFixable: true, suggestionKind: cls.kind, autoFixReason: cls.reason };
}

/** Whether `import { X }` -> `import X` (the target's default export) may be applied without asking. */
function assessDefaultImport(imported, defName, targetPath) {
  const stem = stripFileExt(String(targetPath || '').split('/').pop() || '');
  if (defName && defName.toLowerCase() === imported.toLowerCase()) {
    return { defaultAutoFixable: true, defaultFixReason: `the default export is "${defName}"` };
  }
  if (!defName && stem.toLowerCase() === imported.toLowerCase()) {
    return { defaultAutoFixable: true, defaultFixReason: `the file's unnamed default export is named after the file` };
  }
  return {
    defaultAutoFixable: false,
    defaultFixReason: `"${targetPath}" has no "${imported}"; its default export is ${defName ? `"${defName}"` : 'unnamed'}, so importing it as "${imported}" would use something else`,
  };
}

function detectCircularDeps(adj, maxCycles = 25) {
  const cycles = [];
  const seenKeys = new Set();
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const stack = [];

  function dfs(node) {
    if (cycles.length >= maxCycles) return;
    state.set(node, 1);
    stack.push(node);
    for (const next of adj.get(node) || []) {
      if (cycles.length >= maxCycles) break;
      const st = state.get(next) || 0;
      if (st === 1) {
        const idx = stack.indexOf(next);
        if (idx !== -1) {
          const raw = stack.slice(idx);
          // Canonical rotation for deduplication
          let minIdx = 0;
          for (let i = 1; i < raw.length; i++) {
            if (raw[i] < raw[minIdx]) minIdx = i;
          }
          const rotated = [...raw.slice(minIdx), ...raw.slice(0, minIdx)];
          const key = rotated.join('->');
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            cycles.push([...rotated, rotated[0]]);
          }
        }
      } else if (st === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of [...adj.keys()].sort()) {
    if ((state.get(node) || 0) === 0) dfs(node);
    if (cycles.length >= maxCycles) break;
  }
  return cycles;
}

/**
 * Build a complete workspace semantic symbol index from `[{ path, content }]` or `Map<path, content>`.
 */
export function buildWorkspaceIndex(filesInput) {
  const t0 = Date.now();
  const files = normalizeFileInput(filesInput);
  const fileSet = new Set(files.keys());
  const allPaths = [...files.keys()];

  const symbols = [];
  const byName = new Map();
  const byFile = new Map();
  const importsByFile = new Map();
  const importersByFile = new Map();
  const exportsByFile = new Map();

  for (const p of allPaths) {
    byFile.set(p, []);
    importsByFile.set(p, []);
    importersByFile.set(p, new Set());
  }

  for (const [path, content] of files.entries()) {
    const lang = detectLanguage(path);
    let parsed = { symbols: [], imports: [], exportsMeta: { namedExports: new Set(), exportAliases: new Map(), defaultExport: null, hasStarExport: false } };
    if (isJsLike(lang)) {
      parsed = extractJsTsSymbolsAndImports(path, content, lang, fileSet);
    } else if (lang === 'cpp' || lang === 'c') {
      parsed = extractCppSymbolsAndImports(path, content, lang, fileSet);
    } else if (lang === 'csharp') {
      parsed = extractCsharpSymbols(path, content, lang);
    } else if (lang === 'css') {
      parsed = extractCssSymbols(path, content);
    } else if (lang === 'html') {
      parsed = extractHtmlSymbolsAndImports(path, content, fileSet);
    }

    byFile.set(path, parsed.symbols);
    importsByFile.set(path, parsed.imports);
    exportsByFile.set(path, parsed.exportsMeta);

    for (const sym of parsed.symbols) {
      symbols.push(sym);
      if (!byName.has(sym.name)) byName.set(sym.name, []);
      byName.get(sym.name).push(sym);
    }
    for (const imp of parsed.imports) {
      if (imp.resolvedPath && importersByFile.has(imp.resolvedPath)) {
        importersByFile.get(imp.resolvedPath).add(path);
      }
    }
  }

  const unresolvedImports = [];
  const missingNamedExports = [];
  const adj = new Map();
  for (const p of allPaths) adj.set(p, new Set());

  for (const [path, impList] of importsByFile.entries()) {
    for (const imp of impList) {
      if (imp.isRelative && !imp.resolvedPath) {
        const candidates = imp.kind === 'include'
          ? allPaths.filter(p => /\.(h|hh|hpp|hxx)$/i.test(p))
          : allPaths;
        const match = closestWorkspaceSpecifier(path, imp.spec, candidates);
        const pathRepair = match ? classifyPathRepair(path, imp.spec, match.targetPath, { kind: imp.kind }) : null;
        unresolvedImports.push({
          path,
          spec: imp.spec,
          line: imp.line,
          column: imp.column,
          kind: imp.kind,
          suggestion: match?.suggestion || null,
          suggestedTarget: match?.targetPath || null,
          autoFixable: Boolean(pathRepair?.safe),
          suggestionKind: pathRepair?.kind || null,
          autoFixReason: pathRepair ? (pathRepair.safe ? pathRepair.reason : `"${match.suggestion}" may be a different file: ${pathRepair.reason}`) : null,
        });
        continue;
      }

      if (imp.resolvedPath) {
        adj.get(path)?.add(imp.resolvedPath);
        if (JS_TS_EXT_RE.test(imp.resolvedPath) && imp.bindings.length > 0) {
          const targetExports = exportsByFile.get(imp.resolvedPath);
          const hasAnyExports = targetExports && (targetExports.namedExports.size > 0 || targetExports.defaultExport !== null);
          if (targetExports && hasAnyExports && !targetExports.hasStarExport) {
            for (const b of imp.bindings) {
              if (b.kind !== 'named') continue;
              if (b.imported === 'default') {
                if (targetExports.defaultExport === null) {
                  missingNamedExports.push({
                    path,
                    targetPath: imp.resolvedPath,
                    spec: imp.spec,
                    importedName: 'default',
                    localName: b.local,
                    line: imp.line,
                    column: imp.column,
                    suggestion: null,
                    defaultExportName: null,
                    isDefaultMismatch: false,
                  });
                }
                continue;
              }
              if (!targetExports.namedExports.has(b.imported)) {
                const defName = targetExports.defaultExport?.name || null;
                const isDefaultMismatch = Boolean(
                  targetExports.defaultExport && (
                    !defName ||
                    defName.toLowerCase() === b.imported.toLowerCase() ||
                    targetExports.namedExports.size === 0
                  ),
                );
                const suggestion = closestExportName(b.imported, targetExports.namedExports);
                missingNamedExports.push({
                  path,
                  targetPath: imp.resolvedPath,
                  spec: imp.spec,
                  importedName: b.imported,
                  localName: b.local,
                  line: imp.line,
                  column: imp.column,
                  suggestion,
                  defaultExportName: defName,
                  isDefaultMismatch,
                  ...assessExportRename(b.imported, suggestion, targetExports.namedExports, imp.resolvedPath, byName),
                  ...(isDefaultMismatch ? assessDefaultImport(b.imported, defName, imp.resolvedPath) : {}),
                });
              }
            }
          }
        }
      }
    }
  }

  const circularDeps = detectCircularDeps(adj);
  let importEdgeCount = 0;
  for (const list of importsByFile.values()) {
    for (const imp of list) {
      if (imp.resolvedPath) importEdgeCount++;
    }
  }

  return {
    files,
    symbols,
    byName,
    byFile,
    importsByFile,
    importersByFile,
    exportsByFile,
    unresolvedImports,
    missingNamedExports,
    circularDeps,
    stats: {
      fileCount: files.size,
      symbolCount: symbols.length,
      exportCount: symbols.filter(s => s.exported).length,
      importEdgeCount,
      unresolvedCount: unresolvedImports.length,
      builtMs: Date.now() - t0,
    },
  };
}

/**
 * Update or insert a single file and rebuild the workspace index cleanly.
 */
export function updateFileInIndex(index, path, content) {
  const nextFiles = new Map(index?.files instanceof Map ? index.files : []);
  const norm = normalizePath(path);
  if (norm) {
    if (content === null || content === undefined) nextFiles.delete(norm);
    else nextFiles.set(norm, String(content));
  }
  return buildWorkspaceIndex(nextFiles);
}

/**
 * Extract the identifier under 1-based `(line, column)` in `content`.
 * Returns `{ name, startColumn, endColumn } | null`.
 */
export function identifierAtPosition(content, line, column) {
  const lines = String(content || '').split('\n');
  const lineIdx = Number(line) - 1;
  const colIdx = Number(column) - 1;
  if (lineIdx < 0 || lineIdx >= lines.length) return null;
  const lineText = lines[lineIdx];
  if (colIdx < 0 || colIdx >= lineText.length) return null;
  if (!/[A-Za-z0-9_$]/.test(lineText[colIdx])) return null;

  let start = colIdx;
  while (start > 0 && /[A-Za-z0-9_$]/.test(lineText[start - 1])) start--;
  let end = colIdx + 1;
  while (end < lineText.length && /[A-Za-z0-9_$]/.test(lineText[end])) end++;
  const name = lineText.slice(start, end);
  if (!name || /^\d+$/.test(name)) return null;
  return { name, startColumn: start + 1, endColumn: end + 1 };
}

function matchesKindFilter(symKind, filter) {
  if (!filter || filter === 'all') return true;
  if (filter === 'callable') return symKind === 'function' || symKind === 'component' || symKind === 'method';
  if (filter === 'type') return symKind === 'class' || symKind === 'interface' || symKind === 'type' || symKind === 'enum' || symKind === 'struct' || symKind === 'namespace' || symKind === 'record';
  if (filter === 'variable') return symKind === 'variable' || symKind === 'property' || symKind === 'macro';
  if (filter === 'style') return symKind.startsWith('css-') || symKind === 'html-id';
  return symKind === filter;
}

function camelInitials(name) {
  const chars = [];
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (i === 0 || (ch >= 'A' && ch <= 'Z') || name[i - 1] === '_' || name[i - 1] === '-') {
      if (ch !== '_' && ch !== '-') chars.push(ch.toLowerCase());
    }
  }
  return chars.join('');
}

function scoreSymbolMatch(name, q) {
  if (!q) return 1;
  if (name === q) return 1000;
  const nameLow = name.toLowerCase();
  const qLow = q.toLowerCase();
  if (nameLow === qLow) return 800;
  if (name.startsWith(q)) return 600;
  if (nameLow.startsWith(qLow)) return 500;
  const subIdx = nameLow.indexOf(qLow);
  if (subIdx >= 0) return 350 - Math.min(subIdx * 2, 100);
  const initials = camelInitials(name);
  if (initials.startsWith(qLow)) return 260;

  // Ordered subsequence match
  let qi = 0;
  let gaps = 0;
  let prev = -1;
  for (let i = 0; i < nameLow.length && qi < qLow.length; i++) {
    if (nameLow[i] === qLow[qi]) {
      if (prev !== -1) gaps += i - prev - 1;
      prev = i;
      qi++;
    }
  }
  if (qi === qLow.length) return Math.max(20, 120 - gaps * 4);
  return 0;
}

/**
 * Ranked fuzzy + prefix + exact + camelCase search across workspace symbols.
 */
export function searchSymbols(index, query = '', { kind = 'all', path = null, exportedOnly = false, limit = 80 } = {}) {
  if (!index?.symbols) return [];
  const normPath = path ? normalizePath(path) : null;
  const q = String(query || '').trim();
  const scored = [];

  for (const sym of index.symbols) {
    if (normPath && sym.path !== normPath) continue;
    if (exportedOnly && !sym.exported) continue;
    if (!matchesKindFilter(sym.kind, kind)) continue;
    const baseScore = scoreSymbolMatch(sym.name, q);
    if (baseScore <= 0) continue;
    const total = baseScore + (sym.exported ? 20 : 0);
    scored.push({ sym, total });
  }

  scored.sort((a, b) => (
    b.total - a.total
    || Number(b.sym.exported) - Number(a.sym.exported)
    || a.sym.name.length - b.sym.name.length
    || a.sym.path.localeCompare(b.sym.path)
    || a.sym.line - b.sym.line
  ));

  return scored.slice(0, limit).map(x => x.sym);
}

/**
 * Return all symbols in `path` sorted by line number.
 */
export function getFileOutline(index, path) {
  const norm = normalizePath(path);
  const list = index?.byFile?.get(norm) || [];
  return [...list].sort((a, b) => a.line - b.line || a.column - b.column);
}

/**
 * Resolve go-to-definition targets with priority:
 * 1. Imported binding in `path` -> exported symbol(s) in resolved target file ('import')
 * 2. Definitions in same `path` ('local')
 * 3. Exported definitions across workspace ('exported')
 * 4. Any workspace definition ('workspace')
 */
export function goToDefinition(index, { path, line, column, symbolName } = {}) {
  if (!index) return [];
  const normPath = path ? normalizePath(path) : null;
  let targetName = symbolName;
  if (!targetName && normPath && index.files?.has(normPath)) {
    targetName = identifierAtPosition(index.files.get(normPath), line, column)?.name || null;
  }
  if (!targetName) return [];

  // 1. Imported binding in origin file
  if (normPath && index.importsByFile?.has(normPath)) {
    for (const imp of index.importsByFile.get(normPath)) {
      if (!imp.resolvedPath) continue;
      for (const b of imp.bindings || []) {
        if (b.local !== targetName) continue;
        const targetSyms = index.byFile?.get(imp.resolvedPath) || [];
        if (b.kind === 'default') {
          const defSyms = targetSyms.filter(s => s.exportKind === 'default');
          if (defSyms.length > 0) return defSyms.map(s => ({ ...s, resolvedFrom: 'import' }));
          const defMeta = index.exportsByFile?.get(imp.resolvedPath)?.defaultExport;
          if (defMeta?.name) {
            const byDefaultName = targetSyms.filter(s => s.name === defMeta.name);
            if (byDefaultName.length > 0) return byDefaultName.map(s => ({ ...s, resolvedFrom: 'import' }));
          }
        } else if (b.kind === 'named') {
          if (b.imported === 'default') {
            const defSyms = targetSyms.filter(s => s.exportKind === 'default');
            if (defSyms.length > 0) return defSyms.map(s => ({ ...s, resolvedFrom: 'import' }));
            const defMeta = index.exportsByFile?.get(imp.resolvedPath)?.defaultExport;
            if (defMeta?.name) {
              const byDefaultName = targetSyms.filter(s => s.name === defMeta.name);
              if (byDefaultName.length > 0) return byDefaultName.map(s => ({ ...s, resolvedFrom: 'import' }));
            }
          }
          const aliasTarget = index.exportsByFile?.get(imp.resolvedPath)?.exportAliases?.get(b.imported) || b.imported;
          const exportedMatches = targetSyms.filter(s => (s.name === b.imported || s.name === aliasTarget) && s.exported);
          if (exportedMatches.length > 0) return exportedMatches.map(s => ({ ...s, resolvedFrom: 'import' }));
          const fallbackMatches = targetSyms.filter(s => s.name === b.imported || s.name === aliasTarget);
          if (fallbackMatches.length > 0) return fallbackMatches.map(s => ({ ...s, resolvedFrom: 'import' }));
        } else if (b.kind === 'namespace') {
          const exportedAll = targetSyms.filter(s => s.exported);
          if (exportedAll.length > 0) return exportedAll.map(s => ({ ...s, resolvedFrom: 'import' }));
        }
      }
    }
  }

  // 2. Local definitions in same file
  if (normPath && index.byFile?.has(normPath)) {
    const locals = index.byFile.get(normPath).filter(s => s.name === targetName);
    if (locals.length > 0) return locals.map(s => ({ ...s, resolvedFrom: 'local' }));
  }

  // 3. Exported definitions across workspace
  const allMatches = index.byName?.get(targetName) || [];
  const exported = allMatches.filter(s => s.exported);
  if (exported.length > 0) return exported.map(s => ({ ...s, resolvedFrom: 'exported' }));

  // 4. Any workspace definition
  return allMatches.map(s => ({ ...s, resolvedFrom: 'workspace' }));
}

/**
 * Find all whole-word references to `symbolName` across workspace source files,
 * ignoring comments and string interiors while preserving exact line & column offsets.
 */
export function findReferences(index, symbolName, { originPath = null, includeDeclarations = true, limit = 150 } = {}) {
  if (!index?.files || !symbolName) return [];
  const normOrigin = originPath ? normalizePath(originPath) : null;
  const defaultWordRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(symbolName)}(?![A-Za-z0-9_$])`, 'g');
  const hyphenWordRe = new RegExp(`(?<![A-Za-z0-9_$-])${escapeRegex(symbolName)}(?![A-Za-z0-9_$-])`, 'g');
  const forceHyphenBoundary = symbolName.includes('-');

  const orderedPaths = [...index.files.keys()];
  if (normOrigin && index.files.has(normOrigin)) {
    orderedPaths.sort((a, b) => (a === normOrigin ? -1 : b === normOrigin ? 1 : a.localeCompare(b)));
  }

  const refs = [];
  for (const path of orderedPaths) {
    if (refs.length >= limit) break;
    const content = index.files.get(path);
    const lang = detectLanguage(path);
    if (lang === 'text') continue;
    const wordRe = (forceHyphenBoundary || lang === 'css') ? hyphenWordRe : defaultWordRe;
    const stripped = stripCommentsAndStringsPreserveLines(content, lang);
    const origLines = content.split('\n');
    const strippedLines = stripped.split('\n');
    const defLines = new Set(
      (index.byFile?.get(path) || [])
        .filter(s => s.name === symbolName)
        .map(s => s.line),
    );

    for (let i = 0; i < strippedLines.length; i++) {
      if (refs.length >= limit) break;
      const lineNo = i + 1;
      const sLine = strippedLines[i];
      if (!sLine.includes(symbolName)) continue;
      wordRe.lastIndex = 0;
      let m;
      while ((m = wordRe.exec(sLine)) !== null) {
        if (refs.length >= limit) break;
        const column = m.index + 1;
        const endColumn = column + symbolName.length;
        let kind = 'reference';
        const before = sLine.slice(0, m.index);
        const after = sLine.slice(m.index + symbolName.length);

        if (defLines.has(lineNo) && /^(?:\s*(?:export|async|function|class|const|let|var|interface|type|enum|struct|namespace|def)\b|\s*$)/.test(before.replace(/[*=:\s]/g, '') ? before : '')) {
          kind = 'definition';
        } else if (defLines.has(lineNo) && (index.byFile?.get(path) || []).some(s => s.name === symbolName && s.line === lineNo && s.column === column)) {
          kind = 'definition';
        } else if (/^\s*import\b/.test(sLine) || /\bimport\s*\{[^}]*$/.test(before)) {
          kind = 'import';
        } else if (/^\s*export\b/.test(sLine)) {
          kind = 'export';
        } else if (/<\/?\s*$/.test(before)) {
          kind = 'jsx';
        } else if (/^\s*\(/.test(after)) {
          kind = 'call';
        }

        if (kind === 'definition' && !includeDeclarations) continue;
        refs.push({
          path,
          line: lineNo,
          column,
          endColumn,
          kind,
          preview: origLines[i].trim(),
        });
      }
    }
  }

  return refs;
}

/**
 * Convert workspace graph issues (unresolved imports, missing named exports, circular deps)
 * into normalized Diagnostics.
 */
export function auditSymbolGraph(index) {
  if (!index) return [];
  const diagnostics = [];

  for (const u of index.unresolvedImports || []) {
    diagnostics.push({
      source: 'semantic',
      severity: 'error',
      code: 'CY-SEM-IMPORT',
      path: u.path,
      line: u.line || 1,
      column: u.column || 1,
      spec: u.spec,
      suggestion: u.suggestion || null,
      suggestedTarget: u.suggestedTarget || null,
      autoFixable: Boolean(u.autoFixable),
      suggestionKind: u.suggestionKind || null,
      autoFixReason: u.autoFixReason || null,
      message: `${u.path}:${u.line}: unresolved import "${u.spec}".${u.suggestion ? ` Did you mean "${u.suggestion}"?` : ''}${u.suggestion && !u.autoFixable && u.autoFixReason ? ` Not applied automatically: ${u.autoFixReason}.` : ''}`,
    });
  }

  for (const m of index.missingNamedExports || []) {
    const notAuto = (reason) => (reason ? ` Not applied automatically: ${reason}.` : '');
    const hint = m.isDefaultMismatch
      ? ` Target "${m.targetPath}" exports a default export${m.defaultExportName ? ` (${m.defaultExportName})` : ''} instead of named "${m.importedName}".${m.defaultAutoFixable ? '' : notAuto(m.defaultFixReason)}`
      : (m.suggestion ? ` Did you mean "${m.suggestion}"?${m.autoFixable ? '' : notAuto(m.autoFixReason)}` : '');
    diagnostics.push({
      source: 'semantic',
      severity: 'error',
      code: 'CY-SEM-EXPORT',
      path: m.path,
      line: m.line || 1,
      column: m.column || 1,
      spec: m.spec,
      targetPath: m.targetPath,
      importedName: m.importedName,
      localName: m.localName,
      suggestion: m.suggestion || null,
      defaultExportName: m.defaultExportName || null,
      isDefaultMismatch: Boolean(m.isDefaultMismatch),
      autoFixable: Boolean(m.autoFixable),
      suggestionKind: m.suggestionKind || null,
      autoFixReason: m.autoFixReason || null,
      defaultAutoFixable: Boolean(m.defaultAutoFixable),
      defaultFixReason: m.defaultFixReason || null,
      message: `${m.path}:${m.line}: "${m.targetPath}" has no named export "${m.importedName}".${hint}`,
    });
  }

  for (const cycle of index.circularDeps || []) {
    diagnostics.push({
      source: 'semantic',
      severity: 'warning',
      code: 'CY-SEM-CYCLE',
      path: cycle[0],
      line: 1,
      column: 1,
      cycle,
      message: `Circular dependency detected: ${cycle.join(' -> ')}`,
    });
  }

  return diagnostics;
}

/**
 * Rank workspace files by diagnostic relevance, focus paths, query symbol/filename hits,
 * 1-hop dependency neighbors, and export density.
 */
export function rankRelevantFiles(index, query = '', { focusPaths = [], diagnostics = [], limit = 20 } = {}) {
  if (!index?.files) return [];
  const focusSet = new Set((focusPaths || []).map(normalizePath).filter(Boolean));
  const diagScore = new Map();
  const diagPaths = new Set();

  for (const d of diagnostics || []) {
    const p = normalizePath(d?.path || d?.file);
    if (!p) continue;
    diagPaths.add(p);
    const weight = d.severity === 'warning' ? 300 : 1000;
    diagScore.set(p, (diagScore.get(p) || 0) + weight);
  }

  // 1-hop neighbors of diagnostic or focus files
  const neighborSet = new Set();
  for (const seed of [...diagPaths, ...focusSet]) {
    for (const imp of index.importsByFile?.get(seed) || []) {
      if (imp.resolvedPath) neighborSet.add(imp.resolvedPath);
    }
    for (const caller of index.importersByFile?.get(seed) || []) {
      neighborSet.add(caller);
    }
  }

  const q = String(query || '').trim();
  const qLower = q.toLowerCase();
  const qWords = qLower.split(/[^a-z0-9_$-]+/).filter(w => w.length >= 2);
  const scored = [];

  for (const path of index.files.keys()) {
    let score = diagScore.get(path) || 0;
    if (focusSet.has(path)) score += 500;
    if (neighborSet.has(path)) score += 150;
    if (ENTRY_BOOST_RE.test(path)) score += 40;

    const syms = index.byFile?.get(path) || [];
    const exportCount = syms.filter(s => s.exported).length;
    score += Math.min(exportCount * 10, 80);

    if (qLower) {
      const pathLower = path.toLowerCase();
      for (const w of qWords) {
        if (pathLower.includes(w)) score += 200;
      }
      let symHits = 0;
      for (const sym of syms) {
        if (sym.name.length >= 3 && qLower.includes(sym.name.toLowerCase())) {
          symHits += 120;
          if (symHits >= 480) break;
        }
      }
      score += symHits;
    }

    scored.push({ path, score });
  }

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map(x => x.path);
}

/**
 * Pack the highest-ranked workspace files as fenced blocks within `budget`,
 * stubbing binary data URLs and appending a compact symbol outline for omitted files.
 */
export function buildSemanticContext(index, filesMapInput, { query = '', budget = 60000, focusPaths = [], diagnostics = [] } = {}) {
  const filesMap = normalizeFileInput(filesMapInput);
  if (!filesMap.size) return '(empty project)';
  const wsIndex = index || buildWorkspaceIndex(filesMap);

  const ranked = rankRelevantFiles(wsIndex, query, {
    focusPaths,
    diagnostics,
    limit: filesMap.size + 10,
  });
  for (const p of filesMap.keys()) {
    if (!ranked.includes(p)) ranked.push(p);
  }

  const makeBlock = (p) => {
    const raw = String(filesMap.get(p) ?? '');
    const content = ASSET_STUB_RE.test(raw.trim())
      ? `/* Binary asset "${p}" (${raw.length} chars data URL) — import or reference directly without rewriting. */`
      : raw;
    return `\`\`\`${p}\n${content}\n\`\`\``;
  };

  // Fast path: if all files fit comfortably within budget, include every file verbatim.
  const allBlocks = ranked.map(makeBlock);
  const fullJoined = allBlocks.join('\n\n');
  if (fullJoined.length <= budget) return fullJoined;

  const symbolReserve = Math.min(Math.floor(budget * 0.15), 9000);
  const fileBudget = Math.max(1000, budget - symbolReserve);

  const parts = [];
  const omitted = [];
  let used = 0;

  const makeDiagnosticSliceBlock = (p, maxChars) => {
    const raw = String(filesMap.get(p) ?? '');
    const lines = raw.split('\n');
    const diagLines = (diagnostics || [])
      .filter(d => normalizePath(d?.path || d?.file) === p && Number(d?.line) > 0)
      .map(d => Math.max(1, Math.min(lines.length, Number(d.line))));
    const anchors = diagLines.length > 0 ? [...new Set(diagLines)].sort((a, b) => a - b) : [1];

    const header = `\`\`\`${p}\n`;
    const footer = `\n\`\`\``;
    const bodyCap = Math.max(200, maxChars - header.length - footer.length - 120);
    const perAnchorCap = Math.max(200, Math.floor(bodyCap / Math.min(anchors.length, 4)));

    const ranges = [];
    for (const ln of anchors.slice(0, 4)) {
      let start = ln;
      let end = ln;
      let chars = (lines[ln - 1] || '').length + 1;
      while (chars < perAnchorCap && (start > 1 || end < lines.length)) {
        let grew = false;
        if (start > 1) {
          const prevLen = (lines[start - 2] || '').length + 1;
          if (chars + prevLen <= perAnchorCap) {
            start--;
            chars += prevLen;
            grew = true;
          }
        }
        if (end < lines.length) {
          const nextLen = (lines[end] || '').length + 1;
          if (chars + nextLen <= perAnchorCap) {
            end++;
            chars += nextLen;
            grew = true;
          }
        }
        if (!grew) break;
      }
      if (ranges.length && start <= ranges[ranges.length - 1][1] + 2) {
        ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
      } else {
        ranges.push([start, end]);
      }
    }

    const chunks = [];
    let prevEnd = 0;
    for (const [start, end] of ranges) {
      if (start > prevEnd + 1) {
        chunks.push(`/* ... lines ${prevEnd + 1}-${start - 1} omitted ... */`);
      }
      chunks.push(lines.slice(start - 1, end).join('\n'));
      prevEnd = end;
    }
    if (prevEnd < lines.length) {
      chunks.push(`/* ... lines ${prevEnd + 1}-${lines.length} omitted ... */`);
    }
    return `${header}${chunks.join('\n')}${footer}`;
  };

  for (let i = 0; i < ranked.length; i++) {
    const p = ranked[i];
    const block = allBlocks[i];
    if (parts.length === 0 && block.length <= budget) {
      parts.push(block);
      used += block.length;
      continue;
    }
    if (parts.length === 0 && block.length > budget) {
      const sliced = makeDiagnosticSliceBlock(p, fileBudget);
      parts.push(sliced);
      used += sliced.length;
      continue;
    }
    if (used + block.length + 2 > fileBudget) {
      omitted.push(p);
      continue;
    }
    parts.push(block);
    used += block.length + 2;
  }

  if (omitted.length > 0) {
    const summaryLines = ['## Workspace Symbol Index (omitted files)'];
    let symUsed = summaryLines[0].length;
    const maxSymBudget = Math.max(400, budget - used - 20);
    for (const p of omitted) {
      const syms = getFileOutline(wsIndex, p);
      const exported = syms.filter(s => s.exported);
      const shown = (exported.length ? exported : syms).slice(0, 12);
      const line = shown.length
        ? `- ${p}: ${shown.map(s => `${s.exportKind === 'default' ? 'default ' : ''}${s.kind} ${s.name}${s.signature ? ` — ${s.signature.slice(0, 70)}` : ''}`).join('; ')}`
        : `- ${p}: (no symbols)`;
      if (symUsed + line.length + 1 > maxSymBudget) {
        summaryLines.push(`- ...and ${omitted.length - (summaryLines.length - 1)} more file(s) omitted.`);
        break;
      }
      summaryLines.push(line);
      symUsed += line.length + 1;
    }
    parts.push(summaryLines.join('\n'));
  }

  return parts.length ? parts.join('\n\n') : '(empty project)';
}
