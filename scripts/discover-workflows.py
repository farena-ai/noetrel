"""Read-only extension and workflow discovery. Never imports or executes inspected code."""
import ast
import hashlib
import json
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

OMIT = re.compile(r'^\.|^(__pycache__|node_modules|venv|vendor|build|dist|tests?|logs|backups?|profiles)$|secret|password|credential|cookie|token',re.I)
EXT = {'.py','.js','.mjs','.ts','.sh','.scpt'}
MANIFEST = {'skill.md','plugin.yaml','plugin.yml','plugin.json','hook.md','hook.yaml','hook.json','hook.yml'}
FEATURES = {
    'state':r'\.hermes\b|HERMES_HOME|\.db\b|sqlite3|\.jsonl?\b',
    'sql':r'sqlite3|\.sqlite\b',
    'write':r'write_text|write_bytes|\.unlink\(|insert into|update \w+ set|delete from|\.commit\(|open\([^\n]{1,100},\s*["\x27][aw]',
    'command':r'subprocess\.|os\.system|popen\(|child_process',
    'osService':r'launchctl|launchd|LaunchAgents',
    'apple':r'\bosascript\b|AppleScript|(?:from|import)\s+(Foundation|AppKit|Quartz|Cocoa|EventKit)\b',
    'keychain':r'find-(generic|internet)-password|keychain|keyring\.',
    'hostPath':r'/Users/|/Applications/|/opt/homebrew/',
    'localService':r'localhost|127\.0\.0\.1|\[::1\]',
    'credential':r'process\.env|os\.environ|getenv\(|dotenv',
    'network':r'https?://|requests\.|urllib\.request|httpx|aiohttp',
    'outbound':r'sendMessage|send_message|webhook|\.post\(|smtplib',
    'legacy':r'imessage|bluebubbles|photon',
    'telegram':r'telegram|sendMessage',
    'discord':r'discord',
    'model':r'\bollama\b|/v1/chat/|/v1/responses|anthropic|openai|\bllm\b',
    'dynamic':r'__import__|importlib|exec\(|eval\(|require\(\s*[^"\x27]|import\(',
}
def fingerprint(value):
    return hashlib.sha256(value if isinstance(value,bytes) else json.dumps(value,sort_keys=True).encode()).hexdigest()

def safe(path):
    st=path.lstat()
    if path.is_symlink() or not path.is_file() or st.st_nlink!=1 or st.st_size>4194304:
        raise ValueError('unsafe source')
    return path.read_bytes()

def inspect_call(node, flags):
    if not isinstance(node, ast.Call):
        return
    name = node.func.attr if isinstance(node.func, ast.Attribute) else getattr(node.func, 'id', '')
    literal = ' '.join(n.value for arg in node.args for n in ast.walk(arg)
                       if isinstance(n, ast.Constant) and isinstance(n.value, str))
    if re.search(r'(?:^send(?:_|Message|$)|deliver|notify|webhook|sendmail|^post$)', name, re.I):
        flags.add('deliveryCall')
    if re.search(r'imessage|photon|bluebubbles', name + ' ' + literal, re.I):
        flags.add('legacyCall')
        if re.search(r'send|notify|deliver', name, re.I):
            flags.add('legacySendCall')
    if name in ('run','Popen','system','check_call','check_output','call','execv'):
        flags.add('processCall')
        if re.search(r'launchctl|keychain|find-generic-password|osascript',literal,re.I):
            flags.add('hostCall')
        if re.search(r'curl|wget|send|webhook',literal,re.I):
            flags.add('deliveryCall')
    if name in ('exec_module','spec_from_file_location','import_module','eval','exec','__import__'):
        flags.add('dynamic')
    if name in ('write_text','write_bytes','unlink','rename','save_state','commit') or (
        name in ('execute','executemany','executescript') and re.search(r'\b(insert|delete|update|create|alter|drop)\b',literal,re.I)):
        flags.add('mutationCall')

def callable_graph(tree):
    # Record local symbols only in memory. Neither source text nor argument values enter the report.
    edges=defaultdict(set)
    aliases={}
    calls=set()
    class Trace(ast.NodeVisitor):
        owner=''
        def visit_FunctionDef(self,node):
            prev=self.owner
            self.owner=node.name
            for stmt in node.body:self.visit(stmt)
            self.owner=prev
        visit_AsyncFunctionDef=visit_FunctionDef
        def visit_If(self,node):
            if isinstance(node.test,ast.Constant):
                for child in node.body if node.test.value else node.orelse:self.visit(child)
            else:self.generic_visit(node)
        def visit_Import(self,node):
            for a in node.names:aliases[a.asname or a.name]=(a.name.split('.')[-1]+'.py','')
        def visit_ImportFrom(self,node):
            if node.module:
                for a in node.names:aliases[a.asname or a.name]= (node.module.split('.')[-1]+'.py',a.name)
        def visit_Call(self,node):
            f=node.func
            effect=set()
            inspect_call(node,effect)
            if effect.intersection({'deliveryCall','legacySendCall'}):calls.add(self.owner)
            if isinstance(f,ast.Name):
                dest=aliases.get(f.id,('',f.id))
                if re.search(r'^(send_|notify|deliver|webhook)',dest[1],re.I):calls.add(self.owner)
                edges[self.owner].add(dest)
            elif isinstance(f,ast.Attribute) and isinstance(f.value,ast.Name) and f.value.id in aliases:
                edges[self.owner].add((aliases[f.value.id][0],f.attr))
            self.generic_visit(node)
    Trace().visit(tree)
    return edges,calls

def trace_delivery(entry,index,graphs,tags):
    todo=[(entry,'')]
    seen=set()
    while todo:
        path,fn=todo.pop()
        if (path,fn) in seen or path not in graphs:continue
        seen.add((path,fn))
        edges,calls=graphs[path]
        if fn in calls:return 'reachable call'
        if not fn:todo.extend((f,'') for f in index[path]['helpers'])
        for module,symbol in edges.get(fn,()):
            if not module:todo.append((path,symbol))
            else:
                matches=[f for f in index[path]['helpers'] if Path(f).name==module]
                if len(matches)==1:todo.append((matches[0],symbol))
    if tags.intersection({'dynamic','unparsed','missing','ambiguous'}) or any(graphs[path][1] for path,_ in seen):return 'unresolved call'
    if tags.intersection({'outbound','legacy','lexical'}):return 'text only'
    return 'none detected'

