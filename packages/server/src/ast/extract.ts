import { createHash } from 'node:crypto';
import type {
  AstSymbol, FileAst, FoldRange, Language, SelectionStatement, SliceResponse, SymbolKind, SymbolParam, SyntacticOccurrence,
} from '@codescope/shared';
import type { Node, Tree } from 'web-tree-sitter';
import { analyzeBuiltinRules, ruleSyntax } from './rules.js';
import type { RuleId, SymbolMatch } from '@codescope/shared';

const start = (node: Node) => node.startPosition.row + 1;
const end = (node: Node) => Math.max(start(node), node.endPosition.row + Number(node.endPosition.column > 0));
const field = (node: Node, name: string) => node.childForFieldName(name);
const range = (node: Node) => ({ startLine: start(node), endLine: end(node) });
const overlaps = (node: Node, first: number, last: number) => start(node) <= last && end(node) >= first;
const contains = (node: Node, first: number, last: number) => start(node) <= first && end(node) >= last;
const before = (node: Node, body: Node) => node.text.slice(0, body.startIndex - node.startIndex).trimEnd();
const isComment = (node: Node) => node.type === 'comment';
const isFunction = (kind: SymbolKind) => kind === 'function' || kind === 'method';
const isClass = (kind: SymbolKind) => kind === 'class' || kind === 'struct' || kind === 'interface';
export const isTypeKind = (kind: SymbolKind) => isClass(kind) || kind === 'enum' || kind === 'alias';

function declarationText(node: Node): string {
  return node.nextSibling?.type === ';' ? `${node.text};` : node.text;
}

const typeKinds = new Map<string, SymbolKind>([
  ['namespace_definition', 'namespace'], ['internal_module', 'namespace'],
  ['class_specifier', 'class'], ['class_declaration', 'class'], ['abstract_class_declaration', 'class'],
  ['class_definition', 'class'], ['struct_specifier', 'struct'], ['union_specifier', 'struct'],
  ['enum_specifier', 'enum'], ['enum_declaration', 'enum'], ['interface_declaration', 'interface'],
]);
const functionNodes = new Set([
  'function_definition', 'function_declaration', 'generator_function_declaration', 'function_signature',
  'method_definition', 'method_signature', 'abstract_method_signature',
]);
const nestedFunctions = new Set([...functionNodes, 'arrow_function', 'function_expression', 'lambda_expression', 'lambda']);
const memberNodes = new Set(['field_declaration', 'field_definition', 'public_field_definition', 'property_signature']);
const containers = new Set([
  'program', 'module', 'translation_unit', 'declaration_list', 'field_declaration_list', 'class_body',
  'interface_body', 'compound_statement', 'statement_block', 'block', 'switch_body',
]);
const controlNodes = new Set([
  'if_statement', 'elif_clause', 'else_clause', 'for_statement', 'for_range_loop', 'for_in_statement',
  'while_statement', 'do_statement', 'switch_statement', 'switch_case', 'switch_default', 'case_statement',
  'try_statement', 'catch_clause', 'except_clause', 'finally_clause', 'with_statement', 'match_statement', 'case_clause',
]);
const headerNodes = new Set(['preproc_include', 'import_statement', 'import_from_statement', 'future_import_statement']);

function* walk(root: Node, descend: (node: Node) => boolean = () => true, tokens = false): Generator<Node> {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    if (descend(node)) {
      const children = tokens ? node.children : node.namedChildren;
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]!);
    }
  }
}

const nestingControls = new Set([
  'if_statement', 'for_statement', 'for_range_loop', 'for_in_statement', 'while_statement', 'do_statement',
  'switch_statement', 'try_statement', 'with_statement', 'match_statement',
]);

