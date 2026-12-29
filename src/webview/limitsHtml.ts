/** The Usage Limits panel page: markup, styles and the inline script that draws the posted payloads. */
import { nonceStr } from "./nonce";

export function limitsHtml(): string {
  const nonce = nonceStr();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  * { box-sizing: border-box; }
  body { font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); padding: 8px 12px 6px; margin: 0; }
  .empty { color: var(--vscode-descriptionForeground); padding: 6px 0; line-height:1.5; }
  .num { font-family: var(--vscode-editor-font-family, monospace); font-size:11px; font-variant-numeric: tabular-nums; }
  /* One card per login/provider, separated by a hairline. Each window is a row:
     label · monochrome 4px bar · used% · reset countdown. The bar is foreground
     at half opacity; color appears only as pressure (used% amber from 70%, bar
     and used% red from 90%), so a healthy card carries no color at all. */
  .card { padding:10px 0 12px; border-top:1px solid var(--vscode-editorWidget-border, rgba(127,127,127,.25)); }
  .card:first-child { padding-top:2px; border-top:0; }
  .chead { display:flex; align-items:baseline; gap:6px; margin-bottom:7px; min-width:0; }
  .bar { display:grid; grid-template-columns: 92px minmax(0,1fr) 40px 56px; column-gap:10px; align-items:center; margin:3px 0; }
  .bar .l { font-size:11px; color: var(--vscode-descriptionForeground); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .bar .t { height:4px; border-radius:2px; overflow:hidden; background: var(--vscode-editorWidget-background, rgba(127,127,127,.2)); }
  .bar .t i { display:block; height:100%; border-radius:2px; background: var(--vscode-foreground); opacity:.5; }
  .bar .t i.bad { background: var(--vscode-charts-red, #f14c4c); opacity:1; }
  @media (prefers-reduced-motion: no-preference) { .bar .t i { transition: width .4s ease; } }
  .bar .p { text-align:right; font-weight:600; }
  .bar .r { text-align:right; font-size:10px; color: var(--vscode-descriptionForeground); white-space:nowrap; }
  .ctitle { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .cplan { color: var(--vscode-descriptionForeground); font-size:11px; white-space:nowrap; }
  .ctitle.sw { cursor:pointer; }
  .ctitle.sw:hover { text-decoration:underline; }
  .best { color: var(--vscode-charts-yellow, #e6b800); font-size:11px; }
  .cwarn { color: var(--vscode-charts-yellow, #e6b800); font-size:11px; cursor:help; }
  .swblock { padding:0 0 4px; margin-bottom:0; border-bottom:1px solid var(--vscode-editorWidget-border, rgba(127,127,127,.25)); }
  .swline { font-size:11px; line-height:1.3; overflow-wrap:anywhere; }
  .swline.sw-hint, .swline.sw-info { color: var(--vscode-descriptionForeground); }
  .swline.sw-q-up { color: var(--vscode-charts-green); }
  .swline.sw-q-tight { color: var(--vscode-charts-orange); }
  .swline.sw-offline { color: var(--vscode-charts-yellow, #e6b800); }
  .swline.sw-error, .swline.sw-needsLogin { color: var(--vscode-descriptionForeground); }
  .swrank { color: var(--vscode-descriptionForeground); font-size:11px; }
  .mythos { color: var(--vscode-charts-purple, #b180d7); font-size:11px; }
  .clogin { color: var(--vscode-charts-red, #f14c4c); font-size:10px; font-weight:600; }
  .swline.sw-muted { color: var(--vscode-descriptionForeground); opacity:.7; }
  .swevents { padding-top:4px; }
  /* Resets tab: per account its name line, then a line per kind with Use or why not. */
  .rsblock { padding:0 0 4px; }
  .rsacct { margin-top:5px; }
  .rsname { display:flex; align-items:baseline; gap:6px; min-width:0; font-size:11px; }
  .rsnote { min-width:0; font-size:10px; color: var(--vscode-descriptionForeground); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .rsrow { display:flex; align-items:baseline; gap:8px; min-width:0; margin:2px 0 0 10px; font-size:11px; }
  .rsrow .rsk { flex:none; white-space:nowrap; }
  .rsrow .rsd, .rsrow .rsact { min-width:0; font-size:10px; color: var(--vscode-descriptionForeground); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .rsrow .rsact, .rsrow .useacct { margin:0 0 0 auto; }
  .rsrow .useacct { flex:none; }
  .rsnone { margin:2px 0 0 10px; font-size:10px; color: var(--vscode-descriptionForeground); }
  /* Section tabs pinned to the bottom of the view: equal-width boxed buttons, the selected one filled like a primary
     button, counts in badges; the spacer keeps the last line above them. */
  .ltabs { position:fixed; left:0; right:0; bottom:0; display:flex; gap:4px; padding:6px 8px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background)); border-top:1px solid var(--vscode-editorWidget-border, rgba(127,127,127,.35)); }
  .ltab { flex:1 1 0; min-width:0; display:flex; align-items:center; justify-content:center; gap:5px; height:26px; padding:0 6px;
    border:1px solid var(--vscode-editorWidget-border, rgba(127,127,127,.35)); border-radius:4px; background: var(--vscode-editorWidget-background, rgba(127,127,127,.12));
    color: var(--vscode-foreground); font:inherit; font-size:12px; white-space:nowrap; cursor:pointer; }
  .ltab:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.2)); }
  .ltab:focus-visible { outline:1px solid var(--vscode-focusBorder, #007fd4); outline-offset:1px; }
  .ltab.active { background: var(--vscode-button-background, #0e639c); border-color: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); font-weight:600; }
  .ltab .tl { min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .ltab .tn { flex:none; min-width:16px; padding:0 5px; border-radius:8px; font-size:10px; line-height:16px; text-align:center;
    background: var(--vscode-badge-background, rgba(127,127,127,.3)); color: var(--vscode-badge-foreground, inherit); }
  .ltab.active .tn { background: rgba(255,255,255,.25); color: inherit; }
  .ltabspace { height:44px; }
  /* Burn tab: window picker, headline, then per session two lines (rank · dot · title · rate · used, then the bar and the meta). */
  .bwins { display:flex; gap:2px; margin:6px 0 2px; padding:2px; border-radius:4px; background: color-mix(in srgb, var(--vscode-foreground) 6%, transparent); }
  .bwin { flex:1; border:0; border-radius:3px; background:transparent; color:var(--vscode-descriptionForeground); padding:2px 0; font:inherit; font-size:11px; cursor:pointer; }
  .bwin:hover { color:var(--vscode-foreground); }
  .bwin[aria-pressed="true"] { color:var(--vscode-foreground); background:var(--vscode-badge-background, rgba(127,127,127,.25)); box-shadow: inset 0 0 0 1px var(--vscode-contrastActiveBorder, transparent); }
  .bwin:focus-visible { outline:1px solid var(--vscode-focusBorder, #007fd4); outline-offset:-1px; }
  .bhead { padding:6px 0 4px; font-weight:600; line-height:1.4; overflow-wrap:break-word; }
  .brow { display:grid; grid-template-columns: 16px 7px minmax(0,1fr) auto auto; column-gap:6px; row-gap:3px; align-items:center; margin:0 -12px; padding:4px 12px 5px; }
  .brow[data-open] { cursor:pointer; }
  .brow[data-open]:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.12)); }
  .brow:focus { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: -1px; }
  .brow.ended { opacity: .6; }
  .brank { text-align:right; color: var(--vscode-descriptionForeground); }
  .bdot { width:7px; height:7px; border-radius:50%; border:1px solid var(--vscode-descriptionForeground); opacity:.6; }
  .bdot.live { background: var(--vscode-charts-green, #89d185); border-color: var(--vscode-charts-green, #89d185); opacity:1; }
  .btitle { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .brate { font-weight:600; min-width:7ch; text-align:right; white-space:nowrap; }
  .bused { min-width:6ch; text-align:right; white-space:nowrap; color: var(--vscode-descriptionForeground); }
  .bl2 { grid-column: 3 / -1; display:flex; align-items:center; gap:6px; min-width:0; }
  .bbar { flex:0 0 30%; max-width:120px; height:3px; border-radius:2px; overflow:hidden; background: color-mix(in srgb, var(--vscode-foreground) 12%, transparent); }
  .bfill { display:block; height:100%; background: var(--vscode-progressBar-background, #0e70c0); }
  .bmeta { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; color: var(--vscode-descriptionForeground); }
  .bmore { padding:3px 0; font-size:11px; color: var(--vscode-descriptionForeground); }
  .bnote { padding:8px 0 10px; font-size:10px; line-height:1.4; color: var(--vscode-descriptionForeground); }
  .bempty { padding:14px 0; color: var(--vscode-descriptionForeground); line-height:1.5; }
  /* Works tab: account-style table rows (chevron, plan, sessions, agents, a mini done bar), details on open, an "all" row last. */
  .wc { width:22px; flex:none; text-align:right; color: var(--vscode-descriptionForeground); }
  .wc.on { color: var(--vscode-foreground); }
  .wc.live { color: var(--vscode-charts-green, #89d185); }
  .hg.wdone.full { color: var(--vscode-charts-green, #89d185); }
  .hg.wdone, .lhc.wdone { width:62px; } /* one gauge column only: its 24 px bar stays when a narrow view hides the account bars */
  .hg.wdone .hgb { display:block; width:24px; }
  .wbody { padding:1px 0 6px 16px; font-size:11px; line-height:16px; color: var(--vscode-descriptionForeground); }
  .wline { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .wsess { display:flex; flex-wrap:wrap; gap:4px; margin:4px 0 2px; }
  .wchip { display:inline-flex; align-items:center; gap:4px; max-width:100%; min-width:0; padding:0 6px; border-radius:9px; font-size:11px; line-height:18px; cursor:pointer; background: color-mix(in srgb, var(--vscode-foreground) 8%, transparent); }
  .wchip.working::before { content:''; flex:none; width:6px; height:6px; border-radius:50%; background: var(--vscode-charts-green, #89d185); }
  .wchip:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.2)); }
  .wchip:focus-visible { outline:1px solid var(--vscode-focusBorder, #007fd4); outline-offset:1px; }
  .wct { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .wn { flex:none; min-width:16px; padding:0 4px; border-radius:8px; font-size:10px; line-height:14px; text-align:center; background: var(--vscode-badge-background, rgba(127,127,127,.3)); color: var(--vscode-badge-foreground, inherit); }
  /* Collapsed card = one table row: 16px line + 1px padding top and bottom + 1px hairline = 19px, so 25-30 logins fit. */
  .card.ccard { padding:1px 0; border-top:1px solid color-mix(in srgb, var(--vscode-editorWidget-border, rgba(127,127,127,.25)) 55%, transparent); }
  .card.ccard:first-child, .lhead + .card.ccard { border-top:0; }
  .card.ccard.act { background: color-mix(in srgb, var(--vscode-charts-green, #4caf50) 9%, transparent); border-radius:3px; }
  .card.ccard:not(.act) .chrow:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.1)); border-radius:3px; }
  .chdr { display:flex; align-items:center; gap:6px; cursor:pointer; min-width:0; overflow:hidden; height:16px; line-height:16px; user-select:none; }
  .chdr { container-type:inline-size; }
  .chdr .ctitle { flex:0 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .chdr .chip { flex:none; }
  /* State beside the name: it only gets the room the name leaves. What comes second wraps out of sight first, then the first is cut. */
  .chst { flex:1 1 0; min-width:0; height:16px; overflow:hidden; display:flex; flex-wrap:wrap; column-gap:6px; }
  .chst .chip { flex:0 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .chdr .cold { flex:none; font-size:10px; color: var(--vscode-charts-yellow, #cca700); white-space:nowrap; }
  .chdr .chev, .lhead .chev { color: var(--vscode-descriptionForeground); font-size:10px; width:10px; flex:none; }
  .ptag, .lhp { flex:none; width:36px; text-align:center; font-family: var(--vscode-editor-font-family, monospace); font-size:10px; font-weight:700; line-height:14px; border-radius:3px; }
  .ptag.phi { color: var(--vscode-charts-purple, #b180d7); background: color-mix(in srgb, var(--vscode-charts-purple, #b180d7) 20%, transparent); }
  .ptag.pmid { color: var(--vscode-charts-blue, #3794ff); background: color-mix(in srgb, var(--vscode-charts-blue, #3794ff) 18%, transparent); }
  .ptag.plo { color: var(--vscode-descriptionForeground); background: color-mix(in srgb, var(--vscode-foreground) 10%, transparent); }
  .ptag.pnone { color: var(--vscode-descriptionForeground); font-weight:400; overflow:hidden; }
  .chdr .cgauges, .lhg { margin-left:auto; flex:none; display:flex; gap:6px; font-size:11px; white-space:nowrap; }
  .hg, .gnil, .lhc { width:70px; flex:none; display:flex; align-items:center; justify-content:flex-end; gap:4px; }
  .gnil { color: var(--vscode-disabledForeground, var(--vscode-descriptionForeground)); }
  .hg .gl, .hg .gs { display:none; }
  .hg.zero { color: var(--vscode-descriptionForeground); }
  .hg.warn { color: var(--vscode-charts-yellow, #cca700); }
  .hg.hot { color: var(--vscode-charts-red, #f14c4c); font-weight:600; }
  .hgb { order:-1; width:34px; height:3px; border-radius:2px; overflow:hidden; background: color-mix(in srgb, var(--vscode-foreground) 12%, transparent); }
  .hgb b { display:block; height:100%; background: currentColor; opacity:.75; }
  .hg.zero .hgb b { display:none; }
  .lhead { display:flex; align-items:center; gap:6px; height:15px; padding-bottom:1px; font-size:10px; color: var(--vscode-descriptionForeground); border-bottom:1px solid var(--vscode-editorWidget-border, rgba(127,127,127,.25)); margin-top:4px; }
  .lhp { font-family: inherit; font-weight:400; }
  .lhn { flex:1; min-width:0; }
  .lhg { font-size:10px; }
  .lhc { justify-content:flex-end; }
  .lhs, .skipnil { flex:none; width:22px; text-align:center; }
  .card.ccard.rdy .chip { color: var(--vscode-charts-green, #4caf50); }
  .card.ccard.pool { border-top:1px solid var(--vscode-editorWidget-border, rgba(127,127,127,.25)); margin-top:2px; padding-top:2px; font-weight:600; }
  .card.ccard.pool .chdr { cursor:default; }
  .card.ccard.pool .chip.prdy { color: var(--vscode-charts-green, #4caf50); }
  @media (max-width: 440px) { .hgb { display:none; } .hg, .gnil, .lhc { width:38px; } }
  .chip { font-size:10px; color: var(--vscode-descriptionForeground); white-space:nowrap; }
  .chip.login { color: var(--vscode-charts-red, #f14c4c); font-weight:600; }
  /* Skip box: outside the role=button header so it never toggles the card; an excluded header is dimmed. */
  .chrow { display:flex; align-items:center; gap:6px; min-width:0; }
  .chrow .chdr { flex:1; min-width:0; }
  .chdr.excl { opacity:.55; }
  .skipbox { flex:none; width:22px; justify-content:center; display:flex; align-items:center; gap:3px; font-size:10px; line-height:16px; color: var(--vscode-descriptionForeground); cursor:pointer; user-select:none; }
  .skipbox input { margin:0; width:11px; height:11px; cursor:pointer; accent-color: var(--vscode-checkbox-background, auto); }
  body.vscode-dark .skipbox input { color-scheme: dark; }
  .cbody { margin-top:4px; padding-bottom:4px; }
  .useacct { border:0; background:transparent; color: var(--vscode-textLink-foreground); font:inherit; font-size:11px; cursor:pointer; padding:0; margin-top:4px; }
  .useacct:hover { text-decoration:underline; }
  .useacct[disabled] { cursor:default; opacity:.6; text-decoration:none; }
  .useres { font-size:11px; line-height:1.3; margin:4px 0 2px; color: var(--vscode-descriptionForeground); overflow-wrap:anywhere; }
  .useres.err { color: var(--vscode-charts-red, #f14c4c); }
  .rot { display:flex; justify-content:flex-end; margin:0 0 2px; }
  .rot + .card { padding-top:2px; border-top:0; }
  .rotbtn { border:0; background:transparent; color: var(--vscode-textLink-foreground); font:inherit; font-size:11px; cursor:pointer; padding:0; }
  .rotbtn:hover { text-decoration:underline; }
  .adot { align-self:center; width:6px; height:6px; border-radius:50%; background:var(--vscode-charts-green,#4caf50); flex:none; }
  .cage { margin-left:auto; font-size:10px; color: var(--vscode-descriptionForeground); white-space:nowrap; }
  .eta { margin-top:2px; font-size:11px; color: var(--vscode-charts-red, #f14c4c); }
  .note { font-size:10px; line-height:1.4; color: var(--vscode-descriptionForeground); margin-top:2px; }
  .foot { display:flex; gap:8px; align-items:baseline; margin:4px 0 2px; font-size:11px; color: var(--vscode-descriptionForeground); }
  .foot .num { margin-left:auto; color: var(--vscode-foreground); }
  .sech { display:flex; align-items:baseline; gap:6px; width:100%; padding:6px 0 2px; border:0; background:transparent;
    color: var(--vscode-descriptionForeground); font:inherit; font-size:11px; text-align:left; cursor:pointer; user-select:none; }
  .sech:hover { color: var(--vscode-foreground); }
  .chev { font-size:9px; width:9px; flex:none; }
  .hint { margin-left:auto; font-size:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:55%; }
  .mrow { display:flex; align-items:center; gap:8px; margin:4px 0; }
  .mname { width:84px; font-size:11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .mbar { flex:1; height:2px; border-radius:1px; background: var(--vscode-editorWidget-background, rgba(127,127,127,.2)); overflow:hidden; }
  .mfill { display:block; height:100%; background: var(--vscode-charts-blue, #3794ff); opacity:.6; }
  .mval { font-size:10px; color: var(--vscode-descriptionForeground); white-space:nowrap; }
  .hit { padding:5px 0; border-top:1px solid var(--vscode-editorWidget-border, rgba(127,127,127,.2)); font-size:11px; }
  .hitt { font-weight:600; }
</style>
</head>
<body>
  <div id="root"><div class="empty">Waiting for usage-limit data… (reload the window once so the status line starts reporting)</div></div>
<script nonce="${nonce}">
const vscodeApi = acquireVsCodeApi();
const C_OK = getComputedStyle(document.documentElement).getPropertyValue('--vscode-charts-green') || '#4caf50';
const C_WARN = getComputedStyle(document.documentElement).getPropertyValue('--vscode-charts-yellow') || '#e6b800';
const C_BAD = getComputedStyle(document.documentElement).getPropertyValue('--vscode-charts-red') || '#f14c4c';
let last = null;

function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
// Pressure color: red from 90%, amber from 70%, otherwise plain foreground so a
// healthy card carries no color at all.
function color(p){ if(p==null) return 'inherit'; if(p>=90) return C_BAD; if(p>=70) return C_WARN; return 'inherit'; }
function fmtLeft(ms){
  if(ms==null) return '';
  let s = Math.round((ms - Date.now())/1000);
  if(s<=0) return 'resets now';
  const d=Math.floor(s/86400), h=Math.floor((s%86400)/3600), m=Math.floor((s%3600)/60);
  if(d>0) return d+'d '+h+'h';
  if(h>0) return h+'h '+m+'m';
  if(m>0) return m+'m';
  return '<1m';
}
function fmtDur(ms){
  if(ms==null || ms<=0) return 'now';
  const s=Math.round(ms/1000), h=Math.floor(s/3600), m=Math.floor((s%3600)/60);
  if(h>0) return h+'h '+m+'m';
  if(m>0) return m+'m';
  return '<1m';
}
function fmtAge(s){
  if(s<90) return s+'s';
  if(s<5400) return Math.round(s/60)+'m';
  if(s<172800) return (s/3600).toFixed(1)+'h';
  return Math.round(s/86400)+'d';
}
function fmtPct(p){
  if(p==null) return '?';
  return p < 10 ? (Math.round(p*10)/10).toString() : String(Math.round(p));
}
// The active login is polled every 30 s and keeps burning, so its reading is old after 2 min; other accounts move only
// at a reset (or through claude.ai), 10 min. An old reading gets ~ before its percentages and its age in the header.
function readingAge(card){ return card.ts ? Math.max(0, Math.round(Date.now()/1000 - card.ts)) : null; }
function readingOld(card, age){ return age!=null && age > (card.active ? 120 : 600); }
function fmtTokens(n){
  if(n==null) return '0';
  if(n<1000) return ''+Math.round(n);
  if(n<1e6) return (n/1e3).toFixed(n<1e4?1:0)+'K';
  return (n/1e6).toFixed(2)+'M';
}
// Gauge label without the parenthetical window, the reset countdown carries it.
function gaugeLabel(l){ return l.replace(/\\s*\\((5h|7d)\\)/, ''); }
// The burn-rate line only appears when it is a warning: the window would fill
// before its own reset. "Safe" projections are noise and stay off the panel.
function etaLine(eta){
  if(!eta || !eta.beforeReset) return '';
  return '<div class="eta">full in '+fmtDur(eta.fullAtMs-Date.now())+' at +'+eta.perHour.toFixed(0)+'%/h, before the reset</div>';
}
const savedState = vscodeApi.getState() || {};
let collapsed = savedState.collapsed || { models:true };
let worksOpen = savedState.worksOpen || {}; // Works tab rows opened by hand, by plan id
function saveState(){ vscodeApi.setState({ collapsed, worksOpen }); }
function secHeader(id, title, hint){
  return '<button type="button" class="sech" data-sec="'+id+'" aria-expanded="'+(!collapsed[id])+'"><span class="chev">'+(collapsed[id]?'▸':'▾')+'</span>'
    + '<span>'+title+'</span>'
    + (collapsed[id] && hint ? '<span class="hint">'+hint+'</span>' : '')
    + '</button>';
}
function modelSection(models){
  if(!models || !models.length) return '';
  let h=secHeader('models','Models, 7d share', esc(models[0].name)+' '+models[0].pct+'%');
  if(!collapsed.models){
    let total=0, priced=true;
    for(const m of models){
      h += '<div class="mrow"><span class="mname" title="'+esc(m.name)+'">'+esc(m.name)+'</span>'
        + '<span class="mbar"><i class="mfill" style="width:'+Math.max(2,m.pct)+'%"></i></span>'
        + '<span class="mval">'+m.pct+'% · '+fmtTokens(m.tokens)+(m.cost!=null?(' · ≈$'+m.cost.toFixed(2)):'')+'</span></div>';
      if(m.cost!=null) total+=m.cost; else priced=false;
    }
    if(total>0) h += '<div class="note">≈$'+total.toFixed(2)+' total'+(priced?'':' (priced models only)')+' · rough, excl. cache reads</div>';
  }
  return h;
}
function tokenFoot(t, multiAcct){
  if(!t) return '';
  return '<div class="foot"><span title="in + out + cache-write'+(multiAcct?', all logins on this Mac':'')+'">Tokens'+(multiAcct?', all logins':'')+'</span>'
    + '<span class="num">5h '+fmtTokens(t.fiveHour)+' · 7d '+fmtTokens(t.sevenDay)+'</span></div>';
}
function nameSpan(card, name){
  const canSwitch = card.provider==='claude' && !!card.accountId && !card.active;
  return canSwitch
    ? '<span class="ctitle sw" role="button" tabindex="0" data-switch="'+esc(card.accountId)+'" title="Switch Claude Code to this account">'+esc(name)+'</span>'
    : '<span class="ctitle" title="'+esc(card.label)+'">'+esc(name)+'</span>';
}
function gaugeRow(g, old){
  const p = g.pct, spent = p!=null && p>=90;
  return '<div class="bar"><span class="l" title="'+esc(g.label)+'">'+esc(gaugeLabel(g.label))+'</span>'
    + '<span class="t"><i'+(spent?' class="bad"':'')+' style="width:'+(p==null?0:Math.min(100,Math.max(1,p)))+'%"></i></span>'
    + '<span class="p num" style="color:'+color(p)+'">'+(old&&p!=null?'~':'')+fmtPct(p)+'%</span>'
    + '<span class="r num">'+(g.resetMs?fmtLeft(g.resetMs).replace('resets now','now'):'')+'</span></div>';
}
// One card per account: header line, then the original one-row-per-gauge bars.
function providerCard(card){
  const age = readingAge(card), old = readingOld(card, age);
  const name = card.label.replace(/^(Claude|Codex) · /,'');
  const sb = (card.provider==='claude' && last.switchBadges && last.switchBadges[name]) || {};
  let h='<div class="card" data-testid="csm-account-row"><div class="chead">'
    + nameSpan(card, name)
    + (sb.rank ? '<span class="swrank num" title="claude-switch priority">#'+sb.rank+'</span>' : '')
    + (card.best ? '<span class="best" title="most headroom">★</span>' : '')
    + (card.provider==='claude' && card.active ? '<span class="adot" title="active login"></span>' : '')
    + (card.note && card.loginNeeded ? '<span class="clogin">login</span>' : '')
    + (sb.loginNeeded ? '<span class="clogin" title="claude-switch">login needed ('+esc(sb.loginNeeded)+')</span>' : '')
    + (card.plan ? '<span class="cplan">'+esc(card.plan)+'</span>' : '')
    + (old ? '<span class="cage num" title="last official usage fetch">'+fmtAge(age)+' ago</span>' : '')
    + '</div>';
  const gauges = card.official ? (card.gauges||[]) : [];
  if(gauges.length){
    h += gauges.map(g=>gaugeRow(g, old)).join('');
    if(card.provider==='claude' && card.active && gauges.some(g=>g.key==='session'||g.key==='5h')) h += etaLine(last.eta);
  }
  if(card.note) h += '<div class="note">'+esc(card.note)+'</div>';
  else if(!card.official) h += '<div class="note">Official '+esc(card.label)+' usage is unavailable. Session state remains available.</div>';
  return h+'</div>';
}
let ui = null;
let pendingUse = null; // { email, at }: a Use this account click waiting for the host's result
let pendingSkip = {}; // email -> { value, at }: a skip box change shown as clicked until the panel agrees, the host reports a failure or 20 s pass
function expandedOf(card){
  const v = ui && ui.expandedAccounts ? ui.expandedAccounts[card.id] : undefined;
  return v === undefined ? !!card.active : !!v;
}
function chipHtml(h){
  if(h.chip==='active'){
    const t = 'active'+(h.excluded?' · excluded':'')+(h.loginNeeded?' · login needed':'')+(h.exhausted?' · exhausted'+(h.resetMs?' · '+fmtLeft(h.resetMs).replace('resets now','now'):''):'');
    return '<span class="chip'+(h.loginNeeded?' login':'')+'" title="'+t+'">'+t+'</span>'; // the title: a narrow row cuts the text
  }
  if(h.chip==='excluded') return '<span class="chip">excluded</span>';
  if(h.chip==='exhausted'){
    const left = h.resetMs?' · '+fmtLeft(h.resetMs).replace('resets now','now'):'';
    return '<span class="chip" title="exhausted'+left+'">full'+left+'</span>'; // short: beside a long name "exhausted" pushed the time out
  }
  if(h.chip==='login') return '<span class="chip login">login needed</span>';
  if(h.chip==='blocked') return '<span class="chip login" title="claude-switch: its usage API refuses this organization">'+esc(h.blocked)+' blocked</span>';
  return '<span class="chip">ready</span>';
}
// Skip box for an account claude-switch lists (hdr.excluded is set only for those): ticked = never switched to.
function skipBox(card, email){
  const h = card.hdr;
  if(card.provider!=='claude' || typeof h.excluded!=='boolean') return '';
  const p = pendingSkip[email], on = p ? p.value : h.excluded;
  return '<label class="skipbox" title="Skip: claude-switch never switches to this account. Untick to use it again.">'
    + '<input type="checkbox" data-skip="'+esc(email)+'" aria-label="Skip '+esc(email)+' in claude-switch" data-testid="csm-account-skip"'+(on?' checked':'')+'></label>';
}
// Plan price tag: "$200" with the full plan in its title; tiers colour by price so the costly logins stand out.
const PLAN_SHORT = {Business:'Biz', Enterprise:'Ent'}; // the column holds five letters
function planTag(card){
  const m = /\$\s*(\d+)/.exec(card.plan||'');
  if(!m) return '<span class="ptag pnone" title="'+esc(card.plan||'plan unknown')+'">'+(card.plan?esc(PLAN_SHORT[card.plan.split(' ')[0]]||card.plan.slice(0,5)):'–')+'</span>';
  const n = Number(m[1]);
  return '<span class="ptag '+(n>=200?'phi':n>=100?'pmid':'plo')+'" title="'+esc(card.plan)+' / month" data-testid="csm-account-plan">$'+n+'</span>';
}
// Gauge columns of the account table: Session, Weekly, then every scoped weekly any card has (Fable, …).
let gcols = [];
function gaugeCols(cards){
  const sc = [];
  for(const c of cards) for(const g of ((c.hdr && c.hdr.gauges) || [])) if(!/^(Session|Weekly)$/i.test(g.label) && sc.indexOf(g.label)<0) sc.push(g.label);
  return ['Session','Weekly'].concat(sc);
}
function gaugeCell(g, old, label, weeklyFull){
  if(!g) return '<span class="gnil" title="'+(weeklyFull && label==='Session' ? 'Session is not usable until the weekly limit resets' : 'no '+esc(label)+' limit reported for this account')+'">–</span>';
  const p = Math.max(0, Math.min(100, Number(g.pct)||0));
  return '<span class="hg'+(g.hot?' hot':p>=70?' warn':'')+(p<=0?' zero':'')+'"><span class="gl">'+esc(g.label)+'</span><span class="gs">'+esc(g.short)+'</span> '+(old?'~':'')+fmtPct(g.pct)+'%'
    + '<i class="hgb"><b style="width:'+p+'%"></b></i></span>';
}
function gaugeCells(h, old){
  const gs = h.gauges || [];
  const full = gs.some(g=>g.label==='Weekly' && g.pct>=100); // headerGauges leaves the session out then
  return gcols.map(l=>gaugeCell(gs.find(g=>g.label.toLowerCase()===l.toLowerCase()), old, l, full)).join('');
}
// Column header above the account rows (same widths as the row cells).
function tableHead(){
  return '<div class="lhead" aria-hidden="true"><span class="chev"></span><span class="lhp">plan</span><span class="lhn">account</span>'
    + '<span class="lhg">'+gcols.map(l=>'<span class="lhc">'+esc(l)+'</span>').join('')+'</span><span class="lhs">skip</span></div>';
}
// Simplified card: ONE always-visible table row, gauge rows only when expanded.
function collapsibleCard(card){
  const h = card.hdr, open = expandedOf(card), age = readingAge(card), old = readingOld(card, age);
  const email = card.email || card.label.replace(/^(Claude|Codex) · /,'');
  const box = skipBox(card, email);
  const ageTag = old ? '<span class="cold num" title="time since the last successful usage read">'+fmtAge(age)+' ago</span>' : '';
  const plain = h.chip==='active' && !h.loginNeeded && !h.exhausted; // the green dot says it too: a narrow row keeps the age instead
  let out = '<div class="card ccard'+(card.active?' act':'')+(h.chip==='ready'?' rdy':'')+'" data-testid="csm-account-row"><div class="chrow"><div class="chdr'+(h.excluded?' excl':'')+'" role="button" tabindex="0" data-toggle="'+esc(card.id)+'" aria-expanded="'+open+'" title="'+esc(card.label)+'">'
    + '<span class="chev">'+(open?'▾':'▸')+'</span>'
    + planTag(card)
    + '<span class="ctitle">'+(h.rank?'<span class="swrank num">#'+h.rank+'</span> ':'')+esc(h.name)+(h.mythos?' <span class="mythos" title="Mythos available on this account" data-testid="csm-account-mythos">✦</span>':'')+'</span>'
    + (h.chip==='active' ? '<span class="adot" title="active login"></span>' : '')
    + '<span class="chst">' + (plain ? ageTag + chipHtml(h) : chipHtml(h) + ageTag) + '</span>'
    + '<span class="cgauges num" data-testid="csm-account-gauges">'+gaugeCells(h, old)+'</span>'
    + '</div>' + (box || '<span class="skipnil"></span>') + '</div>';
  if(open){
    out += '<div class="cbody">';
    const gauges = card.official ? (card.gauges||[]) : [];
    out += gauges.map(g=>gaugeRow(g, old)).join('');
    if(card.provider==='claude' && card.active && gauges.some(g=>g.key==='session'||g.key==='5h')) out += etaLine(last.eta);
    if(card.note) out += '<div class="note">'+esc(card.note)+'</div>';
    else if(!card.official) out += '<div class="note">Official '+esc(card.label)+' usage is unavailable. Session state remains available.</div>';
    if(card.provider==='claude' && !card.active && last.useEmails && last.useEmails.indexOf(email)>=0) out += useButton(email);
    out += '</div>';
  }
  return out+'</div>';
}
// Last table row: the whole Claude pool. Plan cell = summed monthly price; each column = share of the pool's limit used.
function poolRow(p){
  const how = p.weighted ? 'each login weighted by its plan price' : 'each login counted equally (a plan price is unknown)';
  const tip = p.ready+' of '+p.total+' Claude logins can take work now (Codex and skipped logins left out). Columns: share of the whole pool already used, '+how+'.';
  return '<div class="card ccard pool" data-testid="csm-account-pool"><div class="chrow"><div class="chdr" title="'+esc(tip)+'">'
    + '<span class="chev"></span>'
    + '<span class="ptag plo" data-testid="csm-pool-price">'+(p.price?'$'+p.price:'Σ')+'</span>'
    + '<span class="ctitle">all</span>'
    + '<span class="chip'+(p.ready?' prdy':'')+'" data-testid="csm-pool-ready">'+p.ready+'/'+p.total+' ready</span>'
    + '<span class="cgauges num" data-testid="csm-pool-gauges">'+gaugeCells(p, false)+'</span>'
    + '</div><span class="skipnil"></span></div></div>';
}
// While a switch runs its button reads "Switching…" (also after a webview reload,
// via the host's usePending) and every other Use button is disabled.
function useButton(email){
  const busy = (pendingUse && pendingUse.email===email) || last.usePending===email;
  if(busy) return '<button type="button" class="useacct" disabled aria-busy="true" data-testid="csm-use-account">Switching…</button>';
  const locked = !!pendingUse || !!last.usePending;
  return '<button type="button" class="useacct" data-use="'+esc(email)+'"'+(locked?' disabled':'')+' data-testid="csm-use-account">Use this account</button>';
}
function useResultLine(){
  const r = last.useResult;
  if(!r) return '';
  return '<div class="useres'+(r.ok||r.running?'':' err')+'" role="status" data-testid="csm-use-result">'
    + (r.ok ? 'Switched to '+esc(r.email) : (r.running ? 'Still switching to ' : 'Could not switch to ')+esc(r.email)+': '+esc(r.text)) + '</div>';
}
let pendingReset = null; // { key, at }: a reset Use click waiting for the host's done.at (or 60 s)
// One line per kind: its count, first expiry, and a Use button (or why it cannot be used now).
function resetRow(a, k){
  const key = a.id+'|'+k.kind;
  let act;
  if(!k.usable) act = '<span class="rsact" title="'+esc(k.why)+'">'+esc(k.why)+'</span>';
  else if(pendingReset && pendingReset.key===key) act = '<button type="button" class="useacct" disabled aria-busy="true" data-testid="csm-reset-use">Using…</button>';
  else act = '<button type="button" class="useacct" data-use-reset="'+esc(key)+'"'+(pendingReset?' disabled':'')+' data-testid="csm-reset-use">Use</button>';
  return '<div class="rsrow" title="'+esc(k.tip)+'" data-testid="csm-reset-row"><span class="rsk">'+esc(k.label)+' · '+k.count+'</span>'
    + (k.until ? '<span class="rsd">'+(k.count>1?'first expires ':'use by ')+esc(k.until)+'</span>' : '')
    + act + '</div>';
}
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
// The rows come from the account's last usage reading; an old one (active login 10 min, others 20 min) shows its time.
function asOfNote(a){
  if(!a.ts || Date.now()/1000 - a.ts <= (a.active ? 600 : 1200)) return '';
  const d = new Date(a.ts*1000), hm = String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
  const day = d.toDateString()===new Date(Date.now()).toDateString() ? '' : d.getDate()+' '+MONTHS[d.getMonth()]+' ';
  return '<span class="rsnote" data-testid="csm-resets-asof">as of '+day+hm+'</span>';
}
// Resets tab (claude-switch only): every account in card order, a line per kind with Use or why not.
function resetsList(){
  const r = last.resets;
  let h = '<div class="rsblock" data-testid="csm-resets">';
  if(r.cliMissing) h += '<div class="rsnone">Claude Code CLI not found</div>';
  else for(const a of (r.accounts||[])){
    h += '<div class="rsacct" data-testid="csm-resets-account"><div class="rsname"><span class="ctitle" title="'+esc(a.email)+'">'+esc(a.name)+'</span>'
      + (a.atLimit ? '<span class="chip">at limit</span>' : '')
      + asOfNote(a)
      + (a.note ? '<span class="rsnote" title="'+esc(a.note)+'">'+esc(a.note)+'</span>' : '') + '</div>';
    const kinds = a.kinds || [];
    if(kinds.length) h += kinds.map(k=>resetRow(a, k)).join('');
    else if(a.state==='ok') h += '<div class="rsnone">no resets</div>';
    h += '</div>';
  }
  return h + '</div>';
}
let burn = null; // the Burn tab's last ranking from the host (every few seconds)
function burnPct(n){ n = Number(n); return n > 0 ? Math.min(100, Math.round(n * 10) / 10) : 0; }
function burnRow(r){
  const open = r.openId ? ' data-open="'+esc(r.openId)+'" tabindex="0" role="button"' : '';
  return '<div class="brow'+(r.ended?' ended':'')+'" title="'+esc(r.tip)+'"'+open+'>'
    + '<span class="num brank">'+esc(r.rank)+'</span>'
    + '<span class="bdot'+(r.live?' live':'')+'" role="img" aria-label="'+(r.live?'live':'not live')+'"></span>'
    + '<span class="btitle">'+esc(r.title)+'</span>'
    + '<span class="num brate">'+esc(r.rate)+'</span>'
    + '<span class="num bused">'+esc(r.used)+'</span>'
    + '<div class="bl2"><span class="bbar"><span class="bfill" style="width:'+burnPct(r.barPct)+'%"></span></span>'
    + '<span class="bmeta">'+esc(r.meta)+'</span></div>'
    + '</div>';
}
// Burn tab: the window picker, the headline, one entry per session (a click opens it), the more line and the note.
function burnTab(){
  const p = burn;
  if(!p) return '<div class="bempty">Collecting usage…</div>';
  const ws = Array.isArray(p.windows) ? p.windows : [];
  let h = ws.length ? '<div class="bwins" role="group" aria-label="Burn window">'
    + ws.map(w=>'<button type="button" class="bwin" data-ms="'+esc(w.ms)+'" aria-pressed="'+(w.ms === p.windowMs)+'">'+esc(w.label)+'</button>').join('') + '</div>' : '';
  if(p.headline) h += '<div class="bhead">'+esc(p.headline)+'</div>';
  const rows = Array.isArray(p.rows) ? p.rows : [];
  if(!rows.length) h += '<div class="bempty">'+esc(p.empty)+'</div>';
  else {
    h += rows.map(r=>burnRow(r)).join('');
    const n = Number(p.more);
    if(n > 0) h += '<div class="bmore">+ '+esc(n)+' more session'+(n === 1 ? '' : 's')+'</div>';
  }
  if(p.note) h += '<div class="bnote">'+esc(p.note)+'</div>';
  return h;
}
let works = null; // the Works tab's plans from the host (every 10 s)
function worksChip(s){
  return '<span class="wchip'+(s.working?' working':'')+'" data-open="'+esc(s.key)+'" tabindex="0" role="button" title="'+esc(s.tip)+'" data-testid="csm-works-session">'
    + '<span class="wct">'+esc(s.title)+'</span>'+(s.agents?'<span class="wn" aria-label="'+esc(s.agents)+' agents">'+esc(s.agents)+'</span>':'')+'</span>';
}
// The done cell: the accounts' 34 px mini bar and the percent of stories done.
function worksDone(done, total){
  const pct = total ? Math.round(done / total * 100) : 0;
  return '<span class="hg wdone'+(total && done >= total ? ' full' : '')+'"><span class="hgb"><b style="width:'+pct+'%"></b></span>'+(total ? pct+'%' : '–')+'</span>';
}
function worksCells(ses, working, agents, done, total){
  return '<span class="cgauges num"><span class="wc'+(working ? ' live' : ses ? ' on' : '')+'">'+ses+'</span><span class="wc'+(agents ? ' on' : '')+'">'+agents+'</span>'+worksDone(done, total)+'</span>';
}
// One table row per plan like a collapsed account card; open: stories, done and left, sessions and agents, the chips, the next story.
function worksRow(r){
  const ss = Array.isArray(r.sessions) ? r.sessions : [], open = !!worksOpen[r.id], working = ss.filter(x=>x.working).length;
  let out = '<div class="card ccard" data-testid="csm-works-row"><div class="chrow"><div class="chdr" role="button" tabindex="0" data-wtoggle="'+esc(r.id)+'" aria-expanded="'+open+'" title="'+esc(r.tip)+'">'
    + '<span class="chev">'+(open?'▾':'▸')+'</span><span class="ctitle">'+esc(r.title)+'</span>'
    + worksCells(ss.length, working, Number(r.agents) || 0, Number(r.done) || 0, Number(r.total) || 0) + '</div></div>';
  if(open) out += '<div class="wbody" data-testid="csm-works-details">'
    + '<div class="wline num">'+esc(r.done+'/'+r.total+' stories · '+r.progress)+'</div>'
    + '<div class="wline">'+esc(r.meta)+'</div>'
    + (ss.length ? '<div class="wsess">'+ss.map(worksChip).join('')+'</div>' : '')
    + (r.next ? '<div class="wline">'+esc(r.next)+'</div>' : '') + '</div>';
  return out + '</div>';
}
function toggleWork(id){
  worksOpen = Object.assign({}, worksOpen);
  worksOpen[id] = !worksOpen[id];
  saveState();
  render();
}
// Works tab: a column header (its tooltip says how the numbers are made), one row per plan a live session works on, and the "all" row.
function worksTab(){
  const p = works, rows = Array.isArray(p.rows) ? p.rows : [];
  if(!rows.length) return '<div data-testid="csm-works"><div class="bempty">'+esc(p.empty)+'</div></div>';
  let ses = 0, working = 0, agents = 0, done = 0, total = 0;
  for(const r of rows){
    const ss = Array.isArray(r.sessions) ? r.sessions : [];
    ses += ss.length; working += ss.filter(x=>x.working).length; agents += Number(r.agents) || 0; done += Number(r.done) || 0; total += Number(r.total) || 0;
  }
  const tip = ses+' sessions ('+working+' working) · '+agents+' agents · '+done+' of '+total+' stories done';
  return '<div data-testid="csm-works"><div class="lhead" title="'+esc(p.note)+'"><span class="chev"></span><span class="lhn">work</span>'
    + '<span class="lhg"><span class="wc">ses</span><span class="wc">agt</span><span class="lhc wdone">done</span></span></div>'
    + rows.map(worksRow).join('')
    + '<div class="card ccard pool" data-testid="csm-works-total"><div class="chrow"><div class="chdr" title="'+esc(tip)+'"><span class="chev"></span>'
    + '<span class="ctitle">all '+rows.length+'</span>'+worksCells(ses, working, agents, done, total)+'</div></div></div></div>';
}
// Section tabs pinned to the bottom of the view: Accounts, Burn while Claude is on, Resets and Activity from claude-switch, Works with a plans folder.
function tabList(){
  const t = [{ id:'accounts', label:'Accounts', n:null }];
  if(last.burnOn) t.push({ id:'burn', label:'Burn', n:null });
  if(last.resets) t.push({ id:'resets', label:'Resets', n:last.resets.total });
  if(last.switchActivity) t.push({ id:'activity', label:'Activity', n:last.switchActivity.count });
  if(works && works.on) t.push({ id:'works', label:'Works', n:(works.rows||[]).length });
  return t;
}
function tabBar(tabs, cur){
  return '<div class="ltabspace"></div><div class="ltabs" role="tablist" aria-label="Usage Limits sections" data-testid="csm-limits-tabs">'
    + tabs.map(t=>'<button type="button" role="tab" class="ltab'+(t.id===cur?' active':'')+'" aria-selected="'+(t.id===cur)+'" data-tab="'+t.id+'" data-testid="csm-tab-'+t.id+'"><span class="tl">'+t.label+'</span>'+(t.n!=null?'<span class="tn">'+t.n+'</span>':'')+'</button>').join('')
    + '</div>';
}
function setUi(key, value){
  ui[key] = value;
  vscodeApi.postMessage({ type:'setUi', key: key, value: value });
  render();
}
function render(){
  const root = document.getElementById('root');
  if(!last){ return; }
  if(!ui) ui = last.ui || { tab:'accounts', expandedAccounts:{} };
  if(pendingUse && Date.now() - pendingUse.at > 90000) pendingUse = null; // the host answers within its 90 s UI timeout (the result, or that the run goes on)
  for(const e in pendingSkip) if(Date.now() - pendingSkip[e].at > 20000) delete pendingSkip[e];
  if(pendingReset && Date.now() - pendingReset.at > 60000) pendingReset = null; // the host answers when its modal closes; 60 s caps a lost answer
  const tabs = tabList(), tab = tabs.some(t=>t.id===ui.tab) ? ui.tab : 'accounts';
  let h = last.switchHtml || '';
  if(tab==='resets') h += resetsList();
  else if(tab==='burn') h += burnTab();
  else if(tab==='activity') h += last.switchActivity.html;
  else if(tab==='works') h += worksTab();
  else h += accountsHtml();
  if(tabs.length > 1) h += tabBar(tabs, tab);
  root.innerHTML = h;
}
// Accounts tab (the whole view without claude-switch): the cards, then the token, model and limit-hit lines.
function accountsHtml(){
  let h = useResultLine();
  const cards = (last.providers && last.providers.length) ? last.providers : [{
    id:'claude', provider:'claude', label:'Claude', active:true, ts:last.ts, official:last.official, gauges:last.gauges||[],
    note:last.usageNote||last.accountNote||null, sevenDayTokens:null, lifetimeTokens:null
  }];
  if(!last.panelFresh && last.accounts && last.accounts.length > 1) h += '<div class="rot"><button type="button" class="rotbtn" data-rotate="1" title="Switch Claude Code to the account with the most headroom">Rotate ▸</button></div>';
  const table = last.panelFresh && cards.some(c=>c.hdr);
  if(table){ gcols = gaugeCols(cards); h += tableHead(); }
  for(const c of cards) h += (last.panelFresh && c.hdr) ? collapsibleCard(c) : providerCard(c);
  if(table && last.pool) h += poolRow(last.pool);
  if(cards.some(c=>c.provider==='claude')){
    const multiAcct = !!(last.accounts && last.accounts.length > 1);
    if(last.showTokenStats){
      h += tokenFoot(last.tokens, multiAcct);
      h += modelSection(last.models);
    }
  }
  const limited = last.limited||[];
  if(limited.length){
    h += '<div class="foot">Active limit hits</div>';
    for(const l of limited){
      const reset = l.resetMs ? (' · resets in '+fmtLeft(l.resetMs)) : (l.resetText? (' · resets '+esc(l.resetText)) : '');
      const prov = cards.length > 1 ? (l.provider==='codex' ? 'Codex · ' : 'Claude · ') : '';
      h += '<div class="hit"><span class="hitt">'+prov+esc(l.title)+'</span> <span class="note">'+esc(l.sub)+reset+'</span></div>';
    }
  }
  return h;
}
function toggleAccount(id){
  const card = ((last && last.providers) || []).find(c=>c.id===id);
  const next = Object.assign({}, ui.expandedAccounts);
  next[id] = !(card ? expandedOf(card) : next[id]);
  setUi('expandedAccounts', next);
}
document.getElementById('root').addEventListener('keydown', (ev) => {
  if(ev.key !== 'Enter' && ev.key !== ' ') return;
  const d = ev.target && ev.target.dataset;
  if(!d) return;
  if(d.switch){ vscodeApi.postMessage({ type:'switchAccount', id: d.switch }); ev.preventDefault(); }
  else if(d.toggle){ toggleAccount(d.toggle); ev.preventDefault(); }
  else if(d.wtoggle){ toggleWork(d.wtoggle); ev.preventDefault(); }
  else if(d.open){ vscodeApi.postMessage({ type:'openSession', id: d.open }); ev.preventDefault(); }
});
document.getElementById('root').addEventListener('click', (ev) => {
  let el = ev.target;
  while(el && el !== ev.currentTarget){
    if(el.classList && el.classList.contains('skipbox')) return; // the skip box and its label never toggle the card
    if(el.dataset && el.dataset.switch){ vscodeApi.postMessage({ type:'switchAccount', id: el.dataset.switch }); return; }
    if(el.dataset && el.dataset.use){
      if(!pendingUse && !last.usePending){
        pendingUse = { email: el.dataset.use, at: Date.now() };
        vscodeApi.postMessage({ type:'useAccount', email: pendingUse.email, at: pendingUse.at });
        render();
      }
      return;
    }
    if(el.dataset && el.dataset.useReset){
      if(!pendingReset){
        pendingReset = { key: el.dataset.useReset, at: Date.now() };
        vscodeApi.postMessage({ type:'useReset', key: pendingReset.key, at: pendingReset.at });
        render();
      }
      return;
    }
    if(el.dataset && el.dataset.toggle){ toggleAccount(el.dataset.toggle); return; }
    if(el.dataset && el.dataset.wtoggle){ toggleWork(el.dataset.wtoggle); return; }
    if(el.dataset && el.dataset.tab){ setUi('tab', el.dataset.tab); return; }
    if(el.dataset && el.dataset.ms){ const ms = Number(el.dataset.ms); if(ms > 0) vscodeApi.postMessage({ type:'burnWindow', ms: ms }); return; }
    if(el.dataset && el.dataset.open){ vscodeApi.postMessage({ type:'openSession', id: el.dataset.open }); return; }
    if(el.dataset && el.dataset.rotate){ vscodeApi.postMessage({ type:'rotateBest' }); return; }
    if(el.classList && el.classList.contains('sech') && el.dataset.sec){
      collapsed[el.dataset.sec] = !collapsed[el.dataset.sec];
      saveState();
      render();
      return;
    }
    el = el.parentElement;
  }
});
document.getElementById('root').addEventListener('change', (ev) => {
  const t = ev.target, email = t && t.dataset && t.dataset.skip;
  if(!email) return;
  pendingSkip[email] = { value: !!t.checked, at: Date.now() };
  vscodeApi.postMessage({ type:'setExcluded', email: email, excluded: !!t.checked, at: pendingSkip[email].at });
});
// A pending skip box ends when the panel reports the clicked value or the host reports that click failed.
function settleSkips(){
  const f = last.skipFailed;
  if(f && pendingSkip[f.email] && pendingSkip[f.email].at===f.at) delete pendingSkip[f.email];
  for(const c of (last.providers||[])){
    const p = c.email && pendingSkip[c.email];
    if(p && c.hdr && c.hdr.excluded===p.value) delete pendingSkip[c.email];
  }
}
window.addEventListener('message', e => {
  if(e.data && e.data.type==='update'){
    last = e.data;
    if(pendingUse && last.useResult && last.useResult.at===pendingUse.at) pendingUse = null;
    if(pendingReset && last.resets && last.resets.done && last.resets.done.at===pendingReset.at) pendingReset = null;
    settleSkips();
    render();
  }
  else if(e.data && e.data.type==='burn'){ burn = e.data; render(); }
  else if(e.data && e.data.type==='works'){ works = e.data; render(); }
});
setInterval(render, 1000); // keep countdowns live
</script>
</body>
</html>`;
}