def inspect_services(root, inventory, state=None):
    """Parse operator-selected manifests. Values of process arguments and environment stay local."""
    import plistlib
    if root.is_symlink() or not root.is_dir():
        raise ValueError('service root')
    result=[]
    seen=set()
    for path in sorted([*root.glob('*.plist'),*root.glob('*.service.json')]):
        data=safe(path)
        obj=plistlib.loads(data) if path.suffix=='.plist' else json.loads(data)
        label=obj.get('Label')
        if not isinstance(label,str) or not label or label in seen:
            raise ValueError('duplicate or invalid label')
        seen.add(label)
        sid=fingerprint(['service',label])
        args=obj.get('ProgramArguments',[])
        if not isinstance(args,list) or any(not isinstance(a,str) for a in args):
            raise ValueError('invalid arguments')
        args=[obj.get('Program',''),*args]
        roots=set()
        flags={'ownershipReview'}
        if obj.get('EnvironmentVariables'):flags.add('environment')
        if any('profiles/' in a or '--profile' in a for a in args):flags.add('profile')
        for arg in args:
            if arg in ('-c','-e','--eval'):flags.add('dynamic')
            if Path(arg).suffix.lower() not in EXT:continue
            options=[p for p in inventory['files'] if p==arg or arg.endswith('/'+p)]
            if len(options)!=1:flags.add('missing')
            else:roots.add(options[0])
        if not roots:flags.add('opaque')
        closure=set()
        stack=list(roots)
        while stack:
            file=stack.pop()
            if file in closure:continue
            closure.add(file)
            item=inventory['files'][file]
            stack.extend(item['helpers'])
            flags.update(item['flags'])
        live=(state or {}).get(sid,{})
        status=live.get('status','unknown')
        if status not in ('unknown','disabled','installed','loaded','running','waiting','failed'):raise ValueError('invalid status')
        details={k:live.get(k) for k in ('loaded','running','lastExit','owner') if k in live}
        if any(type(details[k])!=bool for k in ('loaded','running') if k in details) or ('lastExit' in details and type(details['lastExit'])!=int) or ('owner' in details and not re.fullmatch('[0-9a-f]{64}',str(details['owner']))):raise ValueError('unsupported details')
        if details.get('running') and details.get('loaded') is False:raise ValueError('inconsistent status')
        triggers=[k for k in ('KeepAlive','RunAtLoad','StartInterval','StartCalendarInterval','WatchPaths','QueueDirectories','Sockets','MachServices') if obj.get(k)]
        if safe(path)!=data:raise ValueError('service changed')
        result.append(dict(id=sid,revision=fingerprint([fingerprint(data),[(x,inventory['files'][x]['digest']) for x in sorted(closure)]]),
                           triggers=triggers,status=status,details=details,entryPoints=sorted(inventory['files'][x]['id'] for x in roots),flags=sorted(flags),dependencies=sorted(inventory['files'][x]['id'] for x in closure),
                           disposition='suspended'))
    return result

def attach_services(inventory, directory, state):
    inventory['services']=inspect_services(directory,inventory,state)
    roots=Counter(x for service in inventory['services'] for x in service['entryPoints'])
    for service in inventory['services']:
        service['sharedEntry']=any(roots[x]>1 for x in service['entryPoints'])
    inventory['observation']=fingerprint([inventory.get('observation'),inventory['services']])
    inventory['fingerprint']=fingerprint([inventory['fingerprint'],[(s['id'],s['revision'],s['details'].get('owner')) for s in inventory['services']]])
    inventory['summary']['services']=len(inventory['services'])
    return inventory

# Only observation fields are removed. Unknown scheduler controls stay in the signed definition.
def definition_revision(job, dependencies):
    fields={'last_run_at','next_run_at','last_status','last_error','last_delivery_error','last_dispatch','fire_claim','last_delivery_unverified','monitor_state','failure_streak'}
    definition={k:v for k,v in job.items() if k not in fields}
    if isinstance(job.get('repeat'),dict):
        definition['repeat']={k:v for k,v in job['repeat'].items() if k!='completed'}
    return fingerprint(['definition78',definition,dependencies])

URL_RE = re.compile(r'(?:https?|ftp|wss?)://[^\s\'"<>()]+', re.I)
HOST_PATH_RE = re.compile(r'(?:(?<![\w.-])(?:/Users/|/Applications/|/opt/homebrew/|/Library/|/home/)[^\s\'"`:;,)<>]+)')
SCRIPT_TOKEN_RE = re.compile(r'(?<![\w./-])([\w./-]+\.(?:py|sh|js|mjs|scpt|ts))\b')
INTERPRETERS = {'python', 'python3', 'python3.10', 'python3.11', 'python3.12', 'python3.13', 'bash', 'sh', 'zsh', 'node', 'env'}
SCANNER_VERSION = '9.4.2-r2'
STDLIB_NAMES = frozenset(getattr(sys, 'stdlib_module_names', ()))

def extract_python_exports(tree):
    """AST-only extraction of top-level defined symbols and re-exports. Never executes code."""
    defined = set()
    reexports = {}
    star_reexports = []
    has_dynamic_getattr = False
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            defined.add(node.name)
            if node.name == '__getattr__':
                has_dynamic_getattr = True
        elif isinstance(node, ast.Assign):
            for tgt in node.targets:
                if isinstance(tgt, ast.Name):
                    defined.add(tgt.id)
                    if tgt.id == '__all__' and isinstance(node.value, (ast.List, ast.Tuple, ast.Set)):
                        for elt in node.value.elts:
                            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                                defined.add(elt.value)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            defined.add(node.target.id)
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            defined.add(node.target.id)
        elif isinstance(node, ast.ImportFrom):
            lvl = int(node.level or 0)
            mod = node.module
            for a in node.names:
                if a.name == '*':
                    star_reexports.append((lvl, mod))
                else:
                    reexports[a.asname or a.name] = (lvl, mod, a.name)
        elif isinstance(node, ast.Import):
            for a in node.names:
                reexports[a.asname or a.name.split('.')[0]] = (0, a.name, None)
    return {'defined': defined, 'reexports': reexports, 'star_reexports': star_reexports, 'dynamic_getattr': has_dynamic_getattr}

def _top_scope(path_str):
    parts = Path(path_str).parts
    if not parts:
        return ''
    if parts[0] in ('plugins', 'skills', 'hooks') and len(parts) >= 2:
        return f'{parts[0]}/{parts[1]}'
    return parts[0]

def _in_same_scope(source_file, candidate):
    src_scope = _top_scope(source_file)
    cand_scope = _top_scope(candidate)
    if src_scope == cand_scope:
        return True
    # Scripts may import shared modules under scripts/ or root, never unrelated plugins/skills/hooks implicitly.
    if cand_scope == 'scripts' and src_scope in ('scripts', ''):
        return True
    return False

def _scoped_search_roots(source_file):
    parent = Path(source_file).parent.as_posix()
    own_scope = _top_scope(source_file)
    roots = []
    for r in (parent, own_scope, 'scripts', ''):
        r_clean = '' if r == '.' else r
        if r_clean not in roots:
            roots.append(r_clean)
    return roots

def _is_import_error_handler(handler):
    t = handler.type
    if t is None:
        return True
    names = []
    if isinstance(t, ast.Name):
        names.append(t.id)
    elif isinstance(t, ast.Tuple):
        names.extend(e.id for e in t.elts if isinstance(e, ast.Name))
    return any(n in ('ImportError', 'ModuleNotFoundError', 'Exception', 'BaseException') for n in names)

def _is_type_checking_test(node):
    if isinstance(node, ast.Name) and node.id == 'TYPE_CHECKING':
        return True
    if isinstance(node, ast.Attribute) and node.attr == 'TYPE_CHECKING':
        return True
    return False

def _is_const_bool(node):
    if isinstance(node, ast.Constant):
        if node.value is False or node.value == 0 or node.value is None:
            return False
        if node.value is True or node.value == 1:
            return True
    return None

