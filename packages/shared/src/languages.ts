export type Language = 'cpp' | 'glsl' | 'typescript' | 'tsx' | 'javascript' | 'python' | 'plain';

const languagesByExtension: ReadonlyMap<string, Language> = new Map([
  ['.cpp', 'cpp'], ['.cc', 'cpp'], ['.cxx', 'cpp'], ['.hpp', 'cpp'], ['.hxx', 'cpp'],
  ['.hh', 'cpp'], ['.h', 'cpp'], ['.inl', 'cpp'], ['.tpp', 'cpp'], ['.cu', 'cpp'],
  ['.glsl', 'glsl'], ['.vert', 'glsl'], ['.frag', 'glsl'], ['.comp', 'glsl'],
  ['.geom', 'glsl'], ['.tesc', 'glsl'], ['.tese', 'glsl'],
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'], ['.tsx', 'tsx'],
  ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'], ['.jsx', 'javascript'],
  ['.py', 'python'], ['.pyi', 'python'],
]);

export function languageForPath(filePath: string): Language {
  const name = filePath.split(/[/\\]/).at(-1) ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? languagesByExtension.get(name.slice(dot).toLowerCase()) ?? 'plain' : 'plain';
}