function deepestControl(body: Node) {
  let max: { depth: number; line: number } | undefined;
  const stack = [{ node: body, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (nestedFunctions.has(node.type) || typeKinds.has(node.type)) continue;
    const level = depth + Number(nestingControls.has(node.type) &&
      !(node.type === 'if_statement' && node.parent?.type === 'else_clause'));
    if (level > (max?.depth ?? 0)) max = { depth: level, line: start(node) };
    const children = node.namedChildren;
    for (let index = children.length - 1; index >= 0; index--) stack.push({ node: children[index]!, depth: level });
  }
  return max;
}

export function extractDiagnostics(path: string, language: Language, tree: Tree, lines: string[], rules: Record<RuleId, boolean>) {
  const { entries } = declarations(tree.rootNode, language);
  const symbols = entries.filter(({ parent }) => !parent).map(({ symbol }) => symbol);
  const depths = new Map<AstSymbol, { depth: number; line: number }>();
  if (rules['deep-nesting']) for (const { body, symbol } of entries) {
    if (!body || !isFunction(symbol.kind)) continue;
    const max = deepestControl(body);
    if (max) depths.set(symbol, max);
  }
  return analyzeBuiltinRules({ path, symbols, syntax: ruleSyntax(walk(tree.rootNode), rules, language) }, lines, language, rules, depths);
}

export interface IndexedSymbol extends Omit<SymbolMatch, 'filePath' | 'confidence' | 'snippet'> {
  calls: string[];
  types: string[];
  valueType?: string;
  owner?: string;
  bindings?: ValueBinding[];
  members?: MemberReference[];
  definition?: boolean;
  bodyRange?: [start: number, end: number];
  declarationPrefix?: string;
}

interface ValueBinding extends SymbolParam {
  line: number;
  endLine: number;
  parameter?: boolean;
  used?: boolean;
}

interface MemberReference { name: string; receiverType?: string }

export interface IndexFacts {
  symbols: IndexedSymbol[];
  imports: string[];
  bindings: ValueBinding[];
}

export function extractIndexFacts(language: Language, tree: Tree): IndexFacts {
  const { entries, includes } = declarations(tree.rootNode, language);
  const imports = new Set<string>();
  for (const header of includes) {
    const include = /^\s*#\s*include\s*["<]([^">]+)[">]/.exec(header);
    if (include) imports.add(include[1]!);
  }
  if (language === 'python') for (const node of walk(tree.rootNode)) {
    if (node.type !== 'import_statement' && node.type !== 'import_from_statement') continue;
    const module = field(node, 'module_name')?.text;
    if (module && !/^\.+$/.test(module)) imports.add(module);
    for (const name of node.childrenForFieldName('name')) {
      const target = field(name, 'name')?.text ?? name.text;
      if (target !== '*') imports.add(module ? `${module}${module.endsWith('.') ? '' : '.'}${target}` : target);
    }
  }
  if (language === 'typescript' || language === 'tsx' || language === 'javascript') for (const node of walk(tree.rootNode)) {
    const source = node.type === 'import_statement' || node.type === 'export_statement' ? field(node, 'source') :
      node.type === 'call_expression' && ['require', 'import'].includes(field(node, 'function')?.text ?? '')
        ? field(node, 'arguments')?.firstNamedChild : undefined;
    if (source?.type === 'string') imports.add(source.text.slice(1, -1));
  }

  const cStyle = language === 'cpp' || language === 'glsl';
  const symbols = entries.map((entry): IndexedSymbol => {
    const { symbol, source, body, prefix = '' } = entry;
    const { name, kind, startLine, endLine, signature, valueType } = symbol;
    const callable = isFunction(kind);
    const scope = owner(entry);
    const bindings = callable ? symbol.params?.filter(({ name }) => name).map((param): ValueBinding =>
      ({ ...param, line: startLine, endLine, parameter: true })) ?? [] : undefined;
    const members = new Map<string, MemberReference>();
    const calls = new Set<string>();
    const types = new Set(valueType ? typeNames(valueType) : []);
    const identifiers = new Set<string>();
    if (callable || isTypeKind(kind)) for (const node of walk(source, (node) => node.id === source.id ||
      (callable || !codeBlocks.has(node.type) || node.type === 'block' && node.parent?.type === 'class_definition') &&
        (!nestedFunctions.has(node.type) || !callable ||
        !body || node.startIndex <= body.startIndex) && (!typeKinds.has(node.type) || !field(node, 'body') ||
        field(node, 'name')?.text === name))) {
      for (const type of referencedTypes(node, language)) types.add(type);
      if (!body || !bindings || node.startIndex < body.startIndex) continue;
      const call = callTarget(node, language);
      if (call) {
        calls.add(call.name);
        if (node.type === 'new_expression' || language === 'python') types.add(call.name);
      }
      if (node.type === 'identifier') identifiers.add(node.text);
      for (const binding of valueDeclarations(node, cStyle)) bindings.push(binding);
      if (memberExpressions.has(node.type) || node.type === 'qualified_identifier') {
        const receiver = field(node, 'argument') ?? field(node, 'object') ?? field(node, 'scope');
        const id = nameLeaf(node);
        if (!receiver || id.id === node.id) continue;
        const value = bindingAt(bindings, receiver.text, start(node));
        const receiverType = ['this', 'self'].includes(receiver.text) ? scope : value?.type ??
          (node.type === 'qualified_identifier' ? receiver.text : undefined);
        members.set(`${id.text}\0${receiverType ?? ''}`, { name: id.text, receiverType });
        if (node.type === 'qualified_identifier' || kind === 'method' && receiverType === scope) {
          for (const type of typeNames(receiverType ?? '')) types.add(type);
        }
      }
    }
    if (bindings) {
      for (const binding of bindings) binding.used = identifiers.has(binding.name);
      if (kind === 'method' && scope) {
        const bound = new Set(bindings.map(({ name }) => name));
        for (const id of identifiers) if (!bound.has(id)) members.set(`${id}\0${scope}`, { name: id, receiverType: scope });
      }
    }
    types.delete(name);
    const endIndex = source.nextSibling?.type === ';' ? source.nextSibling.endIndex : source.endIndex;
    const short = callable && body && end(body) - start(body) < 20 && endIndex - source.startIndex + prefix.length <= 10_240;
    return { name, kind, signature, startLine, endLine, valueType, owner: scope || undefined, bindings,
      calls: [...calls], types: [...types], ...(members.size && { members: [...members.values()] }),
      ...(body && (callable || isTypeKind(kind)) && { definition: true }),
      ...(short && { bodyRange: [source.startIndex, endIndex], declarationPrefix: prefix || undefined }) };
  });
  const bindings: ValueBinding[] = [];
  for (const node of walk(tree.rootNode, (node) => !nestedFunctions.has(node.type) &&
    (!typeKinds.has(node.type) || typeKinds.get(node.type) === 'namespace'))) bindings.push(...valueDeclarations(node, cStyle));
  return { symbols, imports: [...imports], bindings };
}

const codeBlocks = new Set(['compound_statement', 'statement_block', 'block', 'lambda', 'lambda_expression']);
const memberExpressions = new Set(['member_expression', 'field_expression', 'attribute']);

export function typeNames(type: string): string[] {
  return [...type.matchAll(/\b[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*)*/g)].map(([name]) => name.split(/::|\./).at(-1)!);
}

function referencedTypes(node: Node, language: Language): string[] {
  if (node.type === 'type_identifier') return [node.text];
  if (node.type === 'extends_clause') return node.namedChildren.map((base) => nameLeaf(base).text);
  if (node.type === 'class_definition') return (field(node, 'superclasses')?.namedChildren ?? [])
    .filter(({ type }) => type !== 'keyword_argument').flatMap((base) => typeNames(base.text));
  if (language === 'python' && node.type === 'type') return typeNames(node.text);
  return [];
}

export function bindingAt(bindings: readonly ValueBinding[], name: string, line: number) {
  return bindings.findLast((item) => item.name === name && item.line <= line && line <= item.endLine);
}

function declaratorName(node: Node): Node {
  const inner = field(node, 'declarator') ?? (node.type === 'reference_declarator' || node.type === 'parenthesized_declarator'
    ? node.firstNamedChild : null);
  return inner ? declaratorName(inner) : node;
}

function functionDeclarator(node: Node): Node | undefined {
  if (node.type === 'function_declarator') {
    const name = field(node, 'declarator');
    // A parenthesized pointer or reference binds to the name before the parameter list does.
    if (name?.type !== 'parenthesized_declarator' || !name.firstNamedChild?.type.match(/^(pointer|reference)_declarator$/)) {
      return node;
    }
  }
  const inner = field(node, 'declarator');
  return inner ? functionDeclarator(inner) : undefined;
}

function nameLeaf(node: Node): Node {
  const next = field(node, 'property') ?? field(node, 'field') ?? field(node, 'attribute') ?? field(node, 'name');
  return next && node.type !== 'destructor_name' && node.type !== 'operator_name' ? nameLeaf(next) : node;
}

function valueType(node: Node, declarator?: Node, id?: Node): string | undefined {
  const type = field(node, 'type');
  if (!type) return;
  if (!declarator || !id) return type.text.replace(/^:\s*/, '');
  const first = node.childForFieldName('declarator')!;
  const qualifiers = node.namedChildren.filter((child) => child.startIndex < first.startIndex &&
    (child.id === type.id || child.type === 'type_qualifier'));
  const prefix = qualifiers.length ? node.text.slice(qualifiers[0]!.startIndex - node.startIndex,
    qualifiers.at(-1)!.endIndex - node.startIndex) : type.text;
  const declaratorType = (before(declarator, id) + declarator.text.slice(id.endIndex - declarator.startIndex)).trim();
  const space = before(node, first).length < first.startIndex - node.startIndex;
  return `${prefix}${declaratorType ? `${space ? ' ' : ''}${declaratorType}` : ''}`;
}

function valueDeclarations(node: Node, cStyle: boolean): ValueBinding[] {
  const types = cStyle ? ['declaration', 'for_range_loop'] : ['variable_declarator', 'assignment'];
  if (!types.includes(node.type) || !field(node, 'type')) return [];
  let scope = node.parent;
  while (scope?.parent && !containers.has(scope.type) && !controlNodes.has(scope.type)) scope = scope.parent;
  const declarators = cStyle ? node.childrenForFieldName('declarator') : [];
  const values = declarators.length ? declarators.filter((decl) => !functionDeclarator(decl)).map((decl) => {
    const declarator = decl.type === 'init_declarator' ? field(decl, 'declarator')! : decl;
    const id = declaratorName(declarator);
    return { id, type: valueType(node, declarator, id) };
  }) : [{ id: field(node, 'name') ?? field(node, 'left'), type: valueType(node) }];
  return values.flatMap(({ id, type }) => id?.type === 'identifier' && type
    ? [{ name: id.text, type, line: start(id), endLine: end(scope ?? node) }] : []);
}

function parameters(node: Node, cStyle: boolean): SymbolParam[] | undefined {
  const list = field(node, 'parameters');
  const single = field(node, 'parameter');
  return (list?.namedChildren ?? (single ? [single] : undefined))?.filter((param) =>
    !isComment(param) && !['positional_separator', 'keyword_separator'].includes(param.type) &&
    !(cStyle && param.text === 'void')).map((param) => {
    const type = field(param, 'type');
    const declarator = field(param, 'declarator');
    const name = field(param, 'name') ?? field(param, 'pattern') ?? field(param, 'left') ??
      (declarator ? declaratorName(declarator) : null) ??
      (param.type === 'typed_parameter' ? param.firstNamedChild : null);
    if (cStyle && type) return { name: name?.text ?? '', type: valueType(param, declarator ?? undefined, name ?? undefined) };
    return { name: (name ?? param).text, ...(type && { type: type.text.replace(/^:\s*/, '') }) };
  });
}

interface Declaration {
  symbol: AstSymbol;
  source: Node;
  body?: Node | null;
  parent?: Declaration;
  qualifier?: string;
  prefix?: string;
}

function declarations(root: Node, language: Language) {
  const entries: Declaration[] = [];
  const definitions: Array<{ names: string[]; source: Node }> = [];
  const includes: string[] = [];
  const cStyle = language === 'cpp' || language === 'glsl';

  function add(source: Node, name: Node, kind: SymbolKind, parent?: Declaration, body?: Node | null, params?: Node) {
    const signature = body ? before(source, body) : declarationText(source);
    const scope = parent ? [owner(parent), parent.symbol.name].filter(Boolean).join('::') : '';
    const symbol: AstSymbol = {
      name: name.text, kind, signature, signatureHash: signatureHash(signature, scope),
      bodyHash: symbolHash(body?.text ?? signature), ...range(source),
      ...(body && { bodyStartLine: start(body), bodyEndLine: end(body) }),
      ...(params && { params: parameters(params, cStyle) }),
    };
    const entry: Declaration = { symbol, source, body, parent };
    entries.push(entry);
    if (parent) (parent.symbol.children ??= []).push(symbol);
    return entry;
  }

  function visit(node: Node, parent?: Declaration, source = node): void {
    const type = node.type;
    if (!parent && headerNodes.has(type)) {
      includes.push(node.text.trim());
      return;
    }
    const wrapped = field(node, 'definition') ?? (['export_statement', 'template_declaration', 'ambient_declaration'].includes(type)
      ? field(node, 'declaration') ?? node.lastNamedChild : null);
    if (wrapped) {
      visit(wrapped, parent, source);
      return;
    }
    const body = field(node, 'body');
    const name = field(node, 'name');
    const kind = typeKinds.get(type);
    if (kind) {
      const entry = name ? add(source, name, kind, parent, body) : parent;
      if (name && body && (isClass(kind) || kind === 'enum')) {
        definitions.push({ names: [name.text], source });
      }
      if (body && entry && kind !== 'enum') visit(body, entry);
      return;
    }
    const declarators = cStyle ? node.childrenForFieldName('declarator') : [];
    const method = parent && isClass(parent.symbol.kind);
    if (functionNodes.has(type) && !cStyle && name) {
      const entry = add(source, name, method || type.includes('method') ? 'method' : 'function', parent, body, node);
      if (body) visit(body, entry);
      return;
    }
    if (cStyle && (functionNodes.has(type) || type === 'declaration' || type === 'field_declaration')) {
      const storage = language === 'glsl' ? node.children.find((child) => child.type === 'uniform' || child.type === 'buffer') : undefined;
      const layout = language === 'glsl' && node.namedChildren.some((child) => child.type === 'layout_specification');
      const block = storage && node.namedChildren.find((child) => child.type === 'field_declaration_list');
      if (block) {
        const blockName = block.previousNamedSibling;
        const instance = block.nextNamedSibling;
        if (blockName) {
          const entry = add(source, blockName, storage.type as 'uniform' | 'buffer', parent, block);
          visit(block, entry);
          definitions.push({ names: [blockName.text, ...(instance ? [declaratorName(instance).text] :
            entry.symbol.children?.map((child) => child.name) ?? [])], source });
        }
        return;
      }
      const declaredType = field(node, 'type');
      if (declaredType && field(declaredType, 'body') && typeKinds.has(declaredType.type)) visit(declaredType, parent, source);
      const names = [];
      for (const declarator of declarators) {
        const fn = functionDeclarator(declarator);
        const id = declaratorName(fn ?? declarator);
        if (fn) {
          const entry = add(source, nameLeaf(id), method ? 'method' : 'function', parent, body, fn);
          const scope = field(id, 'scope');
          if (scope) entry.qualifier = id.text.slice(0, nameLeaf(id).startIndex - id.startIndex).trimEnd().replace(/::$/, '');
        } else if (storage || method || parent?.symbol.kind === 'uniform' || parent?.symbol.kind === 'buffer') {
          const entry = add(source, id, storage ? storage.type as 'uniform' | 'buffer' : 'field', parent);
          entry.symbol.valueType = valueType(node, declarator, id);
        }
        names.push(id.text);
      }
      if (storage || layout) definitions.push({ names, source });
      return;
    }
    if (memberNodes.has(type)) {
      const property = name ?? field(node, 'property');
      const value = field(node, 'value');
      if (property && method && value && ['arrow_function', 'function_expression'].includes(value.type)) {
        const implementation = field(value, 'body');
        const entry = add(source, property, 'method', parent, implementation, value);
        if (implementation) visit(implementation, entry);
      } else if (property) add(source, property, 'field', parent).symbol.valueType = valueType(node);
      return;
    }
    if (language === 'python' && type === 'expression_statement' && node.firstNamedChild?.type === 'assignment') {
      const assignment = node.firstNamedChild;
      const id = field(assignment, 'left');
      const declaredType = valueType(assignment);
      if (id && declaredType) {
        if (method && id.type === 'identifier') add(assignment, id, 'field', parent).symbol.valueType = declaredType;
        const receiver = field(id, 'object');
        if (parent?.symbol.kind === 'method' && parent.parent && receiver?.text === parent.symbol.params?.[0]?.name) {
          add(assignment, nameLeaf(id), 'field', parent.parent).symbol.valueType = declaredType;
        }
      }
      return;
    }
    if (type === 'lexical_declaration' || type === 'variable_declaration') {
      const variables = node.namedChildren.filter((child) => child.type === 'variable_declarator');
      for (const variable of variables) {
        const id = field(variable, 'name');
        const value = field(variable, 'value');
        if (id?.type === 'identifier' && value && ['arrow_function', 'function_expression', 'generator_function'].includes(value.type)) {
          const prefix = variables.length > 1 ? before(source, variables[0]!) + ' ' : '';
          const implementation = field(value, 'body');
          const entry = add(prefix ? variable : source, id, 'function', parent, implementation, value);
          entry.prefix = prefix;
          entry.symbol.signature = prefix + entry.symbol.signature;
          if (prefix) entry.symbol.signatureHash = signatureHash(entry.symbol.signature, owner(entry));
          if (implementation) visit(implementation, entry);
        }
      }
      return;
    }
    if (['type_definition', 'alias_declaration', 'type_alias_declaration'].includes(type)) {
      const names = name ? [name.text] : declarators.map((declarator) => declaratorName(declarator).text);
      definitions.push({ names, source });
      const declaredType = field(node, 'type');
      const typeKind = declaredType && typeKinds.get(declaredType.type);
      const typeBody = declaredType && field(declaredType, 'body');
      if (declaredType && typeKind && typeBody) {
        const id = field(declaredType, 'name') ?? declarators[0];
        if (id) {
          const entry = add(source, declaratorName(id), typeKind, parent, typeBody);
          if (typeKind !== 'enum') visit(typeBody, entry);
          names.push(entry.symbol.name);
        }
      }
      for (const id of name ? [name] : declarators.map(declaratorName)) {
        if (typeBody && id.text === (field(declaredType!, 'name') ?? declarators[0])?.text) continue;
        add(source, id, 'alias', parent).symbol.valueType = valueType(node) ?? field(node, 'value')?.text;
      }
      return;
    }
    if (containers.has(type) || type === 'linkage_specification' || type.startsWith('preproc_if') ||
        type === 'preproc_else' || type === 'preproc_elif') {
      for (const child of node.namedChildren) visit(child, parent);
    }
  }

  visit(root);
  const namespaces = new Set(entries.filter(({ symbol }) => symbol.kind === 'namespace').map(({ symbol }) => symbol.name));
  for (const entry of entries) {
    const qualifier = entry.qualifier?.split('::').at(-1);
    if (qualifier && !namespaces.has(qualifier)) entry.symbol.kind = 'method';
  }
  return { entries, definitions, includes };
}

const symbolHash = (text: string) => createHash('sha256').update(text).digest('hex');
const signatureHash = (signature: string, scope = '') => symbolHash(`${scope}\0${signature}`).slice(0, 16);

const identifierNodes = new Set([
  'identifier', 'field_identifier', 'type_identifier', 'namespace_identifier', 'property_identifier',
  'private_property_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern',
]);
const declarationNodes = new Set([
  ...typeKinds.keys(), ...functionNodes, ...memberNodes, 'function_expression', 'generator_function',
  'variable_declarator', 'type_alias_declaration', 'type_parameter', 'enumerator', 'enum_assignment', 'alias_declaration',
]);
const declaratorNodes = new Set([
  'declaration', 'field_declaration', 'function_definition', 'parameter_declaration', 'optional_parameter_declaration',
  'variadic_parameter_declaration', 'type_definition', 'for_range_loop',
]);
const parameterNodes = new Set(['parameters', 'formal_parameters', 'lambda_parameters']);
const assignmentNodes = new Set([
  'assignment_expression', 'augmented_assignment_expression', 'assignment', 'augmented_assignment', 'update_expression', 'named_expression',
]);
const elaboratedTypes = new Set(['class_specifier', 'struct_specifier', 'union_specifier', 'enum_specifier']);
const patternNodes = new Set([
  'array_pattern', 'object_pattern', 'tuple_pattern', 'list_pattern', 'pattern_list', 'tuple', 'list',
  'rest_pattern', 'list_splat_pattern', 'dictionary_splat_pattern', 'parenthesized_expression',
]);

function extractIdentifiers(tree: Tree): FileAst['identifiers'] {
  const result: FileAst['identifiers'] = Object.create(null);
  const roles = new Map<number, SyntacticOccurrence['role']>();
  function mark(node: Node | null, role: 'decl' | 'write') {
    if (!node) return;
    const { type } = node;
    if (identifierNodes.has(type)) roles.set(node.id, role);
    else if (patternNodes.has(type)) node.namedChildren.forEach((child) => mark(child, role));
    else if (type === 'pair_pattern') mark(field(node, 'value'), role);
    else if (['assignment_pattern', 'object_assignment_pattern', 'default_parameter', 'typed_default_parameter'].includes(type)) {
      mark(field(node, 'left') ?? field(node, 'name'), role);
    } else if (type === 'typed_parameter') mark(node.firstNamedChild, role);
    else if (role === 'write' && ['member_expression', 'field_expression', 'attribute', 'qualified_identifier'].includes(type)) {
      mark(nameLeaf(node), role);
    }
  }
  for (const node of walk(tree.rootNode)) {
    const { type } = node;
    if (declarationNodes.has(type) && !(elaboratedTypes.has(type) && !field(node, 'body') &&
      node.parent && field(node.parent, 'type')?.id === node.id)) {
      mark(field(node, 'name') ?? field(node, 'property'), 'decl');
    }
    if (declaratorNodes.has(type)) {
      for (const declarator of node.childrenForFieldName('declarator')) mark(nameLeaf(declaratorName(declarator)), 'decl');
    }
    if (parameterNodes.has(type)) node.namedChildren.forEach((child) => mark(child, 'decl'));
    if (['required_parameter', 'optional_parameter', 'arrow_function', 'catch_clause'].includes(type)) {
      mark(field(node, 'pattern') ?? field(node, 'parameter'), 'decl');
    }
    if (assignmentNodes.has(type)) mark(field(node, 'left') ?? field(node, 'argument') ?? field(node, 'name'),
      type === 'assignment' && field(node, 'type') ? 'decl' : 'write');
    if (!identifierNodes.has(type)) continue;
    const name = node.text;
    (result[name] ??= []).push({
      line: start(node), startCol: node.startPosition.column, endCol: node.endPosition.column, role: roles.get(node.id) ?? 'read',
    });
  }
  return result;
}

export function extractFileAst(path: string, language: Language, tree: Tree, contentHash: string): FileAst {
  const { entries, includes } = declarations(tree.rootNode, language);
  const folds: FoldRange[] = [];
  const seen = new Set<number>();
  function fold(body: Node, kind: FoldRange['kind'], params = 0) {
    const { startLine, endLine } = range(body);
    if (endLine - startLine < 2 || seen.has(body.id)) return;
    seen.add(body.id);
    folds.push({ startLine, endLine, kind, ...(params ? { paramCount: params } : {}), label: `${endLine - startLine + 1}L${params ? ` · ${params} params` : ''}` });
  }
  for (const { symbol, body } of entries) {
    if (body) fold(body, isFunction(symbol.kind) ? 'function' : symbol.kind === 'namespace' ? 'block' : 'type', symbol.params?.length);
  }
  const brackets: NonNullable<FileAst['brackets']> = {};
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}', '${': '}' };
  const stack: Array<{ close: string; line: number; column: number }> = [];
  for (const node of walk(tree.rootNode, undefined, true)) {
    if (['compound_statement', 'statement_block', 'block', 'switch_body'].includes(node.type)) fold(node, 'block');
    if (node.isNamed || node.isMissing) continue;
    const column = node.startPosition.column;
    if (Object.hasOwn(pairs, node.type)) stack.push({ close: pairs[node.type]!, line: start(node), column: column + Number(node.type === '${') });
    else if (stack.at(-1)?.close === node.type) {
      const open = stack.pop()!;
      const level = stack.length % 4;
      (brackets[open.line] ??= []).push([open.column, level]);
      (brackets[start(node)] ??= []).push([column, level]);
    }
  }
  return {
    path, language, contentHash, symbols: entries.filter(({ parent }) => !parent).map(({ symbol }) => symbol),
    folds: folds.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine), includes,
    identifiers: extractIdentifiers(tree), brackets,
  };
}

