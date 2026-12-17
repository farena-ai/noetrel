import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { openQueue, sealQueue } from './records.ts';
import { decide, type Queue, type Decision } from './recovery.ts';
import { inventory, priority } from './inventory.ts';
import { digest } from './vault.ts';

const words = {
  en: 'Evidence review|Unlock|Operator code|Lock|Review later|Exclude|Undo|Accept passage|Confirm new statement|New owner statement|Source|Evidence|Prior uses|Previous|Next|All|Reviewed|Pending|No entries|Held. Check access or decision.|Batch|Show batch|Claim|Action|of|Review status|Original sources|Private session|No evidence|Decision saved|Keep sealed|Retire|Pending only|All sources|Affected records|Separate statement|Direct|Alternate|Missing|Absent|Priority|Keep the original sealed and add a new private statement|Admit linked report|New project statement|Project workspace|Source assertion · unverified',
  es: 'Revisión de pruebas|Abrir|Código de operador|Bloquear|Revisar después|Excluir|Deshacer|Aceptar pasaje|Confirmar declaración|Nueva declaración|Fuente|Pruebas|Usos previos|Anterior|Siguiente|Todo|Revisado|Pendiente|Sin entradas|Revise el acceso o la decisión.|Lote|Mostrar lote|Afirmación|Acción|de|Estado de revisión|Fuentes originales|Sesión privada|Sin pruebas|Decisión guardada|Conservar sellado|Retirar|Solo pendientes|Todas las fuentes|Registros afectados|Declaración aparte|Directa|Alternativa|Falta|Sin clave|Prioridad|Conserva el original sellado y añade una declaración privada|Aceptar informe|Nueva declaración del proyecto|Espacio del proyecto|Fuente sin verificar',
  de: 'Belege prüfen|Entsperren|Zugangscode|Sperren|Später prüfen|Ausschließen|Rückgängig|Passage bestätigen|Neue Angabe bestätigen|Neue Angabe|Quelle|Belege|Frühere Nutzung|Zurück|Weiter|Alle|Geprüft|Offen|Keine Einträge|Zugriff oder Entscheidung prüfen.|Gruppe|Gruppe anzeigen|Aussage|Aktion|von|Prüfstatus|Originalquellen|Private Sitzung|Keine Belege|Entscheidung gespeichert|Versiegelt lassen|Ausmustern|Nur offene|Alle Quellen|Betroffene Einträge|Neue Aussage|Direkt|Alternativ|Fehlend|Ohne Schlüssel|Priorität|Original versiegelt lassen und neue private Aussage hinzufügen|Bericht zulassen|Neue Projektaussage|Projektbereich|Unbestätigte Quelle',
  fr: 'Examen des preuves|Déverrouiller|Code opérateur|Verrouiller|Revoir plus tard|Exclure|Annuler|Accepter le passage|Confirmer la déclaration|Nouvelle déclaration|Source|Preuves|Utilisations|Précédent|Suivant|Tous|Examiné|En attente|Aucune entrée|Vérifiez les droits ou la décision.|Groupe|Voir le groupe|Affirmation|Action|sur|État de révision|Sources originales|Session privée|Aucune preuve|Décision enregistrée|Garder scellé|Retirer|En attente|Toutes les sources|Éléments concernés|Déclaration distincte|Directe|Autre|Manquante|Sans clé|Priorité|Garder l’original scellé et ajouter une déclaration privée|Accepter le récit|Nouvelle déclaration du projet|Espace du projet|Source non vérifiée',
  it: 'Revisione prove|Sblocca|Codice operatore|Blocca|Rivedi dopo|Escludi|Annulla|Accetta passaggio|Conferma dichiarazione|Nuova dichiarazione|Fonte|Prove|Usi precedenti|Indietro|Avanti|Tutti|Esaminato|In attesa|Nessuna voce|Verifica accesso o decisione.|Gruppo|Mostra gruppo|Affermazione|Azione|di|Stato revisione|Fonti originali|Sessione privata|Nessuna prova|Decisione salvata|Mantieni sigillato|Ritira|Solo in sospeso|Tutte le fonti|Voci interessate|Nuova dichiarazione|Diretta|Alternativa|Mancante|Senza chiave|Priorità|Mantieni sigillato l’originale e aggiungi una nuova dichiarazione privata|Ammetti resoconto|Nuova dichiarazione di progetto|Area di progetto|Fonte non verificata',
  pt: 'Análise de evidências|Desbloquear|Código do operador|Bloquear|Revisar depois|Excluir|Desfazer|Aceitar trecho|Confirmar declaração|Nova declaração|Fonte|Evidências|Usos anteriores|Anterior|Próximo|Todos|Revisado|Pendente|Sem registros|Verifique o acesso ou a decisão.|Grupo|Mostrar grupo|Declaração|Ação|de|Estado da análise|Fontes originais|Sessão privada|Sem evidências|Decisão salva|Manter selado|Retirar|Pendentes|Todas as fontes|Registros afetados|Declaração separada|Direta|Alternativa|Ausente|Sem chave|Prioridade|Manter o original selado e adicionar uma declaração privada|Aceitar relato|Nova declaração de projeto|Espaço do projeto|Fonte não verificada',
};
function page(nonce: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Noetrel</title><style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0 auto;background:#101821;color:#f8f5ed;font:16px/1.55 system-ui;max-width:1100px;padding:4vw}
header,nav,footer{display:flex;gap:12px;align-items:center;flex-wrap:wrap}header{justify-content:space-between;border-bottom:1px solid #3a4b56;padding-bottom:16px}
strong{letter-spacing:.14em;color:#87dfcb}h1{font:normal clamp(28px,4vw,46px) Georgia,serif;margin:.65em 0}
button,input,textarea,select{font:inherit;color:inherit;background:#233443;border:1px solid #475964;border-radius:9px;padding:.58em .94em;max-width:100%}
button{cursor:pointer}button:disabled{opacity:.4;cursor:default}button:hover:not(:disabled),button.primary{color:#11232d;background:#93e1d1}
:focus-visible{outline:3px solid #e9be70}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:18px;margin:22px 0}
article{min-width:0;border-radius:16px;padding:23px;background:#192735;border:1px solid #314555}p{white-space:pre-wrap;overflow-wrap:anywhere}
label,small{color:#b7cad9;font-size:.92em;display:block;margin:8px 0}textarea{width:100%}hr{border:0;border-top:1px solid #384b58}output{display:block;color:#f9cb80;margin:1em 0}
</style><header><strong>NOETREL</strong><span id="status"></span><button id="lock"></button></header><h1></h1><main></main><output role="status"></output>
<script nonce="${nonce}">
const words=${JSON.stringify(words)},lang=navigator.language.slice(0,2),labels=(words[lang]||words.en).split('|'),t=i=>labels[i];
document.documentElement.lang=words[lang]?lang:'en';
const $=s=>document.querySelector(s),main=$('main'),statusLine=$('#status'),out=$('output');
let pendingOnly=false,source='',code='',index=0,reason='',batch='',version='',pending=false,timer,epoch=0;
function el(p,tag,text){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;p.append(e);return e}
function btn(p,id,fn){const e=el(p,'button',t(id));e.onclick=fn;return e}
function lock(){
 epoch++;pendingOnly=false;source=code='';index=0;batch=reason=version='';clearTimeout(timer);main.replaceChildren();out.textContent=statusLine.textContent='';$('#lock').hidden=true;
 const f=el(main,'form'),label=el(f,'label',t(2)),i=el(label,'input');i.type='password';i.autocomplete='off';i.required=true;
 el(f,'button',t(1)).className='primary';f.onsubmit=e=>{e.preventDefault();code=i.value;i.value='';request()};i.focus()
}
async function request(decision){
 if(pending||!code)return;pending=true;const session=epoch;
 try{
 const r=await window.fetch('/review',{method:'POST',mode:'same-origin',redirect:'error',credentials:'omit',cache:'no-store',headers:{'Content-Type':'application/json','X-Review':code},body:JSON.stringify({index,reason,batch,version,decision,pendingOnly,source})});
 if(!r.ok)throw Error();const data=await r.json();if(session!==epoch)return;
 clearTimeout(timer);timer=setTimeout(lock,180000);main.replaceChildren();$('#lock').hidden=false;
 const {item:x,total,done,count,counts,state}=data;version=data.version;index=data.index;
 statusLine.textContent=data.agent+'   ·   '+done+' / '+count+' '+t(16);
 out.textContent=decision?t(29):'';
 const nav=el(main,'nav'),filter=el(nav,'select');filter.setAttribute('aria-label',t(25));
 el(filter,'option',t(15)).value='';for(const [k,n] of Object.entries(counts))el(filter,'option',k+' · '+n).value=k;
 const sources=el(nav,'select');sources.setAttribute('aria-label',t(33));el(sources,'option',t(33)).value='';
 for(const [k,n] of Object.entries(data.inventory.sources)){const ix=['direct','alternate','missing','absent'].indexOf(k);el(sources,'option',(ix<0?k:t(36+ix))+' · '+n).value=k}
 sources.value=source;sources.onchange=()=>{source=sources.value;index=0;batch='';request()};
 const only=btn(nav,pendingOnly?15:32,()=>{pendingOnly=!pendingOnly;index=0;request()});only.setAttribute('aria-pressed',String(pendingOnly))
 filter.value=reason;filter.onchange=()=>{reason=filter.value;index=0;batch='';request()};
 btn(nav,13,()=>{index--;request()}).disabled=index===0;el(nav,'span',(total?index+1:0)+' '+t(24)+' '+total);
 btn(nav,14,()=>{index++;request()}).disabled=index+1>=total;
 if(!x){el(main,'p',t(18));return}
 btn(nav,batch?15:21,()=>{batch=batch?'':x.batch;index=0;reason='';request()});
 const grid=el(main,'section'),left=el(grid,'article'),right=el(grid,'article');
 el(left,'strong',t(22));el(left,'small',t(34)+' · '+data.impact+' · '+t(40)+' '+data.priority);el(left,'small',[x.scope,x.subject.slice(0,10),x.reason].join(' · '));
 if(!x.claim&&x.assertion)el(left,'small',t(45));
 el(left,'p',x.claim||x.assertion?.text||'—');el(left,'small',t(12)+' '+x.uses+' · '+(x.when?new Date(x.when).toLocaleString():'—'));
 el(left,'small',[x.context,x.speaker,...x.warnings].filter(Boolean).join(' · '));
 el(right,'strong',t(26));const submit=(action,extra={})=>request({ref:x.ref,action,...extra});
 if(!x.evidence.length)el(right,'p',t(28));
 for(const e of x.evidence){
 el(right,'small',[e.kind,e.relation,e.range?.join('–'),e.session?.slice(0,10)].filter(Boolean).join(' · '));el(right,'p',e.quote);
 if(!state&&['anchored','explicit'].includes(x.reason)&&e.relation==='phrase')btn(right,7,()=>submit('accept',{proof:e.key})).className='primary';
 el(right,'hr')
 }
 if(state){el(left,'p',t(23)+' · '+state);btn(left,6,()=>submit('undo'))}
 else if(x.reason==='linked'){if(x.claim)btn(left,42,()=>submit('admit'));btn(left,30,()=>submit('retain'))}
 else {
 if(x.reason==='context'&&x.scope==='task_private'&&!x.context){
 const w=el(el(left,'label',t(44)),'input'),v=el(el(left,'label',t(43)),'textarea');v.spellcheck=false;w.autocomplete='off';
 btn(left,43,()=>{if(w.value.trim()&&v.value.trim())submit('replace-task',{context:w.value.trim(),correction:v.value.trim()})})}

 const separate=!x.claim&&['context','binding','unavailable'].includes(x.reason)&&x.active!==false;
 if(x.claim||separate){const label=el(left,'label',t(separate?41:9)),input=el(label,'textarea');input.rows=3;input.maxLength=2000;input.spellcheck=false;
 btn(left,separate?35:8,()=>{if(input.value.trim())submit(separate?'statement':'confirm',{correction:input.value})})}
 const f=el(main,'footer');btn(f,4,()=>submit('defer'));btn(f,30,()=>submit('retain'));btn(f,31,()=>submit('retire'));btn(f,5,()=>submit('reject'))
 }
 }catch{if(session===epoch){lock();out.textContent=t(19)}}finally{pending=false;if(decision&&pendingOnly&&session===epoch)request()}
}
$('h1').textContent=t(0);$('#lock').textContent=t(3);$('#lock').onclick=lock;
addEventListener('pagehide',lock);document.addEventListener('visibilitychange',()=>{if(document.hidden)lock()});lock()
</script></html>`;
}
export function resumeReview(q: Queue, key: string, bytes: Buffer): Decision[] {
  const journal = openQueue(q.agent, key, bytes);
  if (journal.agent !== q.agent || journal.fingerprint !== q.fingerprint || !Array.isArray(journal.decisions)) throw Error('Stale review');
  decide(q, journal.decisions);
  return journal.decisions;
}
export async function reviewCenter(agent: string, key: string, input: Buffer, file: string) {
  const q: Queue = openQueue(agent, key, input);
  if (q.agent !== agent || !q.fingerprint || !q.items || !file) throw Error('Invalid queue');
  const read = () => {
    if (!existsSync(file)) return;
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1) throw Error('Invalid journal');
    return readFileSync(file);
  };
  const ordered = [...q.items].sort((a, b) => priority(b) - priority(a)),
    totals = inventory(q);
  const initial = read();
  let log: Decision[] = initial ? resumeReview(q, key, initial) : [],
    version = initial ? digest(initial) : 'new';
  const credential = randomBytes(24).toString('base64url');
  let address = '',
    misses = 0;
  const server = createServer(async (req, res) => {
    const nonce = randomBytes(18).toString('hex');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-" +
        nonce +
        "'; style-src 'nonce-" +
        nonce +
        "'",
    );
    const stop = () => {
      res.writeHead(403);
      res.end();
    };
    if ('http://' + req.headers.host !== address || req.socket.remoteAddress !== '127.0.0.1') return stop();
    if (req.method === 'GET' && req.url === '/') {
      res.setHeader('Content-Type', 'text/html;charset=utf-8');
      res.end(page(nonce));
      return;
    }
    if (
      req.method !== 'POST' ||
      req.url !== '/review' ||
      req.headers.origin !== address ||
      req.headers['content-type'] !== 'application/json' ||
      misses >= 10
    )
      return stop();
    if (req.headers['x-review'] !== credential) {
      misses++;
      return stop();
    }
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 12000) throw Error();
      }
      const op = JSON.parse(body);
      if (!Number.isSafeInteger(op.index) || op.index < 0) throw Error();
      const previousState = new Map(decide(q, log).decisions as [string, string][]);
      const list = ordered.filter(
        (x) =>
          (!op.source || x.sourceClass === op.source) &&
          (!op.pendingOnly || (x.reason !== 'linked' && ['defer', undefined].includes(previousState.get(x.ref)))) &&
          (!op.reason || x.reason === op.reason) &&
          (!op.batch || x.batch === op.batch),
      );
      const index = Math.max(0, Math.min(op.index, list.length - 1)),
        item = list[index];
      if (op.decision) {
        const d = op.decision;
        if (op.version !== version || !item || d.ref !== item.ref) throw Error();
        const next = log.concat({
          agent,
          fingerprint: q.fingerprint,
          ref: item.ref,
          action: d.action,
          at: Date.now(),
          proof: d.proof,
          correction: d.correction,
          context: d.action === 'replace-task' ? d.context : item.context,
          speaker: item.speaker,
        });
        decide(q, next);
        const data = sealQueue(agent, key, { agent, fingerprint: q.fingerprint, decisions: next });
        const temp = file + '.' + nonce;
        writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
        try {
          resumeReview(q, key, readFileSync(temp));
          const previous = read();
          if (version !== (previous ? digest(previous) : 'new')) throw Error();
          renameSync(temp, file);
        } finally {
          if (existsSync(temp)) unlinkSync(temp);
        }
        log = next;
        version = digest(data);
      }
      const state = new Map(decide(q, log).decisions as [string, string][]);
      const visible = item && (!item.until || item.until > Date.now()) && item.evidence.every((e) => !e.until || e.until > Date.now());
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          agent,
          index,
          total: list.length,
          version,
          counts: q.counts,
          inventory: totals,
          priority: item ? priority(item) : 0,
          impact: item ? q.items.filter((x) => x.subject === item.subject).length : 0,
          count: q.items.length,
          done: [...state.values()].filter((x) => x !== 'defer').length,
          item: visible ? item : undefined,
          state: item ? state.get(item.ref) : undefined,
        }),
      );
    } catch {
      stop();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 8;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const socket = server.address();
  if (!socket || typeof socket === 'string') throw Error();
  address = 'http://127.0.0.1:' + socket.port;
  const timeout = setTimeout(() => {
    server.close();
    server.closeAllConnections();
  }, 30 * 60000);
  timeout.unref();
  server.once('close', () => clearTimeout(timeout));
  return { address, credential, server };
}
