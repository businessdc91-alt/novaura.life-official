// autoFixLoop.js — Autonomous Compile/Test -> Diagnose -> Deterministic/AI Patch -> Re-Verify Loop.
// Supports offline deterministic repairs, semantic AI context repair with anti-regression rollback,
// unified line diffs per checkpoint, and multi-source diagnostics (static, semantic, native, runtime, visual).

import { transform } from 'sucrase';
import { normalizePath, resolveImport, staticCheck } from './previewBuilder.js';
import { computeLineDiff } from './offlineShims.js';
import { checkBalancedDelimiters, detectNativeLanguage, nativeStaticCheck } from './nativeReference.js';
import {
  auditSymbolGraph,
  buildSemanticContext,
  buildWorkspaceIndex,
  detectLanguage,
  findReferences,
  relativeImportPath,
  stripCommentsAndStringsPreserveLines,
} from './symbolIndex.js';
import { applyEdits, isUnavailable, modelsFor, parseFileBlocks } from './pipeline.js';
import { getSecurityPolicy } from '../security/complianceService.js';

const PROTECTED_RE = /^\.cybeni(\/|$)/i;

function toFilesArray(files) {
  if (files instanceof Map) {
    return [...files.entries()].map(([path, content]) => ({
      path: normalizePath(path),
      content: typeof content === 'string' ? content : String(content ?? ''),
    })).filter(f => f.path);
  }
  return (Array.isArray(files) ? files : []).map(f => ({
    path: normalizePath(f?.path),
    content: typeof f?.content === 'string' ? f.content : String(f?.content ?? ''),
  })).filter(f => f.path);
}

function toFilesMap(files) {
  const map = new Map();
  for (const f of toFilesArray(files)) map.set(f.path, f.content);
  return map;
}

function cloneFiles(files) {
  return toFilesArray(files).map(f => ({ path: f.path, content: f.content }));
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compute unified line diffs for each changed file between two workspace snapshots.
 */
export function buildCheckpointDiffs(filesBefore, filesAfter, changedPaths) {
  const beforeMap = toFilesMap(filesBefore);
  const afterMap = toFilesMap(filesAfter);
  const paths = Array.isArray(changedPaths) && changedPaths.length
    ? changedPaths.map(normalizePath).filter(Boolean)
    : [...new Set([...beforeMap.keys(), ...afterMap.keys()])].filter(p => beforeMap.get(p) !== afterMap.get(p));

  const diffs = {};
  for (const p of paths) {
    const before = beforeMap.get(p) ?? '';
    const after = afterMap.get(p) ?? '';
    const diff = computeLineDiff(before, after);
    diffs[p] = {
      lines: diff.lines,
      added: diff.added,
      removed: diff.removed,
      approximate: diff.approximate,
      before,
      after,
    };
  }
  return diffs;
}

function parseRuntimeLocation(text, sourceStr = '', stackStr = '') {
  const combined = `${sourceStr}\n${stackStr}\n${text}`;
  const cyMatch = /@cy\/([^\s:)]+?(?:\.(?:m?jsx?|tsx?|css|json)))(?:\.(?:cssmod|jsonmod|assetmod)\.js)?(?::(\d+)(?::(\d+))?)?/i.exec(combined);
  if (cyMatch) {
    return {
      path: normalizePath(cyMatch[1]),
      line: Number(cyMatch[2]) || 0,
      column: Number(cyMatch[3]) || 0,
    };
  }
  const lineMatch = /\(line\s+(\d+)\)/i.exec(String(text || ''));
  return {
    path: '',
    line: lineMatch ? Number(lineMatch[1]) : 0,
    column: 0,
  };
}

function parseNativeErrorLine(errText) {
  const str = String(errText || '');
  const gcc = /^([^:\n]+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cs)):(\d+)(?::(\d+))?:\s*(?:fatal\s+)?(?:error|warning)?:?\s*(.+)$/i.exec(str);
  if (gcc) {
    return { path: normalizePath(gcc[1]), line: Number(gcc[2]) || 1, column: Number(gcc[3]) || 1, message: str };
  }
  const ms = /^([^(:\n]+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cs))\((\d+)(?:,(\d+))?\):\s*(.+)$/i.exec(str);
  if (ms) {
    return { path: normalizePath(ms[1]), line: Number(ms[2]) || 1, column: Number(ms[3]) || 1, message: str };
  }
  return { path: '', line: 1, column: 1, message: str };
}

/**
 * Collect normalized diagnostics across static preview checks, semantic symbol graph,
 * optional native compiler, and optional preview runtime / acceptance / visual checks.
 */
