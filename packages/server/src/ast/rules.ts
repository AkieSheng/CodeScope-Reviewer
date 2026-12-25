import type { AstSymbol, Diagnostic, FileAst, Language, RuleId } from '@codescope/shared';
import type { Node } from 'web-tree-sitter';

interface RuleSyntax {
  line: number;
  kind: 'namespace' | 'new' | 'delete' | 'binding';
  value?: number;
}

export function ruleSyntax(nodes: Iterable<Node>, enabled: Record<RuleId, boolean>, language: Language): RuleSyntax[] {
  const cpp = language === 'cpp' && enabled['cpp-style'];
  const glsl = language === 'glsl' && enabled['glsl-duplicate-binding'];
  const facts: RuleSyntax[] = [];
  if (!cpp && !glsl) return facts;
  for (const node of nodes) {
    const line = node.startPosition.row + 1;
    if (cpp && node.type === 'using_declaration' && node.children.some(({ type }) => type === 'namespace')) {
      facts.push({ line, kind: 'namespace' });
    } else if (cpp && node.type === 'new_expression' && !node.childForFieldName('placement')) {
      facts.push({ line, kind: 'new' });
    } else if (cpp && node.type === 'delete_expression') {
      facts.push({ line, kind: 'delete' });
    } else if (glsl && node.type === 'qualifier' && node.parent?.type === 'layout_qualifiers' &&
      node.firstNamedChild?.text === 'binding' && node.lastNamedChild?.type === 'number_literal') {
      const literal = node.lastNamedChild.text.replace(/[uU]$/, '');
      if (/^(?:0[xX][\da-fA-F]+|\d+)$/.test(literal)) {
        const value = /^0[0-7]+$/.test(literal) ? Number.parseInt(literal, 8) : Number(literal);
        facts.push({ line, kind: 'binding', value });
      }
    }
  }
  return facts;
}

export function analyzeBuiltinRules(
  ast: Pick<FileAst, 'path' | 'symbols'> & { syntax?: RuleSyntax[] }, lines: string[], language: Language,
  enabledRules: Record<RuleId, boolean>, nestingDepths?: ReadonlyMap<AstSymbol, { depth: number; line: number }>,
): Diagnostic[] {
  const diagnostics = new Map<string, Diagnostic>();
  function add(ruleId: RuleId, line: number, message: string, messageZh: string, severity: Diagnostic['severity'] = 'info') {
    if (!enabledRules[ruleId] || line > lines.length) return;
    const id = `${ast.path}:${line}:${ruleId}:${message}`;
    diagnostics.set(id, { id, source: 'builtin', ruleId, filePath: ast.path, line, severity, message, messageZh });
  }

  const boolean = language === 'cpp' || language === 'glsl' ? /^(?:(?:const|volatile|in|out|inout)\s+)*bool(?:\s+(?:const|volatile))*$/
    : language === 'python' ? /^bool$/ : /^boolean$/;
  function visit(symbol: AstSymbol) {
    symbol.children?.forEach(visit);
    if (symbol.kind !== 'function' && symbol.kind !== 'method') return;
    const { bodyStartLine, bodyEndLine, startLine, params } = symbol;
    const length = bodyEndLine === undefined || bodyStartLine === undefined ? 0 : bodyEndLine - bodyStartLine + 1;
    if (length > 80) add('long-function', startLine, `Function body spans ${length} lines`, `函数体共 ${length} 行`);
    const count = params?.length ?? 0;
    if (count > 5) add('many-params', startLine, `${count} parameters`, `${count} 个参数`);
    const max = nestingDepths?.get(symbol);
    if (max && max.depth > 4) add('deep-nesting', max.line, `Control flow nested ${max.depth} levels`, `控制流嵌套 ${max.depth} 层`, 'warning');
    const flags = params?.filter(({ type }) => type && boolean.test(type));
    if (flags?.length) add('bool-flag-param', startLine,
      `Boolean parameter${flags.length === 1 ? '' : 's'}: ${flags.map(({ name }) => name || 'unnamed').join(', ')}`,
      `布尔参数：${flags.map(({ name }) => name || '未命名').join('、')}`);
  }
  ast.symbols.forEach(visit);

  const bindings = new Set<number>();
  const header = /\.(?:h|hpp|hxx|hh)$/i.test(ast.path);
  for (const { line, kind, value } of ast.syntax ?? []) {
    if (kind === 'binding' && value !== undefined) {
      if (bindings.has(value)) add('glsl-duplicate-binding', line, `Duplicate binding ${value}`, `重复绑定 ${value}`, 'warning');
      bindings.add(value);
    } else if (kind === 'namespace' && header) add('cpp-style', line, 'Using namespace in a header', '在头文件中使用 using namespace', 'warning');
    else if (kind === 'new' || kind === 'delete') add('cpp-style', line, `Bare ${kind}`, `直接使用 ${kind}`, 'warning');
  }
  return [...diagnostics.values()].sort((a, b) => a.line - b.line || a.id.localeCompare(b.id));
}
