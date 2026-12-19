import { glob, readFile } from 'node:fs/promises';
import { parse as parseAstro } from '@astrojs/compiler-rs';
import ts from '@typescript/typescript6';

export interface CopyLintIssue {
  file: string;
  line: number;
  kind:
    | 'tsx-attribute'
    | 'tsx-text'
    | 'astro-attribute'
    | 'astro-text'
    | 'astro-parse'
    | 'liquid-schema-copy'
    | 'liquid-schema-key'
    | 'liquid-schema-parse';
  text: string;
}

const visibleAttributes = new Set([
  'accessibilityLabel',
  'accessibilityDescription',
  'alt',
  'aria-description',
  'aria-label',
  'aria-valuetext',
  'buttonLabel',
  'caption',
  'description',
  'details',
  'emptyLabel',
  'error',
  'errorMessage',
  'heading',
  'helpText',
  'hint',
  'info',
  'label',
  'message',
  'placeholder',
  'summary',
  'subheading',
  'text',
  'title',
  'viewAllLabel',
]);

const excludedMarkupTags = new Set(['code', 'pre', 'script', 'style']);
const keyLegend = /^(?:Shift|Ctrl|Control|Alt|Option|Command|Meta|Z|Arrow(?:Up|Down|Left|Right))$/u;

function containsDisplayText(value: string): boolean {
  return value.trim() !== 'Insignia' && /\p{L}/u.test(value);
}

function issueCollector(file: string, source: string) {
  const issues: CopyLintIssue[] = [];
  const add = (offset: number, kind: CopyLintIssue['kind'], text: string) => {
    issues.push({ file, line: source.slice(0, offset).split('\n').length, kind, text: text.trim() });
  };
  return { issues, add };
}

/** One file without libraries or imports: enough to resolve an identifier to its declaration in that file. */
function parseTsx(source: string, file: string) {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const options: ts.CompilerOptions = { jsx: ts.JsxEmit.Preserve, noLib: true, noResolve: true, types: [] };
  const program = ts.createProgram([file], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: (name) => (name === file ? sourceFile : undefined),
  });
  return { sourceFile, checker: program.getTypeChecker() };
}

function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
    ? unwrap(node.expression)
    : node;
}

/** The literal text an expression can render. Stops at calls, parameters and object properties. */
function expressionTexts(root: ts.Expression, checker: ts.TypeChecker): string[] {
  const visited = new Set<ts.Node>();
  const texts = (expression: ts.Expression): string[] => {
    const node = unwrap(expression);
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isTemplateExpression(node))
      return [node.head.text, ...node.templateSpans.flatMap((span) => [...texts(span.expression), span.literal.text])];
    if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue), ...texts(node.whenFalse)];
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      // The left side of && only decides whether the right side renders.
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return texts(node.right);
      return operator === ts.SyntaxKind.PlusToken ||
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.BarBarToken
        ? [...texts(node.left), ...texts(node.right)]
        : [];
    }
    if (ts.isElementAccessExpression(node)) {
      const target = unwrap(node.expression);
      if (ts.isArrayLiteralExpression(target)) return target.elements.flatMap(texts);
      if (ts.isObjectLiteralExpression(target))
        return target.properties.flatMap((property) =>
          ts.isPropertyAssignment(property) ? texts(property.initializer) : [],
        );
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'join' &&
      ts.isArrayLiteralExpression(node.expression.expression)
    )
      return node.expression.expression.elements.flatMap(texts);
    if (ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (
        !declaration ||
        visited.has(declaration) ||
        !ts.isVariableDeclaration(declaration) ||
        !ts.isIdentifier(declaration.name) ||
        !declaration.initializer ||
        !(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)
      )
        return [];
      // UTC is a time zone identifier here, not text.
      if (node.text === 'timeZone' && /\.timeZone \?\? 'UTC'$/u.test(declaration.initializer.getText())) return [];
      visited.add(declaration);
      const found = texts(declaration.initializer);
      visited.delete(declaration);
      return found;
    }
    return [];
  };
  return texts(root);
}

/** Physical key names inside <kbd>, and the A/B end points of the hidden calibration drawing. */
function isTechnicalMark(node: ts.Node, text: string): boolean {
  const inside = (matches: (opening: ts.JsxOpeningElement) => boolean) =>
    ts.findAncestor(node, (parent) => ts.isJsxElement(parent) && matches(parent.openingElement)) !== undefined;
  if (keyLegend.test(text.trim())) return inside((opening) => opening.tagName.getText() === 'kbd');
  return (
    /^\s*[AB]\s*$/u.test(text) &&
    inside(
      (opening) =>
        opening.tagName.getText() === 'svg' &&
        /\bclass="placement-calibration-line"/u.test(opening.getText()) &&
        /\baria-hidden="true"/u.test(opening.getText()),
    )
  );
}

export function lintTsxSource(source: string, file: string): CopyLintIssue[] {
  const { sourceFile, checker } = parseTsx(source, file);
  const { issues, add } = issueCollector(file, source);
  const addText = (node: ts.Node, text: string) => {
    if (containsDisplayText(text) && !isTechnicalMark(node, text)) add(node.getStart(), 'tsx-text', text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && excludedMarkupTags.has(node.openingElement.tagName.getText())) return;
    if (ts.isJsxAttribute(node) && node.initializer && visibleAttributes.has(node.name.getText())) {
      const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
      for (const text of value ? expressionTexts(value, checker) : [])
        if (containsDisplayText(text)) add(value?.getStart() ?? 0, 'tsx-attribute', `${node.name.getText()}: ${text}`);
    }
    if (ts.isJsxText(node)) addText(node, node.text);
    if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent))
      for (const text of expressionTexts(node.expression, checker)) addText(node, text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return issues;
}