export async function collectWorkspaceDiagnostics(files, { verify, compileNative, tests = [], index } = {}) {
  const normalizedFiles = toFilesArray(files);
  const wsIndex = index || buildWorkspaceIndex(normalizedFiles);
  const diagnostics = [];
  const logs = [];

  // 1. Static preview & syntax checks
  const staticIssues = staticCheck(normalizedFiles);
  const staticDiagnostics = staticIssues.map(issue => ({
    source: 'static',
    severity: 'error',
    type: issue.type || 'static',
    code: issue.code || (issue.type === 'syntax' ? 'CY-SYNTAX' : issue.type === 'missing-import' ? 'CY-IMPORT' : 'CY-STATIC'),
    path: normalizePath(issue.path || ''),
    line: Number(issue.line) || 1,
    column: Number(issue.column) || 1,
    spec: issue.spec || null,
    suggestion: null,
    message: issue.message,
  }));
  diagnostics.push(...staticDiagnostics);

  // 2. Semantic symbol graph checks (deduplicating static missing-import for same path+spec)
  const semanticDiagnostics = auditSymbolGraph(wsIndex);
  for (const sem of semanticDiagnostics) {
    if (sem.code === 'CY-SEM-IMPORT') {
      const existing = staticDiagnostics.find(s => s.type === 'missing-import' && s.path === sem.path && s.spec === sem.spec);
      if (existing) {
        existing.suggestion = sem.suggestion || existing.suggestion;
        existing.suggestedTarget = sem.suggestedTarget || null;
        if (sem.line && existing.line === 1) existing.line = sem.line;
        if (sem.column && existing.column === 1) existing.column = sem.column;
        continue;
      }
      // Also deduplicate if nativeStaticCheck already reported the same missing #include
      const existingNativeStatic = staticDiagnostics.find(s => s.type === 'native-missing-include' && s.path === sem.path && s.spec === sem.spec);
      if (existingNativeStatic) {
        existingNativeStatic.suggestion = sem.suggestion || existingNativeStatic.suggestion;
        existingNativeStatic.suggestedTarget = sem.suggestedTarget || existingNativeStatic.suggestedTarget || null;
        if (sem.line && existingNativeStatic.line === 1) existingNativeStatic.line = sem.line;
        if (sem.column && existingNativeStatic.column === 1) existingNativeStatic.column = sem.column;
        continue;
      }
    }
    diagnostics.push(sem);
  }

  // 3. Optional native C++ / C# compiler hook
  let nativeResult = null;
  const nativeLang = detectNativeLanguage('', normalizedFiles.map(f => f.path));
  if (typeof compileNative === 'function' && nativeLang) {
    try {
      nativeResult = await compileNative(normalizedFiles);
      if (nativeResult?.browserOnly || nativeResult?.compiler === 'static-only') {
        logs.push('[WARN] Native compiler unavailable in browser mode — static C++/C# analysis only (no g++/dotnet compilation).');
      }
      if (nativeResult && nativeResult.ok === false) {
        const isDuplicateNative = (cand) => diagnostics.some((ex) => {
          if (cand.path && ex.path && ex.path !== cand.path) return false;
          if (cand.spec && ex.spec && ex.spec === cand.spec && ex.path === cand.path) return true;
          if (cand.path && ex.path === cand.path && cand.line === ex.line && (ex.code === cand.code || ex.message === cand.message)) {
            return true;
          }
          return Boolean(cand.message && ex.message === cand.message);
        });
        if (Array.isArray(nativeResult.diagnostics) && nativeResult.diagnostics.length > 0) {
          for (const nd of nativeResult.diagnostics) {
            const entry = {
              source: 'native',
              severity: nd.severity || 'error',
              code: nd.code || 'CY-NATIVE',
              path: normalizePath(nd.file || nd.path || ''),
              line: Number(nd.line) || 1,
              column: Number(nd.column) || 1,
              spec: nd.spec || null,
              message: nd.message,
            };
            if (!isDuplicateNative(entry)) diagnostics.push(entry);
          }
        } else if (Array.isArray(nativeResult.errors)) {
          for (const errText of nativeResult.errors) {
            const parsed = parseNativeErrorLine(errText);
            const entry = {
              source: 'native',
              severity: 'error',
              code: 'CY-NATIVE',
              path: parsed.path,
              line: parsed.line,
              column: parsed.column,
              message: parsed.message,
            };
            if (!isDuplicateNative(entry)) diagnostics.push(entry);
          }
        }
      }
    } catch (err) {
      if (err?.message === 'CANCELLED') throw err;
      logs.push(`[WARN] Native check skipped: ${String(err?.message || err).slice(0, 160)}`);
    }
  }

  // 4. Optional browser preview runtime / acceptance / visual check
  let verifyResult = null;
  if (typeof verify === 'function') {
    try {
      verifyResult = await verify(normalizedFiles, { tests });
    } catch (err) {
      if (err?.message === 'CANCELLED') throw err;
      const errMsg = `Preview verification failed: ${String(err?.message || err).slice(0, 200)}`;
      logs.push(`[WARN] ${errMsg}`);
      diagnostics.push({
        source: 'runtime',
        severity: 'error',
        code: 'CY-VERIFY-ERR',
        path: '',
        line: 1,
        column: 1,
        message: errMsg,
      });
    }
  }
  if (verifyResult) {
    const details = Array.isArray(verifyResult?.errorDetails) ? verifyResult.errorDetails : [];
    const rawErrors = Array.isArray(verifyResult?.errors) ? verifyResult.errors : [];
    let runtimeErrorsAdded = 0;

    if (details.length > 0) {
      for (const det of details) {
        const loc = parseRuntimeLocation(det.message, det.source, det.stack);
        diagnostics.push({
          source: 'runtime',
          severity: 'error',
          code: 'CY-RUNTIME',
          path: loc.path,
          line: Number(det.line) || loc.line || 1,
          column: Number(det.column) || loc.column || 1,
          message: det.message,
          stack: det.stack || '',
        });
        runtimeErrorsAdded++;
      }
    }
    // Include any string errors not represented in errorDetails (e.g. console.error or timeout)
    for (const errStr of rawErrors) {
      const covered = details.some(d => errStr.includes(d.message));
      if (covered) continue;
      const loc = parseRuntimeLocation(errStr);
      diagnostics.push({
        source: 'runtime',
        severity: 'error',
        code: 'CY-RUNTIME',
        path: loc.path,
        line: loc.line || 1,
        column: loc.column || 1,
        message: errStr,
      });
      runtimeErrorsAdded++;
    }

    if (verifyResult?.blank && runtimeErrorsAdded === 0) {
      diagnostics.push({
        source: 'runtime',
        severity: 'error',
        code: 'CY-BLANK',
        path: '',
        line: 1,
        column: 1,
        message: 'The app rendered a blank page: nothing appeared in #root or the body.',
      });
    }

    if (Array.isArray(verifyResult?.tests)) {
      for (const tr of verifyResult.tests) {
        if (tr.passed) continue;
        diagnostics.push({
          source: 'acceptance',
          severity: 'error',
          code: 'CY-TEST',
          path: '',
          line: 1,
          column: 1,
          testId: tr.id,
          requirement: tr.requirement || '',
          message: `Acceptance test ${tr.id}${tr.name ? ` "${tr.name}"` : ''} failed${tr.message ? `: ${tr.message}` : ''}`,
        });
      }
    }

    if (Array.isArray(verifyResult?.visualIssues)) {
      for (const vi of verifyResult.visualIssues) {
        diagnostics.push({
          source: 'visual',
          severity: 'warning',
          code: vi?.kind ? `CY-VISUAL-${String(vi.kind).toUpperCase()}` : 'CY-VISUAL',
          path: '',
          line: 1,
          column: 1,
          kind: vi?.kind || 'visual',
          selector: vi?.selector || '',
          message: vi?.message || String(vi),
        });
      }
    }
  }

  const counts = {
    total: diagnostics.length,
    errors: diagnostics.filter(d => d.severity === 'error').length,
    warnings: diagnostics.filter(d => d.severity === 'warning').length,
    static: diagnostics.filter(d => d.source === 'static').length,
    semantic: diagnostics.filter(d => d.source === 'semantic').length,
    native: diagnostics.filter(d => d.source === 'native').length,
    runtime: diagnostics.filter(d => d.source === 'runtime').length,
    acceptance: diagnostics.filter(d => d.source === 'acceptance').length,
    visual: diagnostics.filter(d => d.source === 'visual').length,
  };

  return {
    ok: counts.errors === 0,
    exitCode: counts.errors === 0 ? 0 : 1,
    diagnostics,
    counts,
    index: wsIndex,
    verifyResult,
    nativeResult,
    logs,
  };
}

function isCandidateSafe(path, nextContent, filesMap) {
  const norm = normalizePath(path);
  if (!norm || PROTECTED_RE.test(norm)) return false;

  const prevIssues = staticCheck([...filesMap.entries()].map(([p, c]) => ({ path: p, content: c })));
  const prevSyntaxCount = prevIssues.filter(i => i.path === norm && (i.type === 'syntax' || i.type === 'native-syntax')).length;
  const prevMissingCount = prevIssues.filter(i => i.path === norm && (i.type === 'missing-import' || i.type === 'native-missing-include')).length;

  const lang = detectLanguage(norm);
  if (prevSyntaxCount === 0) {
    if (lang === 'javascript' || lang === 'jsx' || lang === 'typescript' || lang === 'tsx') {
      const transforms = lang === 'tsx' ? ['typescript', 'jsx'] : lang === 'typescript' ? ['typescript'] : ['jsx'];
      try {
        transform(nextContent, { transforms, jsxRuntime: 'automatic', production: true, filePath: norm });
      } catch {
        return false;
      }
    } else if (lang === 'cpp' || lang === 'c' || lang === 'csharp') {
      if (!checkBalancedDelimiters(nextContent).ok) return false;
    }
  }

  const candidateFiles = [...filesMap.entries()].map(([p, c]) => ({ path: p, content: p === norm ? nextContent : c }));
  const nextIssues = staticCheck(candidateFiles);
  const nextSyntaxCount = nextIssues.filter(i => i.path === norm && (i.type === 'syntax' || i.type === 'native-syntax')).length;
  const nextMissingCount = nextIssues.filter(i => i.path === norm && (i.type === 'missing-import' || i.type === 'native-missing-include')).length;
  return nextSyntaxCount <= prevSyntaxCount && nextMissingCount <= prevMissingCount;
}