def extract_python_imports_and_refs(tree):
    """AST-only extraction of required/optional imports and explicit script/path invocations. Never executes code."""
    imports = []
    script_refs = []
    host_paths = set()

    def scan_string(val, in_exec_ctx, optional):
        if not isinstance(val, str) or not val:
            return
        for hp in HOST_PATH_RE.findall(val):
            host_paths.add(hp.rstrip('.,;:)'))
        cleaned = URL_RE.sub(' ', val)
        if not in_exec_ctx:
            return
        for tok in SCRIPT_TOKEN_RE.findall(cleaned):
            # Ignore dotted attribute/domain-like strings that are not file paths when preceded by @ or ://
            if tok.startswith('http.') or tok.startswith('www.'):
                continue
            script_refs.append({'ref': tok, 'optional': optional})

    class Visitor(ast.NodeVisitor):
        def __init__(self):
            self.optional = False
            self.unreachable = False

        def visit_If(self, node):
            const = _is_const_bool(node.test)
            if const is False:
                prev = self.unreachable
                self.unreachable = True
                for s in node.body: self.visit(s)
                self.unreachable = prev
                for s in node.orelse: self.visit(s)
                return
            if const is True:
                for s in node.body: self.visit(s)
                prev = self.unreachable
                self.unreachable = True
                for s in node.orelse: self.visit(s)
                self.unreachable = prev
                return
            if _is_type_checking_test(node.test):
                prev = self.optional
                self.optional = True
                for s in node.body: self.visit(s)
                self.optional = prev
                for s in node.orelse: self.visit(s)
                return
            self.generic_visit(node)

        def visit_Try(self, node):
            has_imp_handler = any(_is_import_error_handler(h) for h in node.handlers)
            prev = self.optional
            if has_imp_handler:
                self.optional = True
            for s in node.body: self.visit(s)
            self.optional = prev
            for h in node.handlers:
                for s in h.body: self.visit(s)
            for s in node.orelse: self.visit(s)
            for s in node.finalbody: self.visit(s)

        def visit_Import(self, node):
            if self.unreachable:
                return
            for a in node.names:
                imports.append({'kind': 'import', 'level': 0, 'module': a.name, 'names': [], 'optional': self.optional})

        def visit_ImportFrom(self, node):
            if self.unreachable:
                return
            imports.append({
                'kind': 'from',
                'level': int(node.level or 0),
                'module': node.module,
                'names': [a.name for a in node.names if a.name != '*'],
                'optional': self.optional,
            })

        def visit_Call(self, node):
            if self.unreachable:
                return
            fn = node.func.attr if isinstance(node.func, ast.Attribute) else getattr(node.func, 'id', '')
            exec_ctx = fn in ('run', 'Popen', 'system', 'check_call', 'check_output', 'call', 'execv', 'execve', 'spawn', 'spec_from_file_location', 'Path', 'join')
            for arg in node.args:
                for n in ast.walk(arg):
                    if isinstance(n, ast.Constant) and isinstance(n.value, str):
                        scan_string(n.value, exec_ctx, self.optional)
            for kw in node.keywords:
                for n in ast.walk(kw.value):
                    if isinstance(n, ast.Constant) and isinstance(n.value, str):
                        scan_string(n.value, exec_ctx, self.optional)
            self.generic_visit(node)

        def visit_Constant(self, node):
            if self.unreachable or not isinstance(node.value, str):
                return
            for hp in HOST_PATH_RE.findall(node.value):
                host_paths.add(hp.rstrip('.,;:)'))

    Visitor().visit(tree)
    return imports, script_refs, sorted(host_paths)

def _clean_rel(path_str):
    p = path_str.replace('\\', '/').lstrip('./')
    parts = []
    for seg in p.split('/'):
        if not seg or seg == '.':
            continue
        if seg == '..':
            if not parts:
                return None
            parts.pop()
        else:
            parts.append(seg)
    return '/'.join(parts)

def _map_host_path(raw_path, path_mappings, home_resolved=None):
    if not isinstance(raw_path, str) or not raw_path.startswith('/') or '\x00' in raw_path or '\\' in raw_path:
        return None
    if '/..' in raw_path or raw_path.endswith('/..'):
        return None
    for m in path_mappings:
        pref = m.get('prefix', '')
        tgt = m.get('target', '')
        if not pref:
            continue
        pref_boundary = pref if pref.endswith('/') else (pref + '/')
        if not raw_path.startswith(pref_boundary):
            continue
        rest = raw_path[len(pref_boundary):].lstrip('/')
        if not rest or '..' in rest.split('/'):
            continue
        joined = f'{tgt.rstrip("/")}/{rest}' if tgt else rest
        rel = _clean_rel(joined)
        if not rel:
            continue
        if home_resolved is not None:
            cand = home_resolved / rel
            try:
                if cand.is_symlink():
                    continue
                resolved = cand.resolve()
                if resolved != home_resolved and home_resolved not in resolved.parents:
                    continue
            except OSError:
                continue
        return rel
    return None

def _package_inits(path_str, index):
    out = []
    p = Path(path_str)
    for par in p.parents:
        s = par.as_posix()
        if s in ('.', ''):
            break
        init = f'{s}/__init__.py'
        if init in index and init != path_str:
            out.append(init)
    return out

def _resolve_module_path(source_file, mod_rel, index, exact_roots):
    """Resolve a dotted module path against exact scoped roots and source parent. Returns list of distinct index keys."""
    mod_slash = mod_rel.replace('.', '/')
    hits = []
    seen = set()
    parent = Path(source_file).parent.as_posix()
    roots = [parent] if parent not in ('', '.') else []
    for r in exact_roots:
        if r not in roots:
            roots.append(r)
    for r in roots:
        base = f'{r}/{mod_slash}' if r else mod_slash
        for cand in (f'{base}.py', f'{base}/__init__.py'):
            norm = _clean_rel(cand)
            if norm and norm in index and norm not in seen:
                seen.add(norm)
                hits.append(norm)
        if hits:
            return hits
    return hits

def _resolve_init_symbol(init_file, sym, index, py_exports, visited=None):
    """Resolve a symbol imported from a package __init__.py via AST definitions or re-exports (cycle-guarded)."""
    if visited is None:
        visited = set()
    key = (init_file, sym)
    if key in visited or init_file not in py_exports:
        return None
    visited.add(key)
    exp = py_exports[init_file]
    if sym in exp['defined']:
        return ('relative-init-symbol', [])
    if sym in exp['reexports']:
        lvl, mod, orig = exp['reexports'][sym]
        parent = Path(init_file).parent
        if lvl > 0:
            base = parent
            for _ in range(lvl - 1):
                if base.as_posix() in ('', '.'):
                    return None
                base = base.parent
            base_str = '' if base.as_posix() == '.' else base.as_posix()
            if mod:
                stem = f'{base_str}/{mod.replace(".", "/")}' if base_str else mod.replace('.', '/')
                for cand in (f'{stem}.py', f'{stem}/__init__.py'):
                    norm = _clean_rel(cand)
                    if norm and norm in index:
                        if norm.endswith('/__init__.py') and orig:
                            sub_stem = f'{stem}/{orig}'
                            for sub_cand in (f'{sub_stem}.py', f'{sub_stem}/__init__.py'):
                                sub_norm = _clean_rel(sub_cand)
                                if sub_norm and sub_norm in index:
                                    return ('relative-init-reexport', [sub_norm])
                            nested = _resolve_init_symbol(norm, orig, index, py_exports, visited)
                            if nested is not None:
                                return ('relative-init-reexport', [norm, *nested[1]])
                        return ('relative-init-reexport', [norm])
            elif orig:
                stem = f'{base_str}/{orig}' if base_str else orig
                for cand in (f'{stem}.py', f'{stem}/__init__.py'):
                    norm = _clean_rel(cand)
                    if norm and norm in index:
                        return ('relative-init-reexport', [norm])
        elif mod:
            hits = _resolve_module_path(init_file, mod, index, _scoped_search_roots(init_file))
            if hits:
                return ('relative-init-reexport', hits)
            # Re-exported external/stdlib symbol (e.g. `from typing import Any` in __init__.py)
            if mod.split('.')[0] in STDLIB_NAMES or not any(k.endswith(f'/{mod.replace(".", "/")}.py') for k in index):
                return ('relative-init-external-reexport', [])
    for lvl, mod in exp['star_reexports']:
        parent = Path(init_file).parent
        if lvl > 0 and mod:
            base = parent
            escaped = False
            for _ in range(lvl - 1):
                if base.as_posix() in ('', '.'):
                    escaped = True
                    break
                base = base.parent
            if escaped:
                continue
            base_str = '' if base.as_posix() == '.' else base.as_posix()
            stem = f'{base_str}/{mod.replace(".", "/")}' if base_str else mod.replace('.', '/')
            for cand in (f'{stem}.py', f'{stem}/__init__.py'):
                norm = _clean_rel(cand)
                if norm and norm in py_exports:
                    nested = _resolve_init_symbol(norm, sym, index, py_exports, visited)
                    if nested is not None:
                        return ('relative-init-star-reexport', [norm, *nested[1]])
    if exp.get('dynamic_getattr'):
        return ('relative-init-dynamic-getattr', [])
    return None

