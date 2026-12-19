// Assembly boundaries for C# sources, read from captured metadata only.
// No MSBuild evaluation, no Unity editor, no package restore.
//
// Layouts:
//   unity  - Assets/ + ProjectSettings/ProjectVersion.txt; .asmdef/.asmref
//            and Unity's predefined assemblies. Generated .csproj/.sln ignored.
//   dotnet - .csproj files; ProjectReference defines visibility (transitive).
//   loose  - neither; every file is in one assembly.
import path from 'node:path';

export const UNITY_VERSION_FILE = 'ProjectSettings/ProjectVersion.txt';
export const isProjectFile = file => /\.csproj$/i.test(file);
export const isAsmFile = file => /\.(?:asmdef|asmref)(?:\.meta)?$/i.test(file);
// Unity compiles only scripts under Assets/ and Packages/.
export const isUnitySource = file => file.startsWith('Assets/') || file.startsWith('Packages/');
export const isUnity = (metadata, sources) => metadata.has(UNITY_VERSION_FILE) && sources.some(isUnitySource);
export const isMetadataFile = file => isProjectFile(file) || isAsmFile(file) || file === UNITY_VERSION_FILE;

const text = bytes => bytes.toString('utf8').replace(/^﻿/, '');
const dirOf = file => { const d = path.posix.dirname(file); return d === '.' ? '' : d; };
const within = (file, dir) => dir === '' || file.startsWith(`${dir}/`);
const depth = dir => dir === '' ? 0 : dir.split('/').length;

export function projectScope(metadata, sources) {
  const files = [...metadata.keys()];
  if (isUnity(metadata, sources)) return unityScope(metadata, files, sources.filter(isUnitySource));
  const projects = files.filter(isProjectFile);
  if (projects.length) return dotnetScope(metadata, projects, sources);
  return finish('loose', [{ name: '(default)', file: null, references: [] }], new Map(sources.map(file => [file, '(default)'])), [], false);
}