function replaceSpecifierInImportLine(lineText, oldSpec, newSpec, lang, isNativeInclude = false) {
  const esc = escapeRegex(oldSpec);
  if (isNativeInclude || lang === 'cpp' || lang === 'c') {
    const re = new RegExp(`(^\\s*#\\s*include\\s*)"${esc}"`);
    return re.test(lineText) ? lineText.replace(re, `$1"${newSpec}"`) : lineText;
  }
  if (lang === 'html') {
    const re = new RegExp(`(<(?:script\\b[^>]*\\bsrc|link\\b[^>]*\\bhref)\\s*=\\s*)(['"])${esc}\\2`, 'i');
    return re.test(lineText) ? lineText.replace(re, `$1$2${newSpec}$2`) : lineText;
  }
  const fromRe = new RegExp(`(\\bfrom\\s*)(['"])${esc}\\2`);
  if (fromRe.test(lineText)) return lineText.replace(fromRe, `$1$2${newSpec}$2`);
  const sideRe = new RegExp(`(\\bimport\\s*)(['"])${esc}\\2`);
  if (sideRe.test(lineText)) return lineText.replace(sideRe, `$1$2${newSpec}$2`);
  const dynRe = new RegExp(`(\\bimport\\s*\\(\\s*)(['"])${esc}\\2`);
  if (dynRe.test(lineText)) return lineText.replace(dynRe, `$1$2${newSpec}$2`);
  return lineText;
}

function analyzeDelimiterStack(code, lang) {
  // Reuse stripCommentsAndStringsPreserveLines across all languages (including C++ raw strings,
  // C++14 digit separators, C# verbatim strings, and JSX text) with 1-to-1 character indices.
  const stripped = stripCommentsAndStringsPreserveLines(code, lang);
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const closeFor = { '(': ')', '[': ']', '{': '}' };
  let line = 1;
  let col = 1;

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '\n') { line++; col = 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ ch, line, col });
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack[stack.length - 1];
      if (!top || top.ch !== pairs[ch]) {
        return { stray: { ch, line, col, index: i }, unclosed: stack, closeFor };
      }
      stack.pop();
    }
    col++;
  }
  return { stray: null, unclosed: stack, closeFor };
}

function insertImportAtTop(content, importLine) {
  const lines = content.split('\n');
  let lastImportIdx = -1;
  let directiveEndIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (lastImportIdx === -1 && (/^#!/.test(trimmed) || /^['"]use strict['"]\s*;?$/.test(trimmed))) {
      directiveEndIdx = i;
      continue;
    }
    if (/^import\b/.test(trimmed)) {
      let j = i;
      while (j < lines.length && !lines[j].includes(';') && !/['"][^'"]+['"]/.test(lines[j])) j++;
      lastImportIdx = j;
      i = j;
    } else if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('/*')) {
      break;
    }
  }
  if (lastImportIdx >= 0) {
    lines.splice(lastImportIdx + 1, 0, importLine);
  } else if (directiveEndIdx >= 0) {
    lines.splice(directiveEndIdx + 1, 0, importLine);
  } else {
    lines.unshift(importLine);
  }
  return lines.join('\n');
}

function prevNonWsChar(str, idx) {
  let k = idx - 1;
  while (k >= 0 && (str[k] === ' ' || str[k] === '\t' || str[k] === '\r' || str[k] === '\n')) k--;
  return k >= 0 ? str[k] : '';
}

function nextNonWsChar(str, idx) {
  let k = idx;
  while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\r' || str[k] === '\n')) k++;
  return k < str.length ? str[k] : '';
}

function findEnclosingOpenDelimiter(str, idx) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let k = idx - 1; k >= 0; k--) {
    const c = str[k];
    if (c === ')') paren++;
    else if (c === '(') {
      if (paren === 0) return { ch: '(', index: k };
      paren--;
    } else if (c === ']') bracket++;
    else if (c === '[') {
      if (bracket === 0) return { ch: '[', index: k };
      bracket--;
    } else if (c === '}') brace++;
    else if (c === '{') {
      if (brace === 0) return { ch: '{', index: k };
      brace--;
    }
  }
  return null;
}

function findImportStatementForSpec(content, lang, spec, hintLine) {
  const stripped = stripCommentsAndStringsPreserveLines(content, lang);
  const importRe = /\bimport\s+([^;'"`]+?)\s+from\s+(['"])([^'"\n]*)\2/g;
  const lineStarts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const offsetToLine = (off) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= off) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi) + 1;
  };

  let best = null;
  let bestDist = Infinity;
  let m;
  while ((m = importRe.exec(stripped)) !== null) {
    const quotePos = m.index + m[0].lastIndexOf(m[2] + m[3] + m[2]);
    const specText = content.slice(quotePos + 1, quotePos + 1 + m[3].length);
    if (spec && specText !== spec) continue;
    const stmtStart = m.index;
    const stmtEnd = m.index + m[0].length;
    const fromRel = m[0].lastIndexOf('from');
    const clauseStart = m.index + m[0].indexOf(m[1]);
    const clauseEnd = m.index + fromRel;
    const clauseText = content.slice(clauseStart, clauseEnd);
    const relOpen = clauseText.indexOf('{');
    const relClose = clauseText.lastIndexOf('}');
    const braceStart = relOpen !== -1 ? clauseStart + relOpen : -1;
    const braceEnd = relClose !== -1 && relClose > relOpen ? clauseStart + relClose : -1;
    const startLine = offsetToLine(stmtStart);
    const endLine = offsetToLine(stmtEnd);
    const dist = hintLine >= startLine && hintLine <= endLine
      ? 0
      : Math.min(Math.abs(hintLine - startLine), Math.abs(hintLine - endLine));
    if (dist < bestDist) {
      bestDist = dist;
      best = { stmtStart, stmtEnd, clauseStart, clauseEnd, braceStart, braceEnd, stripped };
    }
  }
  return best;
}