def resolve_shell_refs(source_file, raw_text, index, labels, path_mappings, substitutions, home_resolved=None, used_subs=None):
    """Parse shell scripts for interpreter invocations, sourced files, script paths and host paths without executing."""
    required = set()
    unresolved = []
    ambiguous = {}
    host_paths = set()
    applied_subs = []
    provenance = []
    parent = Path(source_file).parent.as_posix()

    def add_prov(ref, target, reason, category='required'):
        provenance.append({
            'importer': source_file,
            'reference': ref,
            'importType': 'shell',
            'level': 0,
            'target': target,
            'reason': reason,
            'category': category,
        })

    for line in raw_text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        code = re.sub(r'\s+#.*$', '', stripped)
        code_no_urls = URL_RE.sub(' ', code)
        for hp in HOST_PATH_RE.findall(code_no_urls):
            hp_clean = hp.rstrip('.,;:)\\\'"')
            host_paths.add(hp_clean)
        tokens = re.findall(r'(?:"([^"]+)"|\'([^\']+)\'|([^\s;|&\'"<>()]+))', code_no_urls)
        flat = [a or b or c for a, b, c in tokens]
        for idx_tok, tok in enumerate(flat):
            if tok in INTERPRETERS or Path(tok).name in INTERPRETERS:
                continue
            is_source_arg = idx_tok > 0 and flat[idx_tok - 1] in ('source', '.')
            m_ext = re.search(r'\.(?:py|sh|js|mjs|scpt|ts)$', tok)
            if not m_ext and not is_source_arg:
                continue
            sub_key = (source_file, tok)
            if sub_key in substitutions:
                sub = substitutions[sub_key]
                if used_subs is not None:
                    used_subs.add(sub_key)
                if sub['replacement']:
                    required.add(sub['replacement'])
                    add_prov(tok, sub['replacement'], 'reviewed-substitution', 'substitution')
                applied_subs.append({'reference': tok, 'replacement': sub['replacement'], 'proof': sub['proof']})
                continue
            cand_rel = None
            if tok.startswith('/'):
                mapped = _map_host_path(tok, path_mappings, home_resolved)
                if mapped and mapped in index:
                    required.add(mapped)
                    add_prov(tok, mapped, 'reviewed-path-mapping', 'path-map')
                    continue
                host_paths.add(tok)
                unresolved.append(tok)
                continue
            if tok.startswith(('$SCRIPT_DIR/', '${SCRIPT_DIR}/', '$DIR/', '${DIR}/', './')):
                tail = re.sub(r'^(?:\$\{?(?:SCRIPT_DIR|DIR)\}?/|\./)', '', tok)
                cand_rel = _clean_rel(f'{parent}/{tail}' if parent not in ('', '.') else tail)
            elif tok.startswith(('$HERMES_HOME/', '${HERMES_HOME}/')):
                tail = re.sub(r'^\$\{?HERMES_HOME\}?/', '', tok)
                cand_rel = _clean_rel(tail)
            else:
                cand_rel = _clean_rel(f'{parent}/{tok}' if parent not in ('', '.') else tok)
                if cand_rel not in index:
                    cand_rel = _clean_rel(tok)
            if cand_rel and cand_rel in index:
                required.add(cand_rel)
                add_prov(tok, cand_rel, 'shell-relative-path', 'required')
                continue
            base = Path(tok).name
            choices = labels.get(base, [])
            sib = _clean_rel(f'{parent}/{base}' if parent not in ('', '.') else base)
            if sib and sib in choices:
                required.add(sib)
                add_prov(tok, sib, 'shell-sibling', 'required')
            elif len(choices) > 1:
                ambiguous[tok] = sorted(choices)
            elif len(choices) == 1 and _in_same_scope(source_file, choices[0]):
                required.add(choices[0])
                add_prov(tok, choices[0], 'shell-scoped-unique', 'required')
            else:
                unresolved.append(tok)
    provenance.sort(key=lambda x: (x['importer'], x['reference'], x['target'], x['reason'], x['category']))
    return {
        'required': sorted(required - {source_file}),
        'packageInits': [],
        'optional': [],
        'unresolvedRequired': sorted(set(unresolved)),
        'unresolvedOptional': [],
        'ambiguous': ambiguous,
        'hostPaths': sorted(host_paths),
        'substitutions': applied_subs,
        'provenance': provenance,
    }