function finish(layout, assemblies, assignment, diagnostics, transitive, reachable = () => true) {
  const byName = new Map(assemblies.map(a => [a.name, a]));
  const visible = new Map();
  for (const assembly of assemblies) {
    const seen = new Set([assembly.name]);
    const queue = [...assembly.references];
    while (queue.length) {
      const next = queue.shift();
      if (seen.has(next) || !byName.has(next)) continue;
      seen.add(next);
      if (transitive) queue.push(...byName.get(next).references);
    }
    visible.set(assembly.name, seen);
  }
  const counts = new Map();
  for (const name of assignment.values()) counts.set(name, (counts.get(name) || 0) + 1);
  return {
    layout,
    assemblyOf: file => assignment.get(file) ?? null,
    canSee: (fromAssembly, toAssembly) => fromAssembly === toAssembly || !!visible.get(fromAssembly)?.has(toAssembly),
    // Whether a reference the project files do not declare could still exist
    // (an incomplete reference list). Some never can: see unityScope.
    canReach: (fromAssembly, toAssembly) => fromAssembly === toAssembly || !!visible.get(fromAssembly)?.has(toAssembly) || reachable(fromAssembly, toAssembly),
    summary: {
      layout,
      assemblies: assemblies.filter(a => counts.has(a.name) || a.file).map(a => ({ name: a.name, file: a.file, references: [...a.references].sort(), files: counts.get(a.name) || 0 }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      diagnostics,
    },
  };
}

function unityScope(metadata, files, sources) {
  const diagnostics = [];
  const guidOf = new Map();
  for (const file of files.filter(f => /\.asmdef\.meta$/i.test(f))) {
    const guid = /^guid:\s*([0-9a-f]+)/mi.exec(text(metadata.get(file)))?.[1];
    if (guid) guidOf.set(guid.toLowerCase(), file.slice(0, -5));
  }
  const asmdefs = new Map(); // file -> { name, refs, autoReferenced, dir }
  for (const file of files.filter(f => /\.asmdef$/i.test(f))) {
    let json;
    try { json = JSON.parse(text(metadata.get(file))); } catch { diagnostics.push({ file, message: 'Invalid .asmdef JSON; its folder falls back to the predefined assembly.' }); continue; }
    if (typeof json?.name !== 'string' || !json.name) { diagnostics.push({ file, message: '.asmdef has no name.' }); continue; }
    asmdefs.set(file, { name: json.name, refs: Array.isArray(json.references) ? json.references.filter(r => typeof r === 'string') : [],
      autoReferenced: json.autoReferenced !== false, dir: dirOf(file),
      editorOnly: Array.isArray(json.includePlatforms) && json.includePlatforms.length === 1 && json.includePlatforms[0] === 'Editor' });
  }
  const seenNames = new Map();
  for (const [file, a] of asmdefs) {
    if (seenNames.has(a.name)) diagnostics.push({ file, message: `Duplicate assembly name ${a.name} (also ${seenNames.get(a.name)}); Unity refuses to compile duplicates.` });
    else seenNames.set(a.name, file);
  }
  const nameOfRef = ref => {
    const guid = /^GUID:([0-9a-f]+)$/i.exec(ref)?.[1];
    if (guid) { const target = guidOf.get(guid.toLowerCase()); return target && asmdefs.get(target)?.name || null; }
    return ref;
  };
  // .asmref folders join the referenced assembly.
  const roots = [...asmdefs.values()].map(a => ({ dir: a.dir, name: a.name }));
  for (const file of files.filter(f => /\.asmref$/i.test(f))) {
    let json;
    try { json = JSON.parse(text(metadata.get(file))); } catch { diagnostics.push({ file, message: 'Invalid .asmref JSON; ignored.' }); continue; }
    const name = typeof json?.reference === 'string' ? nameOfRef(json.reference) : null;
    if (name && roots.some(r => r.name === name)) roots.push({ dir: dirOf(file), name }); else diagnostics.push({ file, message: '.asmref target was not found among captured .asmdef files; ignored.' });
  }
  roots.sort((a, b) => depth(b.dir) - depth(a.dir));
  // Predefined runtime assemblies see auto-referenced runtime asmdefs; editor-only
  // asmdefs (includePlatforms: ["Editor"]) are visible to the editor assemblies only.
  const autoAll = [...asmdefs.values()].filter(a => a.autoReferenced);
  const autoReferenced = autoAll.filter(a => !a.editorOnly).map(a => a.name);
  const autoEditor = autoAll.map(a => a.name);
  const predefined = [
    { name: 'Assembly-CSharp-firstpass', file: null, references: [...autoReferenced] },
    { name: 'Assembly-CSharp', file: null, references: ['Assembly-CSharp-firstpass', ...autoReferenced] },
    { name: 'Assembly-CSharp-Editor-firstpass', file: null, references: ['Assembly-CSharp-firstpass', ...autoEditor] },
    { name: 'Assembly-CSharp-Editor', file: null, references: ['Assembly-CSharp-firstpass', 'Assembly-CSharp', 'Assembly-CSharp-Editor-firstpass', ...autoEditor] },
    { name: '(package without asmdef)', file: null, references: [] },
  ];
  const assemblies = [...[...asmdefs].map(([file, a]) => ({ name: a.name, file, references: a.refs.map(nameOfRef).filter(Boolean) })), ...predefined];
  const assignment = new Map();
  for (const file of sources) {
    const root = roots.find(r => within(file, r.dir) && (r.dir.startsWith('Assets') || r.dir.startsWith('Packages')));
    if (root) { assignment.set(file, root.name); continue; }
    if (!file.startsWith('Assets/')) { assignment.set(file, '(package without asmdef)'); continue; }
    const parts = file.split('/');
    const firstpass = ['Plugins', 'Standard Assets', 'Pro Standard Assets'].includes(parts[1]);
    const editor = parts.slice(1, -1).includes('Editor');
    assignment.set(file, `Assembly-CSharp${editor ? '-Editor' : ''}${firstpass ? '-firstpass' : ''}`);
  }
  // Unity never compiles these references, whatever the asmdef files say:
  // an .asmdef assembly cannot reference the predefined Assembly-CSharp*
  // assemblies, and runtime code cannot reference editor-only code. An
  // .asmdef under Assets/ is reachable only through a declared reference: the
  // project's own asmdef files are all captured. Package assemblies may still
  // be reached through references this index cannot see (GUIDs of packages in
  // Library/PackageCache), so those remain a reported cross-assembly fallback.
  const predefinedNames = new Set(predefined.map(a => a.name));
  const editor = new Set([...[...asmdefs.values()].filter(a => a.editorOnly).map(a => a.name), 'Assembly-CSharp-Editor', 'Assembly-CSharp-Editor-firstpass']);
  const projectAsmdefs = new Set([...asmdefs].filter(([file]) => file.startsWith('Assets/')).map(([, a]) => a.name));
  const reachable = (from, to) => !(predefinedNames.has(to) && to !== '(package without asmdef)') && !(editor.has(to) && !editor.has(from)) && !projectAsmdefs.has(to);
  return finish('unity', assemblies, assignment, diagnostics, false, reachable);
}

function dotnetScope(metadata, projects, sources) {
  const diagnostics = [];
  const parsed = projects.map(file => {
    const xml = text(metadata.get(file));
    const sdk = /<Project\b[^>]*\bSdk\s*=/i.test(xml) || /<Sdk\b/i.test(xml);
    const assemblyName = /<AssemblyName>\s*([^<\s][^<]*?)\s*<\/AssemblyName>/i.exec(xml)?.[1];
    const name = assemblyName && !assemblyName.includes('$(') ? assemblyName : path.posix.basename(file).replace(/\.csproj$/i, '');
    const items = kind => [...xml.matchAll(new RegExp(`<${kind}\\b[^>]*?\\b(Include|Remove)\\s*=\\s*"([^"]*)"`, 'gi'))]
      .flatMap(m => m[2].split(';').map(value => ({ op: m[1].toLowerCase(), value: value.trim().replace(/\\/g, '/') })).filter(x => x.value && !x.value.includes('$(')));
    const compile = items('Compile');
    const refs = items('ProjectReference').filter(x => x.op === 'include').map(x => path.posix.normalize(path.posix.join(dirOf(file), x.value)));
    return { file, dir: dirOf(file), name, sdk, compile, refs };
  });
  const byFile = new Map(parsed.map(p => [p.file.toLowerCase(), p]));
  const assemblies = parsed.map(p => ({ name: p.name, file: p.file, references: p.refs.map(ref => {
    const target = byFile.get(ref.toLowerCase());
    if (!target) diagnostics.push({ file: p.file, message: `ProjectReference ${ref} was not captured; references into it stay unresolved.` });
    return target?.name;
  }).filter(Boolean) }));
  const names = new Set();
  for (const a of assemblies) { if (names.has(a.name)) diagnostics.push({ file: a.file, message: `Duplicate assembly name ${a.name}.` }); names.add(a.name); }
  // MSBuild item paths: only *, ? and ** are wildcards, %XX escapes are literal (braces are literal,
  // PageSelector{T}.cs), and Windows paths match case-insensitively.
  const glob = (dir, pattern) => msbuildGlob(path.posix.normalize(path.posix.join(dir || '.', pattern)));
  const owners = [...parsed].sort((a, b) => depth(b.dir) - depth(a.dir));
  const assignment = new Map();
  for (const file of sources) {
    // Explicit (legacy) Compile items first, then SDK default globbing by folder.
    const explicit = parsed.find(p => !p.sdk && p.compile.some(c => c.op === 'include' && glob(p.dir, c.value).test(file)));
    if (explicit) { assignment.set(file, explicit.name); continue; }
    const owner = owners.find(p => p.sdk && within(file, p.dir));
    if (owner) {
      const removed = owner.compile.some(c => c.op === 'remove' && glob(owner.dir, c.value).test(file));
      // A nested project folder also removes the file from an outer project.
      if (!removed) { assignment.set(file, owner.name); continue; }
    }
    if (!assignment.has(file)) assignment.set(file, '(no project)');
  }
  if ([...assignment.values()].includes('(no project)')) assemblies.push({ name: '(no project)', file: null, references: [] });
  return finish('dotnet', assemblies, assignment, diagnostics, true);
}

function msbuildGlob(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    // %XX is an MSBuild escape: the decoded character is literal (%2A is a '*', not a wildcard).
    if (ch === '%' && /^[0-9A-Fa-f]{2}$/.test(pattern.slice(i + 1, i + 3))) { re += String.fromCharCode(parseInt(pattern.slice(i + 1, i + 3), 16)).replace(/[.*?+^${}()|[\]\\/]/g, '\\$&'); i += 2; }
    else if (ch === '*' && pattern[i + 1] === '*') { const slash = pattern[i + 2] === '/'; re += slash ? '(?:.*/)?' : '.*'; i += slash ? 2 : 1; }
    else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