export function extractCommentLines(tree: Tree, lines: string[]): number[] {
  const coverage = new Map<number, number>();
  for (const node of walk(tree.rootNode)) {
    if (!isComment(node)) continue;
    for (let line = start(node); line <= end(node); line++) {
      const text = lines[line - 1]!;
      const from = line === start(node) ? node.startPosition.column : 0;
      const to = line === node.endPosition.row + 1 ? node.endPosition.column : text.length;
      coverage.set(line, (coverage.get(line) ?? 0) + text.slice(from, to).replace(/\s/g, '').length);
    }
  }
  return [...coverage].filter(([line, length]) => lines[line - 1]!.replace(/\s/g, '').length === length)
    .map(([line]) => line);
}

function selectionStatements(container: Node, first: number, last: number): SelectionStatement[] {
  const statements = container.namedChildren.filter((node) => !isComment(node) && overlaps(node, first, last));
  if (statements.length === 1) {
    const statement = statements[0]!;
    let body: Node | undefined = containers.has(statement.type) ? statement : undefined;
    if (!body && contains(statement, first, last)) {
      for (const node of walk(statement, (node) => contains(node, first, last) &&
          (node.id === statement.id || controlNodes.has(node.type) || ['else_clause', 'catch_clause'].includes(node.type)))) {
        if (containers.has(node.type) && contains(node, first, last)) {
          body = node;
          break;
        }
      }
    }
    if (body && contains(body, first, last) && (first > start(body) || !['statement_block', 'compound_statement'].includes(body.type))) {
      return selectionStatements(body, first, last);
    }
  }
  return statements.map((node) => ({ ...range(node), kind: node.type }));
}