def resolve_python_dependencies(source_file, py_imports, py_script_refs, py_host_paths, index, labels, path_mappings, substitutions, py_exports=None, home_resolved=None, used_subs=None):
    """Resolve Python relative, package-qualified, sibling, nested, symbol-vs-submodule, and __init__.py imports accurately."""
    req_edges = set()
    req_inits = set()
    opt_edges = set()
    unresolved_req = []
    unresolved_opt = []
    ambiguous = {}
    host_paths = set(py_host_paths)
    applied_subs = []
    provenance = []
    parent_path = Path(source_file).parent
    search_roots = _scoped_search_roots(source_file)
    py_exports = py_exports or {}

    def add_prov(ref, imp_type, level, target, reason, category):
        provenance.append({
            'importer': source_file,
            'reference': ref,
            'importType': imp_type,
            'level': level,
            'target': target,
            'reason': reason,
            'category': category,
        })

    def record_edge(target, optional, ref, imp_type, level, reason, category=None, pin_only=False):
        if target == source_file:
            return
        cat = category or ('optional' if optional else ('package-init' if pin_only else 'required'))
        if optional:
            opt_edges.add(target)
        elif pin_only:
            req_inits.add(target)
        else:
            req_edges.add(target)
        add_prov(ref, imp_type, level, target, reason, cat)
        for init in _package_inits(target, index):
            if init == source_file or init == target:
                continue
            if optional:
                opt_edges.add(init)
            else:
                req_inits.add(init)
                add_prov(ref, imp_type, level, init, 'parent-package-init', 'package-init')

    for imp in py_imports:
        optional = imp['optional']
        level = imp['level']
        mod = imp['module']
        names = imp['names']
        imp_type = imp['kind']
        ref_label = ('.' * level) + (mod or ','.join(names))
        sub_key = (source_file, ref_label)
        if sub_key in substitutions:
            sub = substitutions[sub_key]
            if used_subs is not None:
                used_subs.add(sub_key)
            if sub['replacement']:
                record_edge(sub['replacement'], optional, ref_label, imp_type, level, 'reviewed-substitution', 'substitution')
            applied_subs.append({'reference': ref_label, 'replacement': sub['replacement'], 'proof': sub['proof']})
            continue

        if level > 0:
            base = parent_path
            escaped = False
            for _ in range(level - 1):
                if base.as_posix() in ('', '.'):
                    escaped = True
                    break
                base = base.parent
            if escaped:
                (unresolved_opt if optional else unresolved_req).append(ref_label)
                continue
            base_str = '' if base.as_posix() == '.' else base.as_posix()
            base_init = _clean_rel(f'{base_str}/__init__.py' if base_str else '__init__.py')
            matched_any = False
            if mod:
                mod_slash = mod.replace('.', '/')
                stem = f'{base_str}/{mod_slash}' if base_str else mod_slash
                mod_py = _clean_rel(f'{stem}.py')
                mod_init = _clean_rel(f'{stem}/__init__.py')
                if mod_py and mod_py in index:
                    record_edge(mod_py, optional, ref_label, imp_type, level, 'relative-module')
                    matched_any = True
                if mod_init and mod_init in index:
                    matched_any = True
                    if names:
                        # Pin the package __init__.py without blindly exploding unrelated sibling submodules.
                        record_edge(mod_init, optional, ref_label, imp_type, level, 'relative-package-init', pin_only=True)
                        for nm in names:
                            sub_stem = f'{stem}/{nm}'
                            sub_hits = [norm for cand in (f'{sub_stem}.py', f'{sub_stem}/__init__.py') if (norm := _clean_rel(cand)) and norm in index]
                            if sub_hits:
                                for h in sub_hits:
                                    record_edge(h, optional, f'{ref_label}.{nm}', imp_type, level, 'relative-submodule')
                            else:
                                sym_res = _resolve_init_symbol(mod_init, nm, index, py_exports)
                                if sym_res is not None:
                                    reason, extra_targets = sym_res
                                    for t in extra_targets:
                                        record_edge(t, optional, f'{ref_label}.{nm}', imp_type, level, reason)
                                else:
                                    (unresolved_opt if optional else unresolved_req).append(f'{ref_label}.{nm}')
                    else:
                        record_edge(mod_init, optional, ref_label, imp_type, level, 'relative-package')
            else:
                for nm in names:
                    nm_ref = f'{"." * level}{nm}'
                    nm_sub_key = (source_file, nm_ref)
                    if nm_sub_key in substitutions:
                        sub = substitutions[nm_sub_key]
                        if used_subs is not None:
                            used_subs.add(nm_sub_key)
                        if sub['replacement']:
                            record_edge(sub['replacement'], optional, nm_ref, imp_type, level, 'reviewed-substitution', 'substitution')
                        applied_subs.append({'reference': nm_ref, 'replacement': sub['replacement'], 'proof': sub['proof']})
                        continue
                    stem = f'{base_str}/{nm}' if base_str else nm
                    found = [norm for cand in (f'{stem}.py', f'{stem}/__init__.py') if (norm := _clean_rel(cand)) and norm in index]
                    if found:
                        for f in found:
                            record_edge(f, optional, nm_ref, imp_type, level, 'relative-submodule')
                        matched_any = True
                    elif base_init and base_init in index:
                        sym_res = _resolve_init_symbol(base_init, nm, index, py_exports)
                        if sym_res is not None:
                            reason, extra_targets = sym_res
                            record_edge(base_init, optional, nm_ref, imp_type, level, reason, pin_only=True)
                            for t in extra_targets:
                                record_edge(t, optional, nm_ref, imp_type, level, reason)
                            matched_any = True
                        else:
                            (unresolved_opt if optional else unresolved_req).append(nm_ref)
                    else:
                        (unresolved_opt if optional else unresolved_req).append(nm_ref)
                continue
            if not matched_any:
                (unresolved_opt if optional else unresolved_req).append(ref_label)
            continue

        # level == 0 (absolute / package-qualified import)
        if not mod:
            continue
        exact_hits = _resolve_module_path(source_file, mod, index, search_roots)
        sub_hits = []
        if imp_type == 'from' and names:
            for nm in names:
                sub_hits.extend((nm, h) for h in _resolve_module_path(source_file, f'{mod}.{nm}', index, search_roots))
        if exact_hits or sub_hits:
            if sub_hits:
                for h in exact_hits:
                    record_edge(h, optional, mod, imp_type, 0, 'package-init', pin_only=h.endswith('/__init__.py'))
                for nm, h in sub_hits:
                    record_edge(h, optional, f'{mod}.{nm}', imp_type, 0, 'package-submodule')
            else:
                for h in exact_hits:
                    if imp_type == 'from' and names and h.endswith('/__init__.py'):
                        record_edge(h, optional, mod, imp_type, 0, 'package-init', pin_only=True)
                        for nm in names:
                            sym_res = _resolve_init_symbol(h, nm, index, py_exports)
                            if sym_res is not None:
                                reason, extra_targets = sym_res
                                for t in extra_targets:
                                    record_edge(t, optional, f'{mod}.{nm}', imp_type, 0, reason)
                    else:
                        record_edge(h, optional, mod, imp_type, 0, 'package-module')
            continue
        # Only fall back to bare filename matching for non-stdlib single-segment imports (never collapse `a.b.c` to `c.py`!).
        if '.' not in mod and mod not in STDLIB_NAMES:
            fname = f'{mod}.py'
            choices = labels.get(fname, [])
            sib = _clean_rel(f'{parent_path.as_posix()}/{fname}' if parent_path.as_posix() not in ('', '.') else fname)
            if sib and sib in choices:
                record_edge(sib, optional, mod, imp_type, 0, 'sibling-module')
            elif len(choices) > 1:
                if optional:
                    unresolved_opt.append(mod)
                else:
                    ambiguous[mod] = sorted(choices)
            elif len(choices) == 1 and _in_same_scope(source_file, choices[0]):
                record_edge(choices[0], optional, mod, imp_type, 0, 'scoped-unique-module')
            # If choices only exist in unrelated plugins/skills or nowhere locally, treat as external package (no cross-plugin pollution).

    # Resolve explicit script references (subprocess / Path / spec_from_file_location)
    for item in py_script_refs:
        tok = item['ref']
        optional = item['optional']
        sub_key = (source_file, tok)
        if sub_key in substitutions:
            sub = substitutions[sub_key]
            if used_subs is not None:
                used_subs.add(sub_key)
            if sub['replacement']:
                record_edge(sub['replacement'], optional, tok, 'script-ref', 0, 'reviewed-substitution', 'substitution')
            applied_subs.append({'reference': tok, 'replacement': sub['replacement'], 'proof': sub['proof']})
            continue
        if tok.startswith('/'):
            mapped = _map_host_path(tok, path_mappings, home_resolved)
            if mapped and mapped in index:
                record_edge(mapped, optional, tok, 'script-ref', 0, 'reviewed-path-mapping', 'path-map')
                continue
            host_paths.add(tok)
            (unresolved_opt if optional else unresolved_req).append(tok)
            continue
        norm = _clean_rel(f'{parent_path.as_posix()}/{tok}' if parent_path.as_posix() not in ('', '.') else tok)
        if norm and norm in index:
            record_edge(norm, optional, tok, 'script-ref', 0, 'relative-script-ref')
            continue
        norm_root = _clean_rel(tok)
        if norm_root and norm_root in index:
            record_edge(norm_root, optional, tok, 'script-ref', 0, 'root-script-ref')
            continue
        base = Path(tok).name
        choices = labels.get(base, [])
        sib = _clean_rel(f'{parent_path.as_posix()}/{base}' if parent_path.as_posix() not in ('', '.') else base)
        if sib and sib in choices:
            record_edge(sib, optional, tok, 'script-ref', 0, 'sibling-script-ref')
        elif len(choices) > 1:
            if optional:
                unresolved_opt.append(tok)
            else:
                ambiguous[tok] = sorted(choices)
        elif len(choices) == 1 and _in_same_scope(source_file, choices[0]):
            record_edge(choices[0], optional, tok, 'script-ref', 0, 'scoped-script-ref')
        else:
            (unresolved_opt if optional else unresolved_req).append(tok)

    provenance.sort(key=lambda x: (x['importer'], x['reference'], x['target'], x['reason'], x['category']))
    dedup_prov = []
    seen_prov = set()
    for p in provenance:
        k = (p['importer'], p['reference'], p['importType'], p['level'], p['target'], p['reason'], p['category'])
        if k not in seen_prov:
            seen_prov.add(k)
            dedup_prov.append(p)
    return {
        'required': sorted(req_edges - {source_file}),
        'packageInits': sorted(req_inits - req_edges - {source_file}),
        'optional': sorted(opt_edges - req_edges - req_inits - {source_file}),
        'unresolvedRequired': sorted(set(unresolved_req)),
        'unresolvedOptional': sorted(set(unresolved_opt)),
        'ambiguous': ambiguous,
        'hostPaths': sorted(host_paths),
        'substitutions': applied_subs,
        'provenance': dedup_prov,
    }