function hasObjectShorthandOrLocalDecl(stripped, word, skipStart, skipEnd) {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(word)}(?![A-Za-z0-9_$])`, 'g');
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const idx = m.index;
    if (idx >= skipStart && idx < skipEnd) continue;
    const prev = prevNonWsChar(stripped, idx);
    const next = nextNonWsChar(stripped, idx + word.length);
    // Shorthand object property `{ word }` or `{ a: 1, word }` (exclude JSX prop `prop={word}` / child `>{word}<`)
    if ((prev === '{' || prev === ',') && (next === '}' || next === ',')) {
      const enc = findEnclosingOpenDelimiter(stripped, idx);
      if (enc && enc.ch === '{') {
        const beforeBrace = prevNonWsChar(stripped, enc.index);
        const afterClose = next === '}' ? nextNonWsChar(stripped, idx + word.length + 1) : '';
        const looksLikeJsx = beforeBrace === '>' || afterClose === '<';
        if (!looksLikeJsx && beforeBrace !== '' && '=([:,?'.includes(beforeBrace)) {
          return true;
        }
        // `return { word }`
        if (/[A-Za-z0-9_$]/.test(beforeBrace)) {
          let wEnd = enc.index - 1;
          while (wEnd >= 0 && /\s/.test(stripped[wEnd])) wEnd--;
          let wStart = wEnd;
          while (wStart > 0 && /[A-Za-z0-9_$]/.test(stripped[wStart - 1])) wStart--;
          const kw = stripped.slice(wStart, wEnd + 1);
          if (kw === 'return' || kw === 'default') return true;
        }
      }
    }
    // Local declaration collision
    const beforeSlice = stripped.slice(Math.max(0, idx - 24), idx);
    if (/\b(?:const|let|var|function|class|catch)\s+$/.test(beforeSlice)) return true;
  }
  return false;
}

function replaceFreeIdentifiersOutsideRange(content, lang, oldWord, newWord, skipStart, skipEnd) {
  const stripped = stripCommentsAndStringsPreserveLines(content, lang);
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(oldWord)}(?![A-Za-z0-9_$])`, 'g');
  const offsets = [];
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const idx = m.index;
    if (idx >= skipStart && idx < skipEnd) continue;
    const prev = prevNonWsChar(stripped, idx);
    const next = nextNonWsChar(stripped, idx + oldWord.length);
    // Never mutate member accesses (`api.oldWord`, `api?.oldWord`)
    if (prev === '.') continue;
    // Never mutate object property keys (`{ oldWord: value }`), while still allowing ternaries (`cond ? oldWord : fallback`)
    if (next === ':' && prev !== '?') continue;
    offsets.push(idx);
  }
  if (!offsets.length) return content;
  let out = content;
  for (let k = offsets.length - 1; k >= 0; k--) {
    const idx = offsets[k];
    out = out.slice(0, idx) + newWord + out.slice(idx + oldWord.length);
  }
  return out;
}