const assignmentOps = new Set(['=', '+=', '-=', '*=', '/=', '%=', '|=', '&=', '^=', '<<=', '>>=', '++', '--']);
const cppCasts = new Set(['static_cast', 'dynamic_cast', 'reinterpret_cast', 'const_cast']);

function callTarget(node: Node, language: Language, first = start(node), last = end(node)) {
  if (!['call_expression', 'call', 'new_expression'].includes(node.type)) return;
  const target = field(node, 'function') ?? field(node, 'constructor');
  if (!target || !overlaps(target, first, last)) return;
  const id = nameLeaf(target);
  if (language === 'cpp' && target.type === 'template_function' && cppCasts.has(id.text)) return;
  if (/^(?:[\p{ID_Start}_$#][\p{ID_Continue}$]*|~\w+|operator\S+)$/u.test(id.text) || id.type === 'operator_name') {
    return { name: id.text, target: target.text };
  }
}

function selectionFacts(root: Node, language: Language, first: number, last: number) {
  const calls = new Map<string, Set<string>>();
  const assignments = new Set<string>();
  for (const node of walk(root, (node) => overlaps(node, first, last))) {
    if (!overlaps(node, first, last)) continue;
    const call = callTarget(node, language, first, last);
    if (call) {
      const names = calls.get(call.name) ?? new Set<string>();
      names.add(call.target);
      calls.set(call.name, names);
    }
    if (['assignment_expression', 'augmented_assignment_expression', 'assignment', 'augmented_assignment', 'update_expression'].includes(node.type)) {
      const target = field(node, 'left') ?? field(node, 'argument');
      const op = field(node, 'operator') ?? node.children.find((child) => !child.isNamed && assignmentOps.has(child.type));
      if (target && op && assignmentOps.has(op.text) &&
          Math.min(start(target), start(op)) <= last && Math.max(end(target), end(op)) >= first) {
        assignments.add(target.text);
      }
    }
  }
  return { calls, assignments: [...assignments] };
}

function owner(entry: Declaration): string {
  if (entry.qualifier) return entry.qualifier;
  return entry.parent ? [owner(entry.parent), entry.parent.symbol.name].filter(Boolean).join('::') : '';
}

function selectCallees(entries: Declaration[], calls: Map<string, Set<string>>, lines: string[], enclosing?: Declaration) {
  return [...calls].flatMap(([name, targets]) => {
    let matches = entries.filter((entry) => isFunction(entry.symbol.kind) && entry.symbol.name === name && entry !== enclosing);
    const qualified = matches.filter((entry) => targets.has(`${owner(entry)}::${name}`) ||
      targets.has(`${owner(entry).split('::').at(-1)}.${name}`) ||
      (enclosing && owner(enclosing) === owner(entry) && [...targets].some((target) => [name, `this.${name}`, `self.${name}`, `this->${name}`].includes(target))));
    if (qualified.length) matches = qualified;
    return matches.filter((entry) => entry.body || !matches.some((candidate) =>
      candidate.body && owner(candidate) === owner(entry) && candidate.symbol.signature === entry.symbol.signature.replace(/;$/, '')))
      .map(({ source, symbol, body, prefix = '' }) => {
        const comments = [];
        let previous = source;
        for (let comment = source.previousNamedSibling; comment && isComment(comment) && end(comment) >= start(previous) - 1 &&
          !lines[start(comment) - 1]?.slice(0, comment.startPosition.column).trim();
          comment = comment.previousNamedSibling) {
          comments.unshift(comment.text);
          previous = comment;
        }
        const code = body && end(source) - start(source) < 25 ? prefix + declarationText(source) : symbol.signature;
        return { name, code: [...comments, code].join('\n') };
      });
  });
}

function functionOutline(entry: Declaration, first: number, last: number) {
  const headers: Array<{ line: number; code: string }> = [];
  const locals: typeof headers = [];
  const body = entry.body!;
  for (const node of walk(body, (node) => start(node) <= last && !nestedFunctions.has(node.type) && !typeKinds.has(node.type))) {
    if (node.id === body.id || nestedFunctions.has(node.type) || typeKinds.has(node.type)) continue;
    if (controlNodes.has(node.type) && contains(node, first, last)) {
      const block = field(node, 'consequence') ?? field(node, 'body') ??
        node.namedChildren.find((child) => containers.has(child.type));
      if (block) headers.push({ line: start(node), code: before(node, block) });
    }
    if (end(node) < first && (['declaration', 'lexical_declaration', 'variable_declaration'].includes(node.type) ||
        node.type === 'expression_statement' && node.firstNamedChild?.type === 'assignment')) {
      locals.push({ line: start(node), code: node.text });
    }
  }
  return { headers, locals: locals.reverse() };
}

export const contextByteBudget = 10_240;

export function extractSelectionSlice(
  path: string, language: Language, tree: Tree | undefined, lines: string[], startLine: number, endLine: number,
): SliceResponse {
  const root = tree?.rootNode;
  const { entries, definitions, includes } = root ? declarations(root, language) : { entries: [], definitions: [], includes: [] };
  const enclosing = entries.findLast(({ source, symbol, body }) => body && isFunction(symbol.kind) && contains(source, startLine, endLine));
  const scope = entries.findLast(({ body }) => body && contains(body, startLine, endLine));
  const statements = root ? selectionStatements(scope?.body ?? root, startLine, endLine) : [];
  const { calls, assignments } = root ? selectionFacts(root, language, startLine, endLine) :
    { calls: new Map<string, Set<string>>(), assignments: [] };
  const expandedStartLine = Math.min(startLine, statements[0]?.startLine ?? startLine);
  const expandedEndLine = Math.max(endLine, statements.at(-1)?.endLine ?? endLine);
  const numbered = (first: number, last: number) => lines.slice(first - 1, last)
    .map((line, index) => `${first + index}| ${line}`).join('\n');

  const names = new Set<string>();
  if (root) {
    for (const node of walk(root, (node) => overlaps(node, expandedStartLine, expandedEndLine))) {
      if (node.type.endsWith('identifier') && overlaps(node, expandedStartLine, expandedEndLine)) names.add(node.text);
    }
  }
  const enclosingClass = entries.findLast((entry) => isClass(entry.symbol.kind) &&
    (contains(entry.source, startLine, endLine) || enclosing?.qualifier?.split('::').at(-1)?.replace(/<.*>$/, '') === entry.symbol.name));
  const types = new Set<string>(enclosingClass ? [declarationText(enclosingClass.source)] : []);
  for (const definition of definitions) {
    if (definition.names.some((name) => names.has(name))) types.add(declarationText(definition.source));
  }

  const heading = `# ${path}\nSelection ${startLine}–${endLine}`;
  const selectionHeading = `## Selected source (${expandedStartLine}–${expandedEndLine})`;
  let remaining = contextByteBudget - Buffer.byteLength(`${heading}\n\n${selectionHeading}\n`);
  const marker = '\n… selection truncated';
  let selectionWithLines = numbered(expandedStartLine, expandedEndLine);
  if (Buffer.byteLength(selectionWithLines) > remaining) {
    const clipped = Buffer.from(selectionWithLines).subarray(0, Math.max(0, remaining - Buffer.byteLength(marker) - 3)).toString();
    selectionWithLines = clipped.replace(/\uFFFD$/, '') + marker;
  }
  remaining -= Buffer.byteLength(selectionWithLines);
  function fit(title: string, items: string[], separator = '\n\n'): number[] {
    const chosen: number[] = [];
    const sectionLength = Buffer.byteLength(`\n\n${title}\n`);
    for (const [index, item] of items.entries()) {
      const size = Buffer.byteLength(item) + (chosen.length ? Buffer.byteLength(separator) : sectionLength);
      if (size > remaining) continue;
      remaining -= size;
      chosen.push(index);
    }
    return chosen;
  }
  const enclosingTitle = '## Enclosing function';
  const headersTitle = '## Headers';
  const typesTitle = '## Type definitions';
  const calleesTitle = '## Same-file callees';
  let enclosingContext: string | undefined;
  let outline: ReturnType<typeof functionOutline> | undefined;
  function fitDetails(details: Array<{ line: number; code: string }>) {
    return details.filter(({ line, code }) => {
      const size = Buffer.byteLength(`\n${line}| ${code}`);
      if (size > remaining) return false;
      remaining -= size;
      return true;
    });
  }
  if (enclosing) {
    const note = `Selected lines ${startLine}–${endLine}\n`;
    const full = end(enclosing.source) - start(enclosing.source) < 150
      ? note + numbered(start(enclosing.source), end(enclosing.source)) : undefined;
    if (full && fit(enclosingTitle, [full]).length) enclosingContext = full;
    else {
      const signature = note + enclosing.symbol.signature;
      if (fit(enclosingTitle, [signature]).length) {
        outline = functionOutline(enclosing, startLine, endLine);
        outline.headers = fitDetails(outline.headers);
        enclosingContext = signature;
      }
    }
  }
  let headerLines = 0;
  const headerCandidates = includes.filter((header) => {
    const count = header.split('\n').length;
    if (headerLines + count > 30) return false;
    headerLines += count;
    return true;
  });
  const headers = fit(headersTitle, headerCandidates, '\n').map((i) => headerCandidates[i]!);
  const typeCandidates = [...types];
  const typeDefinitions = fit(typesTitle, typeCandidates).map((i) => typeCandidates[i]!);
  const contextCalls = root && (expandedStartLine !== startLine || expandedEndLine !== endLine)
    ? selectionFacts(root, language, expandedStartLine, expandedEndLine).calls : calls;
  const calleeCandidates = selectCallees(entries, contextCalls, lines, enclosing);
  const callees = fit(calleesTitle, calleeCandidates.map(({ code }) => code)).map((i) => calleeCandidates[i]!);
  if (outline) {
    const details = [...outline.headers, ...fitDetails(outline.locals)].sort((a, b) => a.line - b.line);
    enclosingContext = [enclosingContext, ...details.map(({ line, code }) => `${line}| ${code}`)].join('\n');
  }
  const formattedText = [
    heading, headers.length && `${headersTitle}\n${headers.join('\n')}`,
    enclosingContext && `${enclosingTitle}\n${enclosingContext}`,
    typeDefinitions.length && `${typesTitle}\n${typeDefinitions.join('\n\n')}`,
    callees.length && `${calleesTitle}\n${callees.map(({ code }) => code).join('\n\n')}`,
    `${selectionHeading}\n${selectionWithLines}`,
  ].filter(Boolean).join('\n\n');

  return {
    skeleton: {
      path, startLine, endLine, lineCount: endLine - startLine + 1, enclosingSignature: enclosing?.symbol.signature,
      calls: [...calls.keys()], assignments, statements,
    },
    context: {
      path, language, startLine, endLine, expandedStartLine, expandedEndLine, headers, enclosingContext,
      typeDefinitions, callees, selectionWithLines, formattedText,
    },
  };
}