def reviewed_modules(home,plan,index,trees):
    if not plan or not plan.get('roots'):return
    if not re.fullmatch('[a-z0-9-]{4,40}',plan['agent']) or not all(re.fullmatch('[0-9a-f]{64}',plan[k]) for k in ('profile','installation')):
        raise ValueError('invalid profile')
    used=set()
    for root in plan['roots']:
        alias,module,loader=(root[k] for k in ('alias','module','loader'))
        if not all(re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]*',k) for k in (alias,module,loader)) or (module,loader) in used:
            raise ValueError('invalid module mapping')
        used.add((module,loader))
        base='plugins/'+alias+'/'
        files=root['files']
        folder=home/'plugins'/alias
        if folder.is_symlink() or folder.resolve()!=folder.absolute() or not files:raise ValueError('review regular files only')
        available={name[len(base):]:item['digest'] for name,item in index.items() if name.startswith(base)}
        if files!=available or any(not re.fullmatch(r'(?:\w+/)*[\w.-]+',s) for s in files):
            raise ValueError('changed reviewed module')
        target='scripts/'+module+'.py'
        if target not in trees or not any(isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and n.name==loader for n in trees[target].body):
            raise ValueError('missing loader')
        for path,tree in trees.items():
            entry=index[path]
            edges=set(entry['helpers'])
            names=set()
            prefixes=set()
            for n in ast.walk(tree):
                if isinstance(n,ast.ImportFrom) and n.module==module:
                    names.update(a.asname or loader for a in n.names if a.name==loader)
                if isinstance(n,ast.Import):
                    prefixes.update(a.asname or module for a in n.names if a.name==module)
                if path.startswith(base) and isinstance(n,ast.ImportFrom) and n.level:
                    parent=Path(path).parent
                    for _ in range(n.level-1):parent=parent.parent
                    if not (str(parent.as_posix())+'/').startswith(base):raise ValueError('out of scope')
                    for key in ([n.module] if n.module else [a.name for a in n.names]):
                        stem=(parent/key.replace('.','/')).as_posix()
                        found=[s for s in (stem+'.py',stem+'/__init__.py') if s in index]
                        if len(found)==1:edges.add(found[0])
                        else:entry['flags'].append('missing')
            for call in ast.walk(tree):
                if not isinstance(call,ast.Call):continue
                fn=call.func
                if not ((isinstance(fn,ast.Name) and fn.id in names) or (isinstance(fn,ast.Attribute) and fn.attr==loader and getattr(fn.value,'id',None) in prefixes)):continue
                edges.add(target)
                arg=call.args[0] if call.args else None
                value=arg.value if isinstance(arg,ast.Constant) else None
                if not isinstance(value,str) or not re.fullmatch(r'\w+(?:\.\w+)*',value):
                    entry['flags'].append('dynamic')
                    continue
                stem=base+value.replace('.','/')
                matches=[key for key in (stem+'.py',stem+'/__init__.py') if key in index]
                if len(matches)!=1:entry['flags'].append('missing')
                else:
                    edges.add(matches[0])
                    for par in Path(matches[0]).parents:
                        init=(par/'__init__.py').as_posix()
                        if init.startswith(base) and init in index:edges.add(init)
            entry['helpers']=sorted(edges-{path})
            entry['flags']=sorted(set(entry['flags']))

def capture(home,observations=None,plan=None):
    for attempt in range(3):
        try:return scan(home,observations,False,plan)
        except ValueError as e:
            if str(e)!='source changed' or attempt==2:raise