function hasGenuineFreeIdentifierRef(content, lang, symName) {
  const stripped = stripCommentsAndStringsPreserveLines(content, lang);
  const esc = escapeRegex(symName);
  // Skip files that bind symName as a local function / arrow parameter
  const paramBoundRe = new RegExp(
    `(?:(?:function\\s*[A-Za-z0-9_$]*\\s*)?\\([^()]*\\b${esc}\\b[^()]*\\)\\s*(?::[^=>{]+)?(?:=>|\\{)|(?<![A-Za-z0-9_$.])${esc}\\s*=>)`,
  );
  if (paramBoundRe.test(stripped)) return false;

  const re = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`, 'g');
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const idx = m.index;
    const prev = prevNonWsChar(stripped, idx);
    const next = nextNonWsChar(stripped, idx + symName.length);
    if (prev === '.') continue; // member access `d.format()`
    if (next === ':' && prev !== '?') continue; // object property key `{ format: 1 }`
    const beforeSlice = stripped.slice(Math.max(0, idx - 24), idx);
    if (/\b(?:const|let|var|function|class|catch|import|export)\s+$/.test(beforeSlice)) continue;
    return true;
  }
  return false;
}

/**
 * Apply deterministic, zero-LLM mechanical repairs to workspace files based on diagnostics.
 * Validates each candidate patch locally so it never introduces new syntax or import errors.
 */
export function applyDeterministicRepairs(filesInput, diagnostics = [], indexInput = null) {
  const filesMap = toFilesMap(filesInput);
  const wsIndex = indexInput || buildWorkspaceIndex(filesMap);
  const fileSet = new Set(filesMap.keys());
  const patches = [];
  const changedSet = new Set();

  const tryCommit = (path, nextContent, description, code) => {
    const norm = normalizePath(path);
    if (!norm || PROTECTED_RE.test(norm)) return false;
    const prev = filesMap.get(norm);
    if (prev === undefined || nextContent === prev) return false;
    if (!isCandidateSafe(norm, nextContent, filesMap)) return false;
    filesMap.set(norm, nextContent);
    changedSet.add(norm);
    patches.push({ path: norm, code, description });
    return true;
  };

  for (const d of diagnostics || []) {
    const diagPath = normalizePath(d?.path || '');
    if (diagPath && PROTECTED_RE.test(diagPath)) continue;

    // 1. Misspelled / wrong relative import or C/C++ #include path
    if ((d.code === 'CY-IMPORT' || d.code === 'CY-SEM-IMPORT' || d.type === 'native-missing-include') && diagPath && d.spec && d.suggestion) {
      const isNativeInc = d.type === 'native-missing-include' || /\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(diagPath);
      const diagDir = diagPath.includes('/') ? diagPath.slice(0, diagPath.lastIndexOf('/')) : '';
      const targetExists = isNativeInc
        ? Boolean(
          (d.suggestedTarget && fileSet.has(normalizePath(d.suggestedTarget)))
          || fileSet.has(normalizePath(diagDir ? `${diagDir}/${d.suggestion}` : d.suggestion))
          || fileSet.has(normalizePath(d.suggestion))
          || fileSet.has(normalizePath(`include/${d.suggestion}`)),
        )
        : Boolean(resolveImport(diagPath, d.suggestion, fileSet));
      if (!targetExists) continue;
      const current = filesMap.get(diagPath);
      if (!current) continue;
      const lang = detectLanguage(diagPath);
      const lines = current.split('\n');
      const commentStrippedLines = stripCommentsAndStringsPreserveLines(current, lang, { keepStrings: true }).split('\n');
      const idx = Math.max(0, Math.min(lines.length - 1, (Number(d.line) || 1) - 1));
      const tryLines = [idx, ...lines.map((_, k) => k).filter(k => k !== idx)];
      for (const li of tryLines) {
        const csLine = commentStrippedLines[li] || '';
        const isImportLine = isNativeInc
          ? /^\s*#\s*include\s*"/.test(csLine)
          : lang === 'html'
            ? /<(?:script|link)\b/i.test(csLine)
            : (/\b(?:import|export)\b/.test(csLine) || /\bfrom\s*['"]/.test(csLine));
        if (!isImportLine || !csLine.includes(d.spec)) continue;
        const updatedLine = replaceSpecifierInImportLine(lines[li], d.spec, d.suggestion, lang, isNativeInc);
        if (updatedLine !== lines[li]) {
          const nextLines = [...lines];
          nextLines[li] = updatedLine;
          if (tryCommit(diagPath, nextLines.join('\n'), `Rewrote import "${d.spec}" -> "${d.suggestion}"`, d.code)) {
            break;
          }
        }
      }
      continue;
    }

    // 2. Wrong named import / default-vs-named mismatch (strictly scoped to the `{ ... }` import clause span)
    if (d.code === 'CY-SEM-EXPORT' && diagPath && d.importedName) {
      const current = filesMap.get(diagPath);
      if (!current) continue;
      const lang = detectLanguage(diagPath);
      const hintLine = Math.max(1, Number(d.line) || 1);
      const stmt = findImportStatementForSpec(current, lang, d.spec || '', hintLine);
      if (!stmt || stmt.braceStart === -1 || stmt.braceEnd === -1) continue;

      if (d.isDefaultMismatch) {
        const stmtText = current.slice(stmt.stmtStart, stmt.stmtEnd);
        const singleNamedRe = new RegExp(`import\\s*\\{\\s*${escapeRegex(d.importedName)}(?:\\s+as\\s+([A-Za-z_$][A-Za-z0-9_$]*))?\\s*,?\\s*\\}\\s*from`);
        const singleMatch = singleNamedRe.exec(stmtText);
        if (singleMatch) {
          const local = singleMatch[1] || d.importedName;
          const nextStmt = stmtText.replace(singleNamedRe, `import ${local} from`);
          const next = current.slice(0, stmt.stmtStart) + nextStmt + current.slice(stmt.stmtEnd);
          tryCommit(diagPath, next, `Converted named import "{ ${d.importedName} }" to default import "${local}"`, d.code);
          continue;
        }
        const multiNamedRe = /import\s*\{([\s\S]*?)\}\s*from/;
        const multiMatch = multiNamedRe.exec(stmtText);
        if (multiMatch) {
          const items = multiMatch[1].split(',').map(s => s.trim()).filter(Boolean);
          const remaining = items.filter(item => !new RegExp(`^${escapeRegex(d.importedName)}(?:\\s+as\\b|$)`).test(item));
          if (remaining.length > 0 && remaining.length < items.length) {
            const local = d.localName || d.importedName;
            const nextStmt = stmtText.replace(multiNamedRe, `import ${local}, { ${remaining.join(', ')} } from`);
            const next = current.slice(0, stmt.stmtStart) + nextStmt + current.slice(stmt.stmtEnd);
            tryCommit(diagPath, next, `Moved "${d.importedName}" to default import "${local}"`, d.code);
            continue;
          }
        }
      }

      if (d.suggestion) {
        const braceInner = current.slice(stmt.braceStart + 1, stmt.braceEnd);
        const outsideStripped = stmt.stripped.slice(0, stmt.stmtStart) + ' '.repeat(stmt.stmtEnd - stmt.stmtStart) + stmt.stripped.slice(stmt.stmtEnd);
        const alreadyUsesSuggestion = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(d.suggestion)}(?![A-Za-z0-9_$])`).test(outsideStripped);
        const hasCollision = hasObjectShorthandOrLocalDecl(stmt.stripped, d.importedName, stmt.stmtStart, stmt.stmtEnd);

        if (d.importedName === d.localName && !alreadyUsesSuggestion && !hasCollision) {
          const itemRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(d.importedName)}(?![A-Za-z0-9_$])`);
          if (!itemRe.test(braceInner)) continue;
          const nextInner = braceInner.replace(itemRe, d.suggestion);
          const updatedImport = current.slice(0, stmt.braceStart + 1) + nextInner + current.slice(stmt.braceEnd);
          const delta = nextInner.length - braceInner.length;
          const next = replaceFreeIdentifiersOutsideRange(
            updatedImport,
            lang,
            d.importedName,
            d.suggestion,
            stmt.stmtStart,
            stmt.stmtEnd + delta,
          );
          tryCommit(diagPath, next, `Corrected export name "${d.importedName}" -> "${d.suggestion}"`, d.code);
        } else {
          const aliasRe = new RegExp(
            `(?<![A-Za-z0-9_$])${escapeRegex(d.importedName)}(?:\\s+as\\s+${escapeRegex(d.localName || d.importedName)})?(?![A-Za-z0-9_$])`,
          );
          if (!aliasRe.test(braceInner)) continue;
          const nextInner = braceInner.replace(aliasRe, `${d.suggestion} as ${d.localName || d.importedName}`);
          const next = current.slice(0, stmt.braceStart + 1) + nextInner + current.slice(stmt.braceEnd);
          tryCommit(diagPath, next, `Aliased export "${d.suggestion} as ${d.localName || d.importedName}"`, d.code);
        }
      }
      continue;
    }

    // 3. Missing import for an undefined workspace symbol (ReferenceError: Foo is not defined)
    if (d.source === 'runtime' && d.message) {
      const refMatch = /(?:ReferenceError:\s*)?([A-Za-z_$][A-Za-z0-9_$]*)\s+is\s+not\s+defined\b/.exec(d.message);
      if (refMatch) {
        const symName = refMatch[1];
        const exportedCandidates = (wsIndex.byName?.get(symName) || []).filter(s => s.exported);
        // Only auto-import when there is a single unambiguous exporting candidate
        if (exportedCandidates.length === 1) {
          const sym = exportedCandidates[0];
          let targetPaths = diagPath && filesMap.has(diagPath) ? [diagPath] : [];
          if (targetPaths.length === 0) {
            const refs = findReferences(wsIndex, symName, { includeDeclarations: false, limit: 20 });
            targetPaths = [...new Set(refs.map(r => r.path))]
              .filter(p => p !== sym.path && !PROTECTED_RE.test(p) && /\.(m?jsx?|tsx?)$/i.test(p))
              .filter(p => hasGenuineFreeIdentifierRef(filesMap.get(p) || '', detectLanguage(p), symName));
          }
          for (const targetPath of targetPaths) {
            if (targetPath === sym.path || PROTECTED_RE.test(targetPath)) continue;
            const current = filesMap.get(targetPath);
            if (!current) continue;
            const alreadyImported = (wsIndex.importsByFile?.get(targetPath) || [])
              .some(imp => (imp.bindings || []).some(b => b.local === symName));
            const alreadyDeclared = (wsIndex.byFile?.get(targetPath) || []).some(s => s.name === symName);
            if (alreadyImported || alreadyDeclared) continue;
            const rel = relativeImportPath(targetPath, sym.path);
            const importLine = sym.exportKind === 'default'
              ? `import ${sym.name} from '${rel}';`
              : `import { ${sym.name} } from '${rel}';`;
            const nextContent = insertImportAtTop(current, importLine);
            tryCommit(targetPath, nextContent, `Inserted missing import "${importLine}"`, 'CY-AUTO-IMPORT');
          }
        }
      }
      continue;
    }

    // 4. Unclosed / stray delimiters, missing JSX closing tag, or missing standard native include
    if ((d.code === 'CY-SYNTAX' || d.type === 'syntax' || d.type === 'native-syntax') && diagPath) {
      const current = filesMap.get(diagPath);
      if (!current) continue;
      const lang = detectLanguage(diagPath);

      // 4a. JSX closing tag mismatch
      const jsxCloseMatch = /Expected corresponding JSX closing tag for <([A-Za-z0-9_.]+)>/i.exec(d.message || '');
      if (jsxCloseMatch && (lang === 'jsx' || lang === 'tsx')) {
        const tag = jsxCloseMatch[1];
        const lines = current.split('\n');
        const errLineIdx = Math.max(0, Math.min(lines.length - 1, (Number(d.line) || 1) - 1));
        let fixed = false;
        for (const tryIdx of [errLineIdx, Math.max(0, errLineIdx - 1)]) {
          const orig = lines[tryIdx];
          const variants = [
            `${orig}</${tag}>`,
            orig.replace(/(\s*[);]*\s*)$/, `</${tag}>$1`),
          ];
          for (const v of variants) {
            const copy = [...lines];
            copy[tryIdx] = v;
            const cand = copy.join('\n');
            if (tryCommit(diagPath, cand, `Inserted missing closing </${tag}>`, d.code)) {
              fixed = true;
              break;
            }
          }
          if (fixed) break;
        }
        if (fixed) continue;
      }

      // 4b. Delimiter stack repairs (stray closer or 1-2 unclosed EOF openers)
      const analysis = analyzeDelimiterStack(current, lang);
      if (analysis.stray) {
        const { index, ch, line } = analysis.stray;
        const cand = current.slice(0, index) + current.slice(index + 1);
        if (tryCommit(diagPath, cand, `Removed stray '${ch}' on line ${line}`, d.code)) continue;
      } else if (analysis.unclosed.length > 0 && analysis.unclosed.length <= 2) {
        const closers = [...analysis.unclosed].reverse().map(u => analysis.closeFor[u.ch]).join('');
        const sep = current.endsWith('\n') ? '' : '\n';
        const cand = `${current}${sep}${closers}\n`;
        if (tryCommit(diagPath, cand, `Appended missing closing "${closers}" at EOF`, d.code)) continue;
      }
    }

    // 4c. Missing standard C++ #include or C# using System;
    if (d.source === 'native' && diagPath) {
      const current = filesMap.get(diagPath);
      if (!current) continue;
      const msg = String(d.message || '');
      const cppHeaderMap = [
        [/\b(cout|cin|cerr|endl)\b/, '<iostream>'],
        [/\bvector\b/, '<vector>'],
        [/\bstring\b/, '<string>'],
        [/\bunordered_map\b/, '<unordered_map>'],
        [/\b(sort|min|max|find)\b/, '<algorithm>'],
      ];
      let patched = false;
      if (/\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(diagPath)) {
        for (const [re, hdr] of cppHeaderMap) {
          if (re.test(msg) && !current.includes(hdr)) {
            if (tryCommit(diagPath, `#include ${hdr}\n${current}`, `Added missing #include ${hdr}`, 'CY-NATIVE-STDINC')) {
              patched = true;
              break;
            }
          }
        }
      } else if (/\.cs$/i.test(diagPath)) {
        if (/\bConsole\b/.test(msg) && !/using\s+System\s*;/.test(current)) {
          patched = tryCommit(diagPath, `using System;\n${current}`, 'Added missing "using System;"', 'CY-NATIVE-USING');
        } else if (/\bList\b/.test(msg) && !/using\s+System\.Collections\.Generic\s*;/.test(current)) {
          patched = tryCommit(diagPath, `using System.Collections.Generic;\n${current}`, 'Added missing "using System.Collections.Generic;"', 'CY-NATIVE-USING');
        }
      }
      if (patched) continue;
    }
  }

  // Fallback check: nativeStaticCheck can detect unclosed delimiters even if buildPreview skipped native
  if (patches.length === 0) {
    const natIssues = nativeStaticCheck([...filesMap.entries()].map(([p, c]) => ({ path: p, content: c })));
    for (const ni of natIssues) {
      const nPath = normalizePath(ni.path || '');
      if (ni.type === 'native-syntax' && nPath && !PROTECTED_RE.test(nPath)) {
        const current = filesMap.get(nPath);
        const lang = detectLanguage(nPath);
        const analysis = analyzeDelimiterStack(current, lang);
        if (analysis.unclosed.length > 0 && analysis.unclosed.length <= 2) {
          const closers = [...analysis.unclosed].reverse().map(u => analysis.closeFor[u.ch]).join('');
          tryCommit(nPath, `${current}${current.endsWith('\n') ? '' : '\n'}${closers}\n`, `Appended missing closing "${closers}" at EOF`, ni.code || 'CY-NATIVE-SYNTAX');
        }
      }
    }
  }

  return {
    files: [...filesMap.entries()].map(([path, content]) => ({ path, content })),
    changedPaths: [...changedSet],
    patches,
    summary: patches.length ? patches.map(p => `${p.path}: ${p.description}`).join('; ') : 'No deterministic repairs applicable.',
  };
}

