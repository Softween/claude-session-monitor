/** The Sessions panel page: markup, styles and the inline script that draws the posted payloads. */
import { nonceStr } from "./nonce";

export function sessionsHtml(): string {
  const nonce = nonceStr();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  * { box-sizing: border-box; }
  body { font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); padding: 0; margin: 0; }
  .num { font-family: var(--vscode-editor-font-family, monospace); font-size: 11px;
    font-variant-numeric: tabular-nums; white-space: nowrap; }
  /* Top strip: provider filter on the left, machine totals on the right. */
  .top { display:flex; align-items:center; gap:4px; padding:5px 12px 3px; }
  .pfilter { border:0; background:transparent; color:var(--vscode-descriptionForeground); border-radius:999px;
    padding:2px 8px; font:inherit; font-size:11px; cursor:pointer; }
  .pfilter:hover { color:var(--vscode-foreground); }
  .pfilter.active { color:var(--vscode-foreground); background:var(--vscode-badge-background, rgba(127,127,127,.25)); }
  .projrow { flex-wrap:wrap; padding-top:0; }
  .pfilter.proj.active, .ptag { color:var(--pc, var(--vscode-foreground)); }
  .ptag { font-weight:600; }
  .totals { margin-left:auto; font-size:10px; color: var(--vscode-descriptionForeground); white-space:nowrap; }
  .health { padding:2px 12px 6px; color:var(--vscode-descriptionForeground); font-size:10px; line-height:1.4; }
  /* Group header: quiet label + count; a chevron only when it is collapsible. */
  .ghead { display:flex; align-items:center; gap:6px; width:100%; padding:7px 12px 2px; border:0; background:transparent;
    color: var(--vscode-descriptionForeground); font:inherit; font-size:10px; font-weight:600; text-transform:uppercase;
    letter-spacing:.08em; text-align:left; cursor:default; }
  .ghead.fold { cursor:pointer; }
  .ghead.fold:hover { color: var(--vscode-foreground); }
  .ghead .n { font-weight:400; opacity:.7; }
  .ghead .chev { margin-left:auto; font-size:9px; opacity:.6; }
  /* Row = one line: state dot · title (model · dir muted inline) · tokens · age
     (actions replace the age on hover). The hairline under the row is this chat's
     share of the machine's 5h total — who is eating the limit reads as geometry.
     Kept to one line so the list stays short; the usage view below is the main event. */
  .row { position:relative; display:grid; grid-template-columns: 14px minmax(0,1fr) auto auto;
    column-gap:8px; align-items:center; padding:3px 12px 4px; cursor:pointer; }
  .row.multi { grid-template-columns: 14px minmax(0,1fr) auto auto auto auto; }
  .row.multi .right { min-width:24px; justify-content:flex-end; } /* the computer names line up */
  .mac { grid-row:1; min-width:54px; padding:0 5px; border:1px solid var(--vscode-widget-border, rgba(127,127,127,.35)); border-radius:3px;
    font-size:10px; line-height:15px; text-align:center; white-space:nowrap; color: var(--vscode-descriptionForeground); }
  .acct { grid-row:1; max-width:88px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:10px; color: var(--vscode-descriptionForeground); }
  .mac .works { color: var(--vscode-foreground); }
  .mac .tabon { color: var(--vscode-descriptionForeground); }
  .mac.own { color: var(--vscode-charts-orange, #d18616); border-color: currentColor; }
  .row:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.12)); }
  .row:focus { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: -1px; }
  .row.ended { opacity: .5; }
  .dot { grid-row:1; justify-self:center; width:7px; height:7px; border-radius:50%; }
  .dot.stale { box-shadow: 0 0 0 2px color-mix(in srgb, var(--vscode-charts-yellow, #e6b800) 35%, transparent); }
  .mark { grid-row:1; justify-self:center; font-size:11px; line-height:1; }
  .mark.late { border-radius:50%; box-shadow: 0 0 0 2px color-mix(in srgb, var(--vscode-charts-red, #f14c4c) 60%, transparent); }
  .title { grid-row:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .right { grid-row:1; display:flex; align-items:center; gap:2px; color: var(--vscode-descriptionForeground); }
  .meta { font-size:11px; color: var(--vscode-descriptionForeground); }
  .meta .sub { color: var(--vscode-foreground); opacity:.85; }
  .meta .hot { color: var(--vscode-charts-red, #f14c4c); }
  .tok { grid-row:1; color: var(--vscode-descriptionForeground); }
  .tok b { font-weight:500; color: var(--vscode-foreground); }
  .tokbar { position:absolute; left:12px; bottom:0; height:2px; border-radius:1px;
    background: var(--vscode-charts-blue, #3794ff); opacity:.4; }
  .tokbar.hog { background: var(--vscode-charts-yellow, #e6b800); opacity:.9; }
  .acts { display:none; gap:2px; }
  .row:hover .acts, .row:focus-within .acts { display:flex; }
  .row:hover .age, .row:focus-within .age { display:none; }
  .act { border:0; background:transparent; color: var(--vscode-descriptionForeground);
    cursor:pointer; font-size:11px; line-height:1; padding:2px 4px; border-radius:3px; }
  .act:hover { background: var(--vscode-toolbar-hoverBackground, rgba(127,127,127,.25)); color: var(--vscode-foreground); }
  .empty { padding: 14px 12px; color: var(--vscode-descriptionForeground); line-height:1.5; }
  @media (prefers-reduced-motion: no-preference) { .tokbar { transition: width .5s ease; } }
</style>
</head>
<body>
  <div id="root" aria-live="polite"><div class="empty">Loading Claude and Codex sessions…</div></div>
<script nonce="${nonce}">
const vscodeApi = acquireVsCodeApi();
const GCOLOR = {
  limited: 'var(--vscode-charts-red, #f14c4c)',
  waiting: 'var(--vscode-charts-yellow, #e6b800)',
  done: 'var(--vscode-charts-blue, #3794ff)',
  background: 'var(--vscode-charts-purple, #b180d7)',
  working: 'var(--vscode-charts-green, #4caf50)',
  ended: 'var(--vscode-disabledForeground, #888)',
  unknown: 'var(--vscode-disabledForeground, #888)'
};
const MARK = { done:'✅', pending:'⏳', blocked:'🟡' };
const MARK_LABEL = { done:'done, safe to close', pending:'waiting on a background job', blocked:'needs your decision' };
// Ended and unknown sessions are the long tail; they fold to one line by default.
const FOLDABLE = { ended:true, unknown:true };
const saved = vscodeApi.getState() || {};
let folded = saved.folded || { ended:true, unknown:true };
let last = null;
function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function fmtAge(ms){
  if(!ms) return '';
  const s = Math.max(0, Math.round((Date.now()-ms)/1000));
  if(s<60) return s+'s';
  if(s<3600) return Math.floor(s/60)+'m';
  if(s<172800) return Math.floor(s/3600)+'h';
  return Math.floor(s/86400)+'d';
}
function fmtMb(mb){ return mb >= 1024 ? (mb/1024).toFixed(1)+'GB' : mb+'MB'; }
const PCOLOR = ['var(--vscode-charts-blue)','var(--vscode-charts-orange)','var(--vscode-charts-green)','var(--vscode-charts-purple)','var(--vscode-charts-yellow)','var(--vscode-charts-red)'];
function projectStrip(p){
  if(!p) return '';
  const chip = (key, label, i, n) => '<button class="pfilter proj'+(p.filter===key?' active':'')+'" data-project="'+esc(key)+'" aria-pressed="'+(p.filter===key)+'"'
    + (i>=0?' style="--pc:'+PCOLOR[i % PCOLOR.length]+'"':'')+'>'+esc(label)+' '+n+'</button>';
  let total = 0;
  for(const k in p.counts) total += p.counts[k];
  return '<div class="top projrow" role="toolbar" aria-label="Session project filter" data-testid="csm-project-filter">'
    + chip('all','All projects',-1,total)
    + p.names.map((n,i)=>chip(n,n,i,p.counts[n]||0)).join('')
    + chip('other','other',-1,p.counts.other||0)
    + '</div>';
}
function machineStrip(m){
  if(!m) return '';
  const chip = (key, label, n) => '<button class="pfilter'+(m.filter===key?' active':'')+'" data-machine="'+esc(key)+'" aria-pressed="'+(m.filter===key)+'">'+esc(label)+' '+n+'</button>';
  return '<div class="top projrow" role="toolbar" aria-label="Session computer filter" data-testid="csm-machine-filter">'
    + chip('all','All Macs',m.names.reduce((n,k)=>n+(m.counts[k]||0),0))
    + m.names.map((k)=>chip(k,k,m.counts[k]||0)).join('')
    + '</div>';
}
function metaLine(r){
  const bits = [];
  const due = r.due ? 'bitiş '+r.due : '';
  if(r.late) bits.push('<span class="hot">'+esc(r.watch ? 'late · '+r.watch : due ? 'late · '+due : 'late')+'</span>');
  const extra = [r.late ? '' : r.watch || due, r.sub, r.reset ? ('reset '+r.reset) : ''].filter(Boolean).join(' · ');
  if(extra) bits.push('<span class="sub">'+esc(extra)+'</span>');
  if(r.model) bits.push(esc(r.model)+(r.effort?' · '+esc(r.effort):''));
  else bits.push(esc(r.providerLabel));
  if(r.project && !r.who) bits.push('<span class="ptag" style="--pc:'+PCOLOR[r.projectIdx % PCOLOR.length]+'">'+esc(r.project)+'</span>');
  else if(r.dir && !r.who) bits.push(esc(r.dir));
  if(r.cpuHog && r.cpu!=null) bits.push('<span class="hot">cpu '+r.cpu+'%</span>');
  if(r.rssMb!=null && r.rssMb>=1024) bits.push(esc(fmtMb(r.rssMb)));
  return bits.join(' · ');
}
function rowHtml(r, gkey){
  const meta = metaLine(r);
  const acts = (r.canTranscript?'<button class="act" data-act="transcript" title="Open transcript" aria-label="Open transcript">▤</button>':'')
    + (r.ended
        ? '<button class="act" data-act="remove" title="Remove from list" aria-label="Remove from list">✕</button>'
        : r.closeOn
        ? '<button class="act" data-act="closeAway" data-testid="csm-row-close" title="Close on '+esc(r.closeOn)+': ends the session and its tab" aria-label="Close on '+esc(r.closeOn)+': ends the session and its tab">✕</button>'
        : (r.canKill
            ? '<button class="act" data-act="kill" title="Kill process (SIGTERM)" aria-label="Kill process">⊘</button>'
            : (r.canResume?'<button class="act" data-act="resume" title="Resume in terminal" aria-label="Resume in terminal">↻</button>':'')));
  const own = !!last.machines && r.machine === last.machines.names[0];
  const who = r.who ? '<span class="ptag"'+(r.projectIdx>=0?' style="--pc:'+PCOLOR[r.projectIdx % PCOLOR.length]+'"':'')+'>'+esc(r.who)+'</span>' : '';
  return '<div class="row'+(r.ended?' ended':'')+(r.machine||last.accounts?' multi':'')+'" role="row" tabindex="0" data-id="'+esc(r.id)+'" title="'+esc(r.tip)+'">'
    + (r.closing
        ? '<span class="mark'+(r.late?' late':'')+'" role="img" aria-label="'+(r.late?esc(r.late):MARK_LABEL[r.closing])+'" title="'+esc((r.late?r.late+' · ':'')+MARK[r.closing]+' '+r.closingText)+'">'+MARK[r.closing]+'</span>'
        : '<span class="dot'+(r.stale?' stale':'')+'" style="background:'+GCOLOR[gkey]+'"></span>')
    + '<span class="title">'+who+esc(r.title.slice(r.who.length))+(meta?' <span class="meta">· '+meta+'</span>':'')+'</span>'
    + '<span class="tok num">'+(r.tokens ? '<b>'+esc(r.tokens)+'</b>'+(r.share>=1?' · '+r.share+'%':'') : '')+'</span>'
    + (last.accounts?'<span class="acct" data-testid="csm-row-account">'+esc(r.account)+'</span>':'')
    + (r.machine?'<span class="mac'+(own?' own':'')+'" data-testid="csm-row-machine">'+esc(r.machine)+(r.worksOn?'<span class="works" data-testid="csm-row-works"> → '+esc(r.worksOn)+'</span>':'')+(r.tabOn?'<span class="tabon" data-testid="csm-row-tab"> · tab on '+esc(r.tabOn)+'</span>':'')+'</span>':'')
    + '<span class="right"><span class="num age" data-last="'+r.lastMs+'">'+fmtAge(r.lastMs)+'</span><span class="acts">'+acts+'</span></span>'
    + (r.tokens?'<i class="tokbar'+(r.hog?' hog':'')+'" style="width:calc((100% - 24px) * '+Math.min(100,Math.max(2,r.share))/100+')"></i>':'')
    + '</div>';
}
function render(){
  if(!last) return;
  const root = document.getElementById('root');
  let h = '';
  const enabled = new Set((last.health||[]).map(x=>x.provider));
  const pf = last.providerFilter || 'all';
  const pill = (key, label, n) => '<button class="pfilter'+(pf===key?' active':'')+'" data-provider="'+key+'" aria-pressed="'+(pf===key)+'">'+label+' '+n+'</button>';
  const totals = [];
  if(last.totalCpu != null) totals.push((last.machines?esc(last.machines.names[0])+' ':'')+'CPU '+last.totalCpu+'%');
  if(last.totalRss != null) totals.push(esc(fmtMb(last.totalRss)));
  if(last.filter) totals.push('⧩ '+esc(last.filter));
  h += '<div class="top" role="toolbar" aria-label="Session provider filter">'
    + pill('all','All',last.providerCounts.all)
    + (enabled.has('claude')?pill('claude','Claude',last.providerCounts.claude):'')
    + (enabled.has('codex')?pill('codex','Codex',last.providerCounts.codex):'')
    + (totals.length?'<span class="totals num">'+totals.join(' · ')+'</span>':'')
    + '</div>';
  h += machineStrip(last.machines) + projectStrip(last.projects);
  const health = (last.health||[]).filter(x=>x.state!=='ready' && x.message);
  if(health.length) h += '<div class="health">'+health.map(x=>'<div><b>'+esc(x.provider==='codex'?'Codex':'Claude')+':</b> '+esc(x.message)+'</div>').join('')+'</div>';
  if(last.machineNote) h += '<div class="health" data-testid="csm-machine-note">'+esc(last.machineNote)+'</div>';
  if(!last.groups.length){
    h += '<div class="empty">'+esc(last.emptyMessage || 'No recent agent sessions.')+'</div>';
    root.innerHTML = h;
    return;
  }
  for(const g of last.groups){
    const fold = !!FOLDABLE[g.key];
    const closed = fold && folded[g.key];
    h += (fold?'<button type="button" class="ghead fold" data-group="'+g.key+'" aria-expanded="'+(!closed)+'">':'<div class="ghead">')
      + esc(g.label)+' <span class="n">'+g.count+'</span>'
      + (fold?'<span class="chev">'+(closed?'▸':'▾')+'</span>':'')
      + (fold?'</button>':'</div>');
    if(closed) continue;
    for(const r of g.rows) h += rowHtml(r, g.key);
  }
  root.innerHTML = h;
}
document.getElementById('root').addEventListener('click', (ev) => {
  let el = ev.target;
  while(el && el !== ev.currentTarget && !(el.classList && (el.classList.contains('pfilter') || el.classList.contains('act') || el.classList.contains('row') || el.classList.contains('fold')))) el = el.parentElement;
  if(!el || el === ev.currentTarget) return;
  if(el.classList.contains('pfilter')){
    if(el.dataset.machine) vscodeApi.postMessage({ type: 'filterMachine', id: el.dataset.machine });
    else if(el.dataset.project) vscodeApi.postMessage({ type: 'filterProject', id: el.dataset.project });
    else vscodeApi.postMessage({ type: 'filterProvider', id: el.dataset.provider });
    return;
  }
  if(el.classList.contains('fold')){
    folded[el.dataset.group] = !folded[el.dataset.group];
    vscodeApi.setState({ folded });
    render();
    return;
  }
  if(el.classList.contains('act')){
    const row = el.closest('.row');
    if(row) vscodeApi.postMessage({ type: el.dataset.act, id: row.dataset.id });
    ev.stopPropagation();
    return;
  }
  vscodeApi.postMessage({ type: 'open', id: el.dataset.id });
});
document.getElementById('root').addEventListener('keydown', (ev) => {
  if(ev.key !== 'Enter' && ev.key !== ' ') return;
  const row = ev.target && ev.target.classList && ev.target.classList.contains('row') ? ev.target : null;
  if(row){ vscodeApi.postMessage({ type: 'open', id: row.dataset.id }); ev.preventDefault(); }
});
window.addEventListener('message', e => { if(e.data && e.data.type === 'update'){ last = e.data; render(); } });
setInterval(() => {
  for(const el of document.querySelectorAll('.age[data-last]')){
    el.textContent = fmtAge(Number(el.dataset.last));
  }
}, 1000);
</script>
</body>
</html>`;
}