def scan(home, observations=None, aggregate=True,plan=None):
    home=Path(home)
    if home.is_symlink() or not home.is_dir() or (home/'cron').is_symlink():
        raise ValueError('invalid root')
    if not aggregate and any((home/k).exists() for k in ('profiles','.profiles')):
        raise ValueError('select an isolated profile')
    jobfile=home/'cron'/'jobs.json'
    raw=safe(jobfile)
    data=json.loads(raw)
    trees={}
    graphs={}
    jobs=data if isinstance(data,list) else data['jobs']
    index={}; omissions=Counter(); counts=Counter(); calls=Counter(); labels=defaultdict(list)
    py_meta={}; py_exports={}; raw_texts={}
    home_resolved=home.resolve()
    for folder in ['skills','plugins','hooks','scripts']:
        root=home/folder
        if root.is_symlink():
            omissions['linkedRoot']+=1
            continue
        for base,dirs,names in os.walk(root,followlinks=False):
            p=Path(base)
            dirs.sort()
            for d in dirs[:]:
                if OMIT.search(d) or (p/d).is_symlink() or len(p.relative_to(root).parts)>=8:
                    dirs.remove(d)
                    omissions['excludedDirectory']+=1
            for f in sorted(names):
                file=p/f
                if OMIT.search(f) or (file.suffix not in EXT and f.lower() not in MANIFEST):continue
                name=file.relative_to(home).as_posix()
                try:
                    b=safe(file)
                    text=b.decode('utf-8-sig')
                except (UnicodeError,ValueError,OSError):
                    omissions['unread']+=1
                    continue
                imports=set(); regs=[]; flags=set(); original=text
                raw_texts[name]=original
                if file.suffix=='.py':
                    try:
                        tree=ast.parse(text)
                        trees[name]=tree
                        graphs[name]=callable_graph(tree)
                        py_exports[name]=extract_python_exports(tree)
                        py_meta[name]=extract_python_imports_and_refs(tree)
                        for node in ast.walk(tree):
                            if isinstance(node,(ast.Module,ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)) and node.body and ast.get_docstring(node) is not None:
                                node.body=node.body[1:]
                            inspect_call(node,flags)
                            if isinstance(node,ast.Import):imports.update(a.name for a in node.names)
                            if isinstance(node,ast.ImportFrom):
                                if node.module: imports.add(node.module)
                                else:imports.update(a.name for a in node.names)
                            if isinstance(node,ast.Call) and isinstance(node.func,ast.Attribute):
                                method=node.func.attr
                                if method in ('register_tool','register_command','register_hook','register_service','register_provider','register_platform'):
                                    calls[method]+=1
                                    key=node.args[0] if node.args else None
                                    regs.append([method,key.value if isinstance(key,ast.Constant) and isinstance(key.value,str) else None])
                        text=ast.unparse(tree)
                    except (SyntaxError,RecursionError,ValueError):
                        flags.add('unparsed')
                elif file.suffix in EXT:
                    text='\n'.join(line for line in text.splitlines() if not line.lstrip().startswith(('#','//')))
                    flags.add('lexical')
                else:
                    counts[folder+'Manifests']+=1
                if folder=='scripts' and file.parent==root:counts['entryFiles']+=1
                if f.lower()=='skill.md':
                    for name_ in re.findall(r'(?im)^\s*(?:requires|dependencies|tools|bins|env)\s*:\s*(.+)$',text):
                        imports.add('declared-'+fingerprint(name_))
                if re.search(r'/Users/|osascript|launchctl|/Applications/|/opt/homebrew/|Foundation\b|AppleScript',text,re.I):
                    flags.add('originalMarker')
                flags.update(k for k,v in FEATURES.items() if re.search(v,text,re.I))
                if 'legacy' in flags:
                    tags=[k for k,v in [('send',r'send|deliver|notify'),('receive',r'inbox|receive|listen'),('archive',r'archive|history|import'),('health',r'health|probe|status')] if re.search(v,text,re.I)]
                    flags.add('legacy-'+(tags[0] if len(tags)==1 else 'unknown'))
                cleaned_no_urls=URL_RE.sub(' ',text)
                refs=set(re.findall(r'(?<![\w.-])([\w.-]+\.(?:py|sh|js|mjs|scpt|ts))\b',cleaned_no_urls))
                literal=set(refs)
                labels[f].append(name)
                index[name]={'digest':fingerprint(b),'flags':sorted(flags),'register':regs,'refs':refs,'literal':literal,'imports':sorted(imports)}

    # Validate optional reviewed path mappings and dependency substitutions from plan (preserving source digests).
    path_mappings=[]
    substitutions={}
    used_subs=set()
    if plan:
        plan_agent=plan.get('agent')
        for pm in plan.get('pathMappings',[]) or []:
            if not isinstance(pm,dict):
                raise ValueError('invalid path mapping')
            pref=pm.get('prefix')
            tgt=pm.get('target','')
            if (not isinstance(pref,str) or not pref.startswith('/') or pref.strip('/')=='' or '..' in pref or '\\' in pref or '\x00' in pref
                or not isinstance(tgt,str) or tgt.startswith('/') or tgt.startswith('\\') or '..' in tgt or '\\' in tgt or '\x00' in tgt):
                raise ValueError('invalid path mapping')
            # Reject symlink escapes or targets resolving outside home
            tgt_path=home/tgt if tgt else home
            if tgt_path.is_symlink():
                raise ValueError('symlink path mapping rejected')
            try:
                tgt_resolved=tgt_path.resolve()
                if tgt_resolved!=home_resolved and home_resolved not in tgt_resolved.parents:
                    raise ValueError('path mapping outside root')
            except OSError:
                raise ValueError('invalid path mapping')
            path_mappings.append({'prefix':pref,'target':tgt})
        for sub in plan.get('substitutions',[]) or []:
            if (not isinstance(sub,dict) or not isinstance(sub.get('source'),str) or not isinstance(sub.get('reference'),str)
                or not sub['reference'].strip() or not re.fullmatch('[0-9a-f]{64}',str(sub.get('proof','')))):
                raise ValueError('invalid dependency substitution')
            if sub['source'] not in index:
                raise ValueError('unknown substitution source')
            if sub.get('agent') is not None and plan_agent and sub['agent']!=plan_agent:
                raise ValueError('wrong agent substitution')
            if sub.get('sourceDigest') is not None and sub['sourceDigest']!=index[sub['source']]['digest']:
                raise ValueError('stale substitution source digest')
            rep=sub.get('replacement')
            if rep is not None and (not isinstance(rep,str) or rep not in index):
                raise ValueError('invalid substitution replacement')
            if sub.get('replacementDigest') is not None and (not rep or sub['replacementDigest']!=index[rep]['digest']):
                raise ValueError('stale substitution replacement digest')
            substitutions[(sub['source'],sub['reference'])]={'replacement':rep,'proof':sub['proof']}

    prov_reason_counts=Counter()
    prov_cat_counts=Counter()
    for name,entry in index.items():
        refs=entry.pop('refs');literal=entry.pop('literal')
        if name in py_meta:
            py_imports,py_script_refs,py_host_paths=py_meta[name]
            res=resolve_python_dependencies(name,py_imports,py_script_refs,py_host_paths,index,labels,path_mappings,substitutions,py_exports,home_resolved,used_subs)
            entry['helpers']=res['required']
            entry['packageInits']=res['packageInits']
            entry['resolution']=res
            if res['ambiguous']:entry['flags'].append('ambiguous')
            if res['unresolvedRequired']:entry['flags'].append('missing')
            if res['hostPaths']:entry['flags'].append('hostPath')
            if res['substitutions']:entry['flags'].append('substitutedDependency')
            entry['flags']=sorted(set(entry['flags']))
        elif name.endswith('.sh'):
            res=resolve_shell_refs(name,raw_texts[name],index,labels,path_mappings,substitutions,home_resolved,used_subs)
            entry['helpers']=res['required']
            entry['packageInits']=[]
            entry['resolution']=res
            if res['ambiguous']:entry['flags'].append('ambiguous')
            if res['unresolvedRequired']:entry['flags'].append('missing')
            if res['hostPaths']:entry['flags'].append('hostPath')
            if res['substitutions']:entry['flags'].append('substitutedDependency')
            entry['flags']=sorted(set(entry['flags']))
        else:
            edges=set(); unresolved=[]; amb={}; applied_subs=[]; prov=[]
            for f in sorted(refs):
                sub_key=(name,f)
                if sub_key in substitutions:
                    sub=substitutions[sub_key]
                    used_subs.add(sub_key)
                    if sub['replacement']:
                        edges.add(sub['replacement'])
                        prov.append({'importer':name,'reference':f,'importType':'literal','level':0,'target':sub['replacement'],'reason':'reviewed-substitution','category':'substitution'})
                    applied_subs.append({'reference':f,'replacement':sub['replacement'],'proof':sub['proof']})
                    continue
                choices=labels.get(f,[])
                sibling=str(Path(name).with_name(f).as_posix())
                scoped=[c for c in choices if _in_same_scope(name,c)]
                if sibling in choices:
                    edges.add(sibling)
                    prov.append({'importer':name,'reference':f,'importType':'literal','level':0,'target':sibling,'reason':'sibling-literal','category':'required'})
                elif len(choices)>1 and len(scoped)!=1:
                    entry['flags'].append('ambiguous')
                    amb[f]=sorted(choices)
                elif len(scoped)==1:
                    edges.add(scoped[0])
                    prov.append({'importer':name,'reference':f,'importType':'literal','level':0,'target':scoped[0],'reason':'scoped-literal','category':'required'})
                elif not choices and f in literal:
                    entry['flags'].append('missing')
                    unresolved.append(f)
            entry['helpers']=sorted(edges-{name})
            entry['packageInits']=[]
            entry['resolution']={'required':entry['helpers'],'packageInits':[],'optional':[],'unresolvedRequired':sorted(set(unresolved)),'unresolvedOptional':[],'ambiguous':amb,'hostPaths':[],'substitutions':applied_subs,'provenance':prov}
            if applied_subs:entry['flags'].append('substitutedDependency')
            entry['flags']=sorted(set(entry['flags']))
        for p_item in entry.get('resolution',{}).get('provenance',[]):
            prov_reason_counts[p_item['reason']]+=1
            prov_cat_counts[p_item['category']]+=1
    if substitutions and len(used_subs)!=len(substitutions):
        raise ValueError('unused or mismatched substitution')
    reviewed_modules(home,plan,index,trees)
    fan=Counter(); contracts=[]; inactive=[]; active=Counter(); usage=observations or {}
    if len({str(j.get('id')) for j in jobs})!=len(jobs):raise ValueError('duplicate jobs')
    for j in jobs:
        if not j.get('enabled',True) or j.get('state') in ('paused','completed'):
            counts['inactiveJobs']+=1
            inactive.append(dict(id=fingerprint(['job',j.get('id')]),revision=definition_revision(j,{}),disposition='inactive'))
            continue
        script=j.get('script') or ''
        entry='scripts/'+script.removeprefix('scripts/') if script else ''
        todo=[entry] if entry in index else []
        traversed=set(); seen=set(); tags=set()
        while todo:
            name=todo.pop()
            if name in traversed:continue
            traversed.add(name)
            seen.add(name)
            tags.update(index[name]['flags'])
            for pin in index[name].get('packageInits',[]):
                if pin in index:
                    seen.add(pin)
                    tags.update(index[pin]['flags'])
            todo.extend(index[name]['helpers'])
        if entry and not seen:tags.add('missing')
        if script and (Path(script).is_absolute() or '..' in Path(script).parts):tags.add('missing')
        if len(seen)>1:tags.add('helper')
        if entry and 'originalMarker' in index.get(entry,{}).get('flags',[]):tags.add('primaryMarker')
        if not entry:tags.add('promptOnly')
        if re.search(FEATURES['legacy'],str(j.get('prompt','')),re.I):tags.add('legacy-unknown')
        if j.get('skills'):tags.add('skillReview')
        if not j.get('no_agent'):tags.add('modelAssisted')
        if j.get('failure_deliver'):tags.add('failureRoute')
        sch=j.get('schedule',{})
        if sch.get('expr') and not (sch.get('tz') or sch.get('timezone')):tags.add('zoneReview')
        if 0<int(sch.get('minutes') or 0)<15:tags.add('frequent')
        dest=str(j.get('deliver','')).lower()
        dest=next((v for v in ['local','discord','telegram','imessage','photon','bluebubbles'] if re.match('^'+v+r'($|:)',dest)),'unknown')
        if dest in ('imessage','photon','bluebubbles'):tags.add('legacy-route')
        if j.get('origin'):tags.add('originRoute')
        if dest in ('local','unknown') and tags.intersection({'deliveryCall','outbound','legacySendCall'}):tags.add('hiddenDelivery')
        if j.get('enabled_toolsets') or j.get('disabled_toolsets'):tags.add('toolset')
        if j.get('model'):tags.add('modelPin')
        fan.update(seen);active.update(tags)
        id_=fingerprint(['job',j.get('id')])
        dep_summary={
            'unresolvedRequired':sorted({r for f in seen for r in index[f].get('resolution',{}).get('unresolvedRequired',[])}),
            'unresolvedOptional':sorted({r for f in seen for r in index[f].get('resolution',{}).get('unresolvedOptional',[])}),
            'ambiguous':sorted({f'{f}:{k}' for f in seen for k in index[f].get('resolution',{}).get('ambiguous',{})}),
            'hostPaths':sorted({hp for f in seen for hp in index[f].get('resolution',{}).get('hostPaths',[])}),
            'substitutions':[{'file':f,**s} for f in sorted(seen) for s in index[f].get('resolution',{}).get('substitutions',[])],
        }
        job_prov=[
            p_item
            for f in sorted(traversed)
            for p_item in index[f].get('resolution',{}).get('provenance',[])
            if p_item['target'] in seen
        ]
        job_prov.sort(key=lambda x:(x['importer'],x['reference'],x['target'],x['reason'],x['category']))
        contracts.append({'id':id_,'revision':definition_revision(j,{k:index[k]['digest'] for k in sorted(seen)}),
            'entry':entry,'deliveryEvidence':trace_delivery(entry,index,graphs,tags),'closure':sorted(seen),'flags':sorted(tags),'dependencySummary':dep_summary,'dependencyProvenance':job_prov,'destination':dest,'schedule':{k:sch[k] for k in ('expr','tz','minutes','kind','timezone') if k in sch},
            'lastOk':j.get('last_status')=='ok','sourceSuccesses':usage.get(id_,0),'disposition':'suspended'})
    for k,v in index.items():
        v['id']=fingerprint(['file',k])
        v['jobs']=fan[k]
        v['uses']=usage.get(v['id'],0)
        v['activity']='observed' if v['uses'] else 'scheduled' if v['jobs'] else 'unknown'
    if safe(jobfile)!=raw or any(fingerprint(safe(home/k))!=v['digest'] for k,v in index.items()):raise ValueError('source changed')
    summary={'scannerVersion':SCANNER_VERSION,'counts':dict(counts),'registrations':dict(calls),'jobs':len(contracts),'dependencies':dict(active),'reachable':sum(v>0 for v in fan.values()),'maxFanout':max(fan.values(),default=0),'omissions':dict(omissions),'provenanceCounts':{'byReason':dict(sorted(prov_reason_counts.items())),'byCategory':dict(sorted(prov_cat_counts.items()))}}
    if aggregate:return summary
    binding=fingerprint(plan) if plan else None
    definitions=sorted((c['id'],c['revision']) for c in contracts+inactive)
    raw_job_defs=sorted((fingerprint(['job',j.get('id')]),definition_revision(j,{})) for j in jobs)
    files={k:v['digest'] for k,v in index.items()}
    source_content_fp=fingerprint([sorted(files.items()),raw_job_defs])
    return {'privatePreservation':True,'scannerVersion':SCANNER_VERSION,'sourceContentFingerprint':source_content_fp,'binding':binding,'observation':fingerprint(jobs),'agent':plan['agent'] if plan else None,
            'unsettled':sum(bool(j.get('fire_claim') or j.get('last_delivery_unverified')) for j in jobs),'fingerprint':fingerprint([definitions,files,binding]),'inactive':inactive,'summary':summary,'jobs':contracts,'files':index}