// biome-ignore lint/suspicious/noExplicitAny: the Astro compiler types its AST as any.
type AstroNode = any;

function astroTexts(node: AstroNode): string[] {
  switch (node?.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [node.value] : [];
    case 'TemplateLiteral':
      return node.quasis.map((quasi: AstroNode) => quasi.value.cooked);
    case 'ConditionalExpression':
      return [...astroTexts(node.consequent), ...astroTexts(node.alternate)];
    case 'LogicalExpression':
      return [...(node.operator === '&&' ? [] : astroTexts(node.left)), ...astroTexts(node.right)];
    case 'BinaryExpression':
      return node.operator === '+' ? [...astroTexts(node.left), ...astroTexts(node.right)] : [];
    case 'JSXExpressionContainer':
    case 'ParenthesizedExpression':
      return astroTexts(node.expression);
    default:
      return [];
  }
}

/** The compiler AST keeps frontmatter apart from rendered markup. */
export function lintAstroSource(source: string, file: string): CopyLintIssue[] {
  const parsed = parseAstro(source);
  const { issues, add } = issueCollector(file, source);
  for (const diagnostic of parsed.diagnostics)
    if (diagnostic.severity === 'error') add(diagnostic.labels[0]?.start ?? 0, 'astro-parse', diagnostic.text);

  const visit = (node: AstroNode): void => {
    if (typeof node !== 'object' || node === null) return;
    if (node.type === 'JSXElement' && excludedMarkupTags.has(node.openingElement.name.name)) return;
    if (node.type === 'JSXAttribute') {
      if (visibleAttributes.has(node.name.name))
        for (const text of astroTexts(node.value))
          if (containsDisplayText(text)) add(node.start, 'astro-attribute', `${node.name.name}: ${text}`);
      return;
    }
    for (const text of node.type === 'JSXText' ? [node.value] : astroTexts(node))
      if ((node.type === 'JSXText' || node.type === 'JSXExpressionContainer') && containsDisplayText(text))
        add(node.start, 'astro-text', text);
    for (const child of Object.values(node)) visit(child);
  };
  visit(parsed.ast.body);
  return issues;
}

function translationExists(catalog: unknown, key: string): boolean {
  let current = catalog;
  for (const segment of key.split('.')) current = (current as Record<string, unknown> | undefined)?.[segment];
  return typeof current === 'string' && current.trim().length > 0;
}

/** Shopify schema display fields only; IDs, option values and the proxy prefix default stay technical. */
export function lintLiquidSchema(source: string, locale: unknown, file: string): CopyLintIssue[] {
  const { issues, add } = issueCollector(file, source);
  const schemas = [...source.matchAll(/\{%-?\s*schema\s*-?%\}([\s\S]*?)\{%-?\s*endschema\s*-?%\}/gi)];
  if (schemas.length !== 1) add(0, 'liquid-schema-parse', `Expected one schema block; found ${schemas.length}.`);

  for (const { 1: json = '', index } of schemas) {
    const visit = (value: unknown, path: readonly string[]): void => {
      if (typeof value !== 'object' || value === null) return;
      const { id, type } = value as Record<string, unknown>;
      for (const [key, child] of Object.entries(value)) {
        const childPath = [...path, key];
        const isCopy =
          ['name', 'label', 'info', 'placeholder', 'content'].includes(key) ||
          (key === 'default' && ['richtext', 'text', 'textarea'].includes(String(type)) && id !== 'proxy_prefix');
        if (isCopy && typeof child === 'string' && child.trim()) {
          const offset = source.indexOf(JSON.stringify(child), index);
          if (!child.startsWith('t:')) add(offset, 'liquid-schema-copy', `${childPath.join('.')}: ${child}`);
          else if (!translationExists(locale, child.slice(2))) add(offset, 'liquid-schema-key', child);
        }
        visit(child, childPath);
      }
    };
    try {
      visit(JSON.parse(json), []);
    } catch (error) {
      add(index, 'liquid-schema-parse', String(error));
    }
  }
  return issues;
}

/** Lint every admin component, page and theme block, and the workflow previews that show real product screens. */
export async function lintRepository(): Promise<CopyLintIssue[]> {
  const cwd = new URL('../../../', import.meta.url);
  const locale: unknown = JSON.parse(
    await readFile(new URL('extensions/insignia-theme/locales/en.default.schema.json', cwd), 'utf8'),
  );
  // Named one by one, so that renaming or deleting one fails the check instead of skipping it.
  const files = ['method-workflow-preview', 'placement-setup-copy-entry', 'placement-workflow-preview'].map(
    (name) => `frontend/admin/examples/admin/support/${name}.tsx`,
  );
  for await (const file of glob(
    ['{apps/web,frontend/admin}/src/**/*.{astro,tsx}', 'extensions/insignia-theme/blocks/**/*.liquid'],
    { cwd },
  ))
    files.push(file);
  const issues = files.sort().map(async (file) => {
    const source = await readFile(new URL(file, cwd), 'utf8');
    if (file.endsWith('.tsx')) return lintTsxSource(source, file);
    return file.endsWith('.astro') ? lintAstroSource(source, file) : lintLiquidSchema(source, locale, file);
  });
  return (await Promise.all(issues)).flat();
}
