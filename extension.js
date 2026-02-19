const vscode = require('vscode');

/**
 * Raw definitions: varName -> { value, filePath, line, col }
 * value can be a hex like '#fff2f2' or a var reference like 'var(--pp-gray-100)'
 * @type {Map<string, {value: string, filePath: string, line: number, col: number}>}
 */
let rawMap = new Map();

/**
 * Resolved colors: varName -> { hex, filePath, line, col, chain }
 * @type {Map<string, {hex: string, filePath: string, line: number, col: number, chain: string[]}>}
 */
let colorMap = new Map();

/** @type {Map<string, vscode.TextEditorDecorationType>} */
let decorationTypes = new Map();

/**
 * Scan ALL theme files in the workspace and build a complete
 * map of variable definitions, then resolve chains to final hex values.
 */
async function buildColorMap() {
  rawMap.clear();
  colorMap.clear();

  // Scan all .ts files in theme directories
  const files = await vscode.workspace.findFiles('**/theme/**/*.ts', '**/node_modules/**');

  for (const fileUri of files) {
    const doc = await vscode.workspace.openTextDocument(fileUri);
    const text = doc.getText();

    // Match patterns like:
    //   '--pp-corai-100': '#fff2f2'                          (base.ts)
    //   'pp-neutral-100': 'var(--pp-gray-100)'               (root.ts)
    //   'pp-background--secondary': 'var(--pp-neutral-100)'  (light.ts)
    //   'pp-white': '#ffffff'                                (root.ts)
    const regex = /'(-{0,2}pp-[a-zA-Z0-9_-]+)':\s*'([^']+)'/g;
    let match;

    while ((match = regex.exec(text)) !== null) {
      let varName = match[1];
      const value = match[2];
      const pos = doc.positionAt(match.index);

      // Normalize: ensure all keys have -- prefix for consistent lookup
      if (!varName.startsWith('--')) {
        varName = '--' + varName;
      }

      rawMap.set(varName, {
        value,
        filePath: fileUri.fsPath,
        line: pos.line,
        col: pos.character,
      });
    }
  }

  // Resolve all chains to final hex values
  for (const [varName, raw] of rawMap) {
    const resolved = resolveColor(varName, new Set());
    if (resolved) {
      colorMap.set(varName, {
        hex: resolved.hex,
        filePath: raw.filePath,
        line: raw.line,
        col: raw.col,
        chain: resolved.chain,
      });
    }
  }

  console.log(`[Pepino Color Preview] Loaded ${rawMap.size} definitions, resolved ${colorMap.size} colors`);
}

/**
 * Recursively resolve a variable name to its final hex color.
 * Follows chains like:
 *   --pp-background--secondary -> var(--pp-neutral-100)
 *   --pp-neutral-100 -> var(--pp-gray-100)
 *   --pp-gray-100 -> #FFFFFF
 *
 * @param {string} varName - normalized name with -- prefix
 * @param {Set<string>} visited - prevent infinite loops
 * @returns {{hex: string, chain: string[]} | null}
 */
function resolveColor(varName, visited) {
  if (visited.has(varName)) return null; // circular reference
  visited.add(varName);

  const raw = rawMap.get(varName);
  if (!raw) return null;

  // If value is a hex color, we're done
  if (/^#[0-9a-fA-F]{3,8}$/.test(raw.value)) {
    return { hex: raw.value, chain: [varName] };
  }

  // If value is a var() reference, follow it
  const varMatch = /var\((--[a-zA-Z0-9_-]+)\)/.exec(raw.value);
  if (varMatch) {
    const refName = varMatch[1];
    const resolved = resolveColor(refName, visited);
    if (resolved) {
      return { hex: resolved.hex, chain: [varName, ...resolved.chain] };
    }
  }

  return null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function hexToRgb(hex) {
  // Handle short hex (#abc -> #aabbcc)
  if (hex.length === 4) {
    hex = '#' + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3];
  }
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result
    ? {
        r: parseInt(result[1], 16),
        g: parseInt(result[2], 16),
        b: parseInt(result[3], 16),
      }
    : null;
}

function getLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const [r, g, b] = [rgb.r, rgb.g, rgb.b].map((c) => {
    c = c / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function getContrastColor(hex) {
  const luminance = getLuminance(hex);
  return luminance > 0.179 ? '#000000' : '#ffffff';
}

// ── Regex for matching color values in documents ─────────────────────────────

// Match hex colors (e.g., #fff, #ffffff, #fffa, #ffffffcc)
const HEX_COLOR_REGEX = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
// Match var(--pp-*) as antes, para compatibilidad
const VAR_REGEX = /var\((--pp-[a-zA-Z0-9_-]+)\)/g;
const VAR_WORD_REGEX = /var\((--pp-[a-zA-Z0-9_-]+)\)/;

// ── Decorations ──────────────────────────────────────────────────────────────

function applyDecorations(editor) {
  if (!editor) return;

  // Clear old decorations
  for (const dt of decorationTypes.values()) {
    editor.setDecorations(dt, []);
    dt.dispose();
  }
  decorationTypes.clear();

  const text = editor.document.getText();
  /** @type {Map<string, vscode.Range[]>} */
  const colorRanges = new Map();

  // Detect hex colors everywhere
  let match;
  while ((match = HEX_COLOR_REGEX.exec(text)) !== null) {
    const hex = match[0];
    const startPos = editor.document.positionAt(match.index);
    const endPos = editor.document.positionAt(match.index + hex.length);
    const range = new vscode.Range(startPos, endPos);
    if (!colorRanges.has(hex)) {
      colorRanges.set(hex, []);
    }
    colorRanges.get(hex).push(range);
  }

  // Detect var(--pp-*) como antes
  const varRegex = new RegExp(VAR_REGEX.source, 'g');
  while ((match = varRegex.exec(text)) !== null) {
    const varName = match[1];
    const colorInfo = colorMap.get(varName);
    if (colorInfo) {
      const startPos = editor.document.positionAt(match.index);
      const endPos = editor.document.positionAt(match.index + match[0].length);
      const range = new vscode.Range(startPos, endPos);
      if (!colorRanges.has(colorInfo.hex)) {
        colorRanges.set(colorInfo.hex, []);
      }
      colorRanges.get(colorInfo.hex).push(range);
    }
  }

  // Create decoration types grouped by color and apply
  for (const [hex, ranges] of colorRanges) {
    const textColor = getContrastColor(hex);
    const decorationType = vscode.window.createTextEditorDecorationType({
      before: {
        contentText: ' ',
        backgroundColor: hex,
        border: `1px solid ${textColor === '#ffffff' ? '#555' : '#ccc'}`,
        width: '14px',
        height: '14px',
        margin: '0 4px 0 0',
      },
    });
    decorationTypes.set(hex, decorationType);
    editor.setDecorations(decorationType, ranges);
  }
}

// ── Definition Provider ──────────────────────────────────────────────────────

class PepinoDefinitionProvider {
  provideDefinition(document, position) {
    const range = document.getWordRangeAtPosition(position, VAR_WORD_REGEX);
    if (!range) return null;

    const text = document.getText(range);
    const match = VAR_WORD_REGEX.exec(text);
    if (!match) return null;

    const varName = match[1];
    const colorInfo = colorMap.get(varName);
    if (!colorInfo) return null;

    // Return all locations in the chain so user can navigate the full resolution
    const locations = [];
    if (colorInfo.chain) {
      for (const chainVar of colorInfo.chain) {
        const raw = rawMap.get(chainVar);
        if (raw) {
          locations.push(new vscode.Location(vscode.Uri.file(raw.filePath), new vscode.Position(raw.line, raw.col)));
        }
      }
    }

    return locations.length > 0
      ? locations
      : new vscode.Location(vscode.Uri.file(colorInfo.filePath), new vscode.Position(colorInfo.line, colorInfo.col));
  }
}

// ── Hover Provider ───────────────────────────────────────────────────────────

class PepinoHoverProvider {
  provideHover(document, position) {
    const range = document.getWordRangeAtPosition(position, VAR_WORD_REGEX);
    if (!range) return null;

    const text = document.getText(range);
    const match = VAR_WORD_REGEX.exec(text);
    if (!match) return null;

    const varName = match[1];
    const colorInfo = colorMap.get(varName);
    if (!colorInfo) return null;

    const rgb = hexToRgb(colorInfo.hex);
    const rgbStr = rgb ? `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})` : '';

    const markdown = new vscode.MarkdownString();
    markdown.isTrusted = true;
    markdown.supportHtml = true;

    // Color swatch
    markdown.appendMarkdown(
      `<span style="background-color:${colorInfo.hex};color:${getContrastColor(
        colorInfo.hex,
      )};padding:4px 16px;border-radius:3px;font-weight:bold;">&nbsp;${colorInfo.hex}&nbsp;</span>\n\n`,
    );

    markdown.appendMarkdown(`**Variable:** \`${varName}\`\n\n`);
    markdown.appendMarkdown(`**Hex:** \`${colorInfo.hex}\`\n\n`);
    if (rgbStr) {
      markdown.appendMarkdown(`**RGB:** \`${rgbStr}\`\n\n`);
    }

    // Show resolution chain
    if (colorInfo.chain && colorInfo.chain.length > 1) {
      const chainStr = colorInfo.chain.map((v) => `\`${v}\``).join(' → ');
      markdown.appendMarkdown(`**Chain:** ${chainStr}\n\n`);
    }

    markdown.appendMarkdown(`*Ctrl+Click to go to definition*`);

    return new vscode.Hover(markdown, range);
  }
}

// ── Activation ───────────────────────────────────────────────────────────────

/**
 * @param {vscode.ExtensionContext} context
 */
async function activate(context) {
  console.log('[Pepino Color Preview] Activating...');

  await buildColorMap();

  const languages = ['typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'css', 'scss'];

  for (const lang of languages) {
    context.subscriptions.push(
      vscode.languages.registerDefinitionProvider({ language: lang, scheme: 'file' }, new PepinoDefinitionProvider()),
    );
    context.subscriptions.push(
      vscode.languages.registerHoverProvider({ language: lang, scheme: 'file' }, new PepinoHoverProvider()),
    );
  }

  // Apply decorations to current editor
  if (vscode.window.activeTextEditor) {
    applyDecorations(vscode.window.activeTextEditor);
  }

  // Re-apply on editor change
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) applyDecorations(editor);
    }),
  );

  // Re-apply on document change (debounced)
  let debounceTimer;
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      const editor = vscode.window.activeTextEditor;
      if (editor && event.document === editor.document) {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => applyDecorations(editor), 300);
      }
    }),
  );

  // Re-build color map when ANY theme file changes
  const watcher = vscode.workspace.createFileSystemWatcher('**/theme/**/*.ts');
  const rebuild = async () => {
    await buildColorMap();
    if (vscode.window.activeTextEditor) {
      applyDecorations(vscode.window.activeTextEditor);
    }
  };
  watcher.onDidChange(rebuild);
  watcher.onDidCreate(rebuild);
  watcher.onDidDelete(rebuild);
  context.subscriptions.push(watcher);

  console.log('[Pepino Color Preview] Activated successfully');
}

function deactivate() {
  for (const dt of decorationTypes.values()) {
    dt.dispose();
  }
  decorationTypes.clear();
  colorMap.clear();
  rawMap.clear();
}

module.exports = { activate, deactivate };