if __name__=='__main__':
    try:
        import platform
        if sys.argv[1]=='aggregate':print(json.dumps(scan(sys.argv[2])))
        elif sys.argv[1] in ('review','services','mapped'):
            os.umask(0o077)
            if sys.argv[1]=='mapped':
                plan=json.loads(safe(Path(sys.argv[4])))
                if not plan or not (plan.get('roots') or plan.get('pathMappings') or plan.get('substitutions')):raise ValueError('missing map')
                data=capture(sys.argv[2],plan=plan)
                if len(sys.argv)>5:data=attach_services(data,Path(sys.argv[5]),json.loads(safe(Path(sys.argv[6]))) if len(sys.argv)>6 else {})
            elif sys.argv[1]=='services':
                data=attach_services(capture(sys.argv[2]),Path(sys.argv[4]),json.loads(safe(Path(sys.argv[5]))) if len(sys.argv)>5 else {})
            else:
                data=capture(sys.argv[2],json.loads(safe(Path(sys.argv[4]))) if len(sys.argv)>4 else None)
            with open(sys.argv[3],'x',encoding='utf8') as fp:json.dump(data,fp,ensure_ascii=False)
            print(json.dumps(data['summary']))
        else:raise ValueError()
    except Exception:
        sys.exit('Discovery failed. Check frozen inputs, profile isolation and unused private output.')
