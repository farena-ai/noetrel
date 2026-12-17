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

def reviewed_modules(home,plan,index,trees):
    if not plan:return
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
                if file.suffix=='.py':
                    try:
                        tree=ast.parse(text)
                        trees[name]=tree
                        graphs[name]=callable_graph(tree)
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
                refs=set(re.findall(r'(?<![\w.-])([\w.-]+\.(?:py|sh|js|mjs|scpt|ts))\b',text))
                literal=set(refs)
                refs.update(x.split('.')[-1]+'.py' for x in imports)
                labels[f].append(name)
                index[name]={'digest':fingerprint(b),'flags':sorted(flags),'register':regs,'refs':refs,'literal':literal,'imports':sorted(imports)}
    for name,entry in index.items():
        refs=entry.pop('refs');literal=entry.pop('literal')
        edges=set()
        for f in refs:
            choices=labels.get(f,[])
            sibling=str(Path(name).with_name(f).as_posix())
            if sibling in choices:edges.add(sibling)
            elif len(choices)==1:edges.add(choices[0])
            elif len(choices)>1:entry['flags'].append('ambiguous')
            elif not choices and f in literal:entry['flags'].append('missing')
        entry['helpers']=sorted(edges-{name})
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
        seen=set(); tags=set()
        while todo:
            name=todo.pop()
            if name in seen:continue
            seen.add(name)
            tags.update(index[name]['flags'])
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
        contracts.append({'id':id_,'revision':definition_revision(j,{k:index[k]['digest'] for k in sorted(seen)}),
            'entry':entry,'deliveryEvidence':trace_delivery(entry,index,graphs,tags),'closure':sorted(seen),'flags':sorted(tags),'destination':dest,'schedule':{k:sch[k] for k in ('expr','tz','minutes','kind','timezone') if k in sch},
            'lastOk':j.get('last_status')=='ok','sourceSuccesses':usage.get(id_,0),'disposition':'suspended'})
    for k,v in index.items():
        v['id']=fingerprint(['file',k])
        v['jobs']=fan[k]
        v['uses']=usage.get(v['id'],0)
        v['activity']='observed' if v['uses'] else 'scheduled' if v['jobs'] else 'unknown'
    if safe(jobfile)!=raw or any(fingerprint(safe(home/k))!=v['digest'] for k,v in index.items()):raise ValueError('source changed')
    summary={'counts':dict(counts),'registrations':dict(calls),'jobs':len(contracts),'dependencies':dict(active),'reachable':sum(v>0 for v in fan.values()),'maxFanout':max(fan.values(),default=0),'omissions':dict(omissions)}
    if aggregate:return summary
    binding=fingerprint(plan) if plan else None
    definitions=sorted((c['id'],c['revision']) for c in contracts+inactive)
    files={k:v['digest'] for k,v in index.items()}
    return {'privatePreservation':True,'binding':binding,'observation':fingerprint(jobs),'agent':plan['agent'] if plan else None,
            'unsettled':sum(bool(j.get('fire_claim') or j.get('last_delivery_unverified')) for j in jobs),'fingerprint':fingerprint([definitions,files,binding]),'inactive':inactive,'summary':summary,'jobs':contracts,'files':index}

if __name__=='__main__':
    try:
        import platform
        if sys.argv[1]=='aggregate':print(json.dumps(scan(sys.argv[2])))
        elif sys.argv[1] in ('review','services','mapped'):
            os.umask(0o077)
            if sys.argv[1]=='mapped':
                plan=json.loads(safe(Path(sys.argv[4])))
                if not plan or not plan.get('roots'):raise ValueError('missing map')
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