function applyAiReplyToFiles(currentFiles, reply) {
  const filesMap = toFilesMap(currentFiles);
  const { writes, edits, deletes, truncated, unlabeled } = parseFileBlocks(reply);
  const changed = new Set();
  const failedEdits = [];
  let blockedProtected = 0;

  if (truncated) {
    return {
      files: cloneFiles(currentFiles),
      changedPaths: [],
      failedEdits: [],
      blockedProtected: 0,
      rejectedReason: `Model reply was truncated while writing "${truncated}"; discarded to prevent partial corruption.`,
    };
  }

  for (const [rawP, content] of writes) {
    const p = normalizePath(rawP);
    if (!p || PROTECTED_RE.test(p)) { blockedProtected++; continue; }
    if (filesMap.get(p) !== content) {
      filesMap.set(p, content);
      changed.add(p);
    }
  }
  for (const [rawP, pairs] of edits) {
    const p = normalizePath(rawP);
    if (!p || PROTECTED_RE.test(p)) { blockedProtected++; continue; }
    if (!filesMap.has(p)) {
      failedEdits.push(`${p} (file does not exist)`);
      continue;
    }
    const res = applyEdits(filesMap.get(p), pairs);
    if (res.failed.length > 0) {
      failedEdits.push(`${p} (${res.failed.length}/${pairs.length} SEARCH blocks unmatched)`);
      continue;
    }
    if (res.content !== filesMap.get(p)) {
      filesMap.set(p, res.content);
      changed.add(p);
    }
  }
  for (const rawP of deletes) {
    const p = normalizePath(rawP);
    if (!p || PROTECTED_RE.test(p)) { blockedProtected++; continue; }
    if (filesMap.delete(p)) changed.add(p);
  }

  const rejectedReason = changed.size === 0 && writes.size === 0 && edits.size === 0 && deletes.size === 0 && unlabeled > 0
    ? `Model reply contained ${unlabeled} unlabeled code block(s) without file paths.`
    : null;

  return {
    files: [...filesMap.entries()].map(([path, content]) => ({ path, content })),
    changedPaths: [...changed],
    failedEdits,
    blockedProtected,
    rejectedReason,
  };
}

function formatDiagnosticsForPrompt(diagnostics) {
  return diagnostics
    .filter(d => d.severity === 'error')
    .slice(0, 25)
    .map((d, i) => `${i + 1}. [${d.source}/${d.code}] ${d.path || '(app)'}:${d.line || 1}:${d.column || 1} — ${d.message}`)
    .join('\n');
}

/**
 * Run the autonomous compile/test -> diagnose -> deterministic/AI patch -> re-verify loop.
 */
export async function runAutoFixLoop(input = {}, hooks = {}) {
  const slug = String(input.slug || 'project');
  const maxRounds = Math.max(1, Number(input.maxRounds) || 4);
  const roles = input.roles || {};
  const mode = input.mode === 'ai' || input.mode === 'deterministic' ? input.mode : 'auto';
  const tests = Array.isArray(input.tests) ? input.tests : [];
  const request = String(input.request || '').trim();

  const { runModel, verify, compileNative, onLog, onStep, onCheckpoint, onFiles, isCancelled } = hooks;
  const terminalLogs = [];
  const checkpoints = [];
  const allChanged = new Set();
  const unavailable = new Set();
  const priorAttempts = [];

  const checkCancelled = () => {
    if (isCancelled?.()) throw new Error('CANCELLED');
  };

  const emitLog = (msg) => {
    const line = String(msg);
    terminalLogs.push(line);
    onLog?.(line);
  };

  let currentFiles = cloneFiles(input.files || []);
  checkCancelled();

  onStep?.({ phase: 'diagnose', round: 0, status: 'running' });
  emitLog(`[CHECK] Running workspace diagnostics for "${slug}"...`);
  let currentDiag = await collectWorkspaceDiagnostics(currentFiles, { verify, compileNative, tests });
  checkCancelled();

  for (const l of currentDiag.logs) emitLog(/^\[[A-Z]+\]/.test(l) ? l : `[CHECK] ${l}`);
  for (const d of currentDiag.diagnostics) {
    emitLog(`[DIAG] ${d.severity.toUpperCase()} ${d.code} ${d.path || '(workspace)'}:${d.line}:${d.column} — ${d.message}`);
  }

  const initialErrors = currentDiag.counts.errors;
  const cp0 = {
    id: 'cp_0',
    round: 0,
    label: 'Baseline',
    engine: 'baseline',
    status: 'baseline',
    timestamp: new Date().toISOString(),
    errorCount: currentDiag.counts.errors,
    warningCount: currentDiag.counts.warnings,
    changedPaths: [],
    diffs: {},
    files: cloneFiles(currentFiles),
  };
  checkpoints.push(cp0);
  onCheckpoint?.(cp0);
  onStep?.({ phase: 'diagnose', round: 0, status: 'done', errorCount: initialErrors });

  if (currentDiag.exitCode === 0) {
    emitLog('[EXIT] EXIT 0 — Workspace clean (0 errors)');
    return {
      ok: true,
      exitCode: 0,
      roundsRun: 0,
      initialErrors: 0,
      remainingErrors: 0,
      resolvedErrors: 0,
      files: currentFiles,
      changedPaths: [],
      checkpoints,
      diagnostics: currentDiag.diagnostics,
      terminalLogs,
      summary: 'Workspace clean (0 errors).',
    };
  }

  let roundsRun = 0;

  for (let round = 1; round <= maxRounds; round++) {
    checkCancelled();
    roundsRun = round;
    const prevErrorCount = currentDiag.counts.errors;
    const beforeSnapshot = cloneFiles(currentFiles);
    let accepted = false;
    let revertedRegression = false;

    // 1. Deterministic repair pass
    if (mode !== 'ai') {
      onStep?.({ phase: 'deterministic', round, status: 'running' });
      const det = applyDeterministicRepairs(currentFiles, currentDiag.diagnostics, currentDiag.index);
      if (det.changedPaths.length > 0) {
        const nextDiag = await collectWorkspaceDiagnostics(det.files, { verify, compileNative, tests });
        checkCancelled();
        if (nextDiag.counts.errors < prevErrorCount || nextDiag.exitCode === 0) {
          currentFiles = cloneFiles(det.files);
          currentDiag = nextDiag;
          accepted = true;
          for (const p of det.changedPaths) allChanged.add(p);
          const diffs = buildCheckpointDiffs(beforeSnapshot, currentFiles, det.changedPaths);
          const cp = {
            id: `cp_${round}`,
            round,
            label: `Round ${round} (Deterministic)`,
            engine: 'deterministic',
            status: 'applied',
            timestamp: new Date().toISOString(),
            prevErrorCount,
            errorCount: currentDiag.counts.errors,
            warningCount: currentDiag.counts.warnings,
            changedPaths: det.changedPaths,
            diffs,
            patches: det.patches,
            filesBefore: cloneFiles(beforeSnapshot),
            files: cloneFiles(currentFiles),
          };
          checkpoints.push(cp);
          emitLog(`[PATCH] Round ${round} deterministic: ${det.summary}`);
          emitLog(`[VERIFY] Round ${round}: ${currentDiag.counts.errors} error(s), ${currentDiag.counts.warnings} warning(s)`);
          onCheckpoint?.(cp);
          onFiles?.(cloneFiles(currentFiles), det.changedPaths);
          onStep?.({ phase: 'deterministic', round, status: 'done', errorCount: currentDiag.counts.errors });
          if (currentDiag.exitCode === 0) break;
          continue;
        } else {
          emitLog(`[WARN] Round ${round} deterministic patch did not reduce errors (${nextDiag.counts.errors} >= ${prevErrorCount}).`);
        }
      }
      onStep?.({ phase: 'deterministic', round, status: 'skipped' });
    }

    // 2. Semantic AI repair pass
    const airGapped = Boolean(getSecurityPolicy?.()?.airGappedAiOnly);
    const rawCandidates = mode !== 'deterministic' && typeof runModel === 'function'
      ? modelsFor('developer', roles).filter(k => !unavailable.has(k))
      : [];
    const modelCandidates = airGapped
      ? rawCandidates.filter(k => String(k).startsWith('local|'))
      : rawCandidates;

    if (!accepted && mode !== 'deterministic') {
      if (airGapped && rawCandidates.length > 0 && modelCandidates.length === 0) {
        emitLog(`[WARN] Air-Gap Lock active: blocked non-local model(s) (${rawCandidates.join(', ')}). Only local| models are permitted.`);
      } else if (mode === 'ai' && rawCandidates.length === 0) {
        emitLog('[WARN] No AI model is assigned to the developer/fallback roles for AI Auto-Fix. Assign a model in Settings or use Auto / Offline Deterministic mode.');
      }
    }

    if (!accepted && modelCandidates.length > 0) {
      onStep?.({ phase: 'ai-repair', round, status: 'running' });
      const diagSummary = formatDiagnosticsForPrompt(currentDiag.diagnostics);
      const focusPaths = [...new Set(currentDiag.diagnostics.map(d => d.path).filter(Boolean))];
      const filesMap = toFilesMap(currentFiles);

      let reply = null;
      let aiExhausted = false;
      for (let i = 0; i < modelCandidates.length; i++) {
        const modelKey = modelCandidates[i];
        const budget = String(modelKey).startsWith('cloud|') ? 160000 : 48000;
        const context = buildSemanticContext(currentDiag.index, filesMap, {
          query: `${request}\n${diagSummary}`,
          budget,
          focusPaths,
          diagnostics: currentDiag.diagnostics,
        });
        const system = [
          'You are Cybeni Auto-Fix, a surgical compiler and runtime repair engineer.',
          'Output ONLY modified files as fenced code blocks (```path/to/file.ext ... ```) or SEARCH/REPLACE edit blocks.',
          'Never touch files under .cybeni/. Fix the exact diagnostics reported without breaking working code.',
        ].join('\n');
        const user = [
          request ? `## Original request\n${request}` : '',
          `## Diagnostics to fix (${prevErrorCount} error(s))\n${diagSummary}`,
          priorAttempts.length ? `## Previous failed attempts (do not repeat)\n${priorAttempts.join('\n')}` : '',
          `## Workspace context\n${context}`,
          '## Task\nFix every reported error cleanly and concisely.',
        ].filter(Boolean).join('\n\n');

        try {
          reply = await runModel(modelKey, [{ role: 'system', content: system }, { role: 'user', content: user }], {
            maxTokens: 4096,
            temperature: 0.15,
          });
          break;
        } catch (err) {
          if (err?.message === 'CANCELLED') throw err;
          if (isUnavailable(err)) {
            unavailable.add(modelKey);
            const hasMore = i < modelCandidates.length - 1;
            emitLog(`[WARN] Model ${modelKey} unavailable (${String(err?.message || err).slice(0, 90)})${hasMore ? '; trying fallback.' : '; all AI models offline.'}`);
            if (!hasMore) aiExhausted = true;
            continue;
          }
          // Non-availability error: preserve prior verified rounds instead of throwing them away
          emitLog(`[WARN] Model ${modelKey} failed (${String(err?.message || err).slice(0, 120)}); preserving prior verified repairs.`);
          aiExhausted = true;
          break;
        }
      }

      checkCancelled();
      if (aiExhausted && !reply) {
        onStep?.({ phase: 'ai-repair', round, status: 'skipped' });
        emitLog(`[WARN] Round ${round}: AI repair unavailable; keeping ${allChanged.size} prior verified file change(s).`);
        break;
      }

      if (reply) {
        const applied = applyAiReplyToFiles(currentFiles, reply);
        if (applied.blockedProtected > 0) {
          emitLog(`[WARN] Round ${round}: blocked ${applied.blockedProtected} protected write/delete attempt(s) under .cybeni/.`);
        }
        if (applied.failedEdits?.length > 0) {
          emitLog(`[WARN] Round ${round}: skipped unmatched SEARCH/REPLACE edits in ${applied.failedEdits.join(', ')}.`);
          priorAttempts.push(`Round ${round} had unmatched SEARCH/REPLACE blocks in [${applied.failedEdits.join(', ')}]; output full files instead.`);
        }
        if (applied.rejectedReason) {
          emitLog(`[WARN] Round ${round}: ${applied.rejectedReason}`);
          priorAttempts.push(`Round ${round} rejected: ${applied.rejectedReason}`);
        }
        if (applied.changedPaths.length > 0) {
          const nextDiag = await collectWorkspaceDiagnostics(applied.files, { verify, compileNative, tests });
          checkCancelled();
          const diffs = buildCheckpointDiffs(beforeSnapshot, applied.files, applied.changedPaths);

          const prevBlank = currentDiag.diagnostics.some(d => d.code === 'CY-BLANK');
          const nextBlank = nextDiag.diagnostics.some(d => d.code === 'CY-BLANK');
          const prevSyntax = currentDiag.diagnostics.filter(d => d.code === 'CY-SYNTAX' || d.type === 'syntax' || d.type === 'native-syntax').length;
          const nextSyntax = nextDiag.diagnostics.filter(d => d.code === 'CY-SYNTAX' || d.type === 'syntax' || d.type === 'native-syntax').length;
          const introducedBlank = !prevBlank && nextBlank;
          const introducedSyntax = nextSyntax > prevSyntax;
          const regressed = nextDiag.counts.errors > prevErrorCount || introducedBlank || introducedSyntax;

          if (regressed) {
            revertedRegression = true;
            const reason = introducedBlank
              ? 'introduced blank page (CY-BLANK)'
              : introducedSyntax
                ? `introduced syntax error (${nextSyntax} > ${prevSyntax})`
                : `${nextDiag.counts.errors} > ${prevErrorCount}`;
            const cp = {
              id: `cp_${round}`,
              round,
              label: `Round ${round} (Reverted Regression)`,
              engine: 'ai',
              status: 'reverted-regression',
              timestamp: new Date().toISOString(),
              prevErrorCount,
              errorCount: nextDiag.counts.errors,
              warningCount: nextDiag.counts.warnings,
              changedPaths: applied.changedPaths,
              diffs,
              files: cloneFiles(beforeSnapshot),
            };
            checkpoints.push(cp);
            onCheckpoint?.(cp);
            currentFiles = beforeSnapshot;
            emitLog(`[WARN] Regression detected — rolled back round ${round} (${reason})`);
            priorAttempts.push(`Round ${round} edited [${applied.changedPaths.join(', ')}] and regressed (${reason}).`);
            onStep?.({ phase: 'ai-repair', round, status: 'reverted', errorCount: prevErrorCount });
            continue;
          }

          currentFiles = cloneFiles(applied.files);
          currentDiag = nextDiag;
          accepted = true;
          for (const p of applied.changedPaths) allChanged.add(p);
          const cp = {
            id: `cp_${round}`,
            round,
            label: `Round ${round} (AI Repair)`,
            engine: 'ai',
            status: 'applied',
            timestamp: new Date().toISOString(),
            prevErrorCount,
            errorCount: currentDiag.counts.errors,
            warningCount: currentDiag.counts.warnings,
            changedPaths: applied.changedPaths,
            diffs,
            filesBefore: cloneFiles(beforeSnapshot),
            files: cloneFiles(currentFiles),
          };
          checkpoints.push(cp);
          emitLog(`[PATCH] Round ${round} AI updated ${applied.changedPaths.join(', ')}`);
          emitLog(`[VERIFY] Round ${round}: ${currentDiag.counts.errors} error(s), ${currentDiag.counts.warnings} warning(s)`);
          onCheckpoint?.(cp);
          onFiles?.(cloneFiles(currentFiles), applied.changedPaths);
          onStep?.({ phase: 'ai-repair', round, status: 'done', errorCount: currentDiag.counts.errors });
          if (currentDiag.exitCode === 0) break;
          continue;
        }
      }
      onStep?.({ phase: 'ai-repair', round, status: 'no-op' });
    }

    if (!accepted && !revertedRegression) {
      emitLog(`[WARN] Round ${round}: no further repairs could be produced; stopping early.`);
      break;
    }
  }

  const remainingErrors = currentDiag.counts.errors;
  const resolvedErrors = Math.max(0, initialErrors - remainingErrors);
  if (currentDiag.exitCode === 0) {
    emitLog(`[EXIT] EXIT 0 — Workspace clean (resolved ${resolvedErrors} error(s))`);
  } else {
    emitLog(`[EXIT] EXIT 1 — ${remainingErrors} error(s) remaining (${resolvedErrors} resolved)`);
  }

  return {
    ok: currentDiag.ok,
    exitCode: currentDiag.exitCode,
    roundsRun,
    initialErrors,
    remainingErrors,
    resolvedErrors,
    files: currentFiles,
    changedPaths: [...allChanged],
    checkpoints,
    diagnostics: currentDiag.diagnostics,
    terminalLogs,
    summary: currentDiag.ok
      ? `Resolved ${resolvedErrors} error(s) in ${roundsRun} round(s).`
      : `${remainingErrors} error(s) remaining after ${roundsRun} round(s) (${resolvedErrors} resolved).`,
  };
}
