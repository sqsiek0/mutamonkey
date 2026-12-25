// Styles and script of the HTML report. Everything is embedded in the file: the report loads nothing from the network.

export const HTML_STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1c2128;--muted:#59636e;--line:#d1d9e0;--panel:#f6f8fa;--ins:#dafbe1;--del:#ffebe9;
--killed:#1a7f37;--survived:#cf222e;--timeout:#1a7f37;--other:#9a6700;--quiet:#59636e}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#30363d;--panel:#151b23;--ins:#12261e;--del:#2d1215;
--killed:#3fb950;--survived:#ff7b72;--timeout:#3fb950;--other:#d29922;--quiet:#9198a1}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:70rem;margin:0 auto;padding:1.5rem 1rem 4rem}
h1{font-size:1.5rem;margin:0 0 .25rem}h2{font-size:1.15rem;margin:2rem 0 .5rem;border-bottom:1px solid var(--line);padding-bottom:.25rem}
h3{font-size:1rem;margin:0}
code,pre{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
a{color:inherit}
.muted{color:var(--muted)}
.score{font-size:2rem;font-weight:700}
.chips{display:flex;flex-wrap:wrap;gap:.4rem;margin:.75rem 0}
.chip{border:1px solid var(--line);border-radius:999px;padding:.1rem .6rem;background:var(--panel)}
.chip b{font-variant-numeric:tabular-nums}
.notice{border:1px solid var(--other);border-radius:6px;padding:.5rem .75rem;margin:.75rem 0}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.3rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
details.file{border:1px solid var(--line);border-radius:6px;margin:.75rem 0;background:var(--panel)}
details.file>summary{cursor:pointer;padding:.5rem .75rem;font-weight:600}
article.mutant{border-top:1px solid var(--line);padding:.75rem;background:var(--bg)}
article.mutant header{display:flex;flex-wrap:wrap;gap:.5rem;align-items:baseline}
.state{font-weight:700;border-radius:4px;padding:0 .4rem;border:1px solid currentColor}
.state-Killed,.state-Timeout{color:var(--killed)}.state-Survived{color:var(--survived)}
.state-RuntimeError,.state-Inconclusive,.state-Pending{color:var(--other)}
.state-CompileError,.state-NotRun\\(limit\\),.state-Ignored{color:var(--quiet)}
pre.diff{margin:.5rem 0;padding:.4rem 0;border:1px solid var(--line);border-radius:4px;overflow-x:auto;background:var(--panel)}
pre.diff span{display:block;padding:0 .6rem;white-space:pre}
pre.diff .ins{background:var(--ins)}pre.diff .del{background:var(--del)}pre.diff .ctx{color:var(--muted)}
pre.diff .no{display:inline-block;min-width:3ch;text-align:right;margin-right:1ch;color:var(--muted)}
ul.evidence{list-style:none;margin:.25rem 0;padding:0;display:flex;flex-wrap:wrap;gap:.25rem 1rem}
.filter{display:flex;flex-wrap:wrap;gap:.75rem;margin:.5rem 0}
[hidden]{display:none!important}
`;

// State filter. Without JavaScript all mutants stay visible.
export const HTML_SCRIPT = `
(function(){
  var boxes=document.querySelectorAll("input[data-filter-state]");
  function apply(){
    var on={};boxes.forEach(function(b){on[b.getAttribute("data-filter-state")]=b.checked});
    document.querySelectorAll("article.mutant").forEach(function(a){a.hidden=!on[a.getAttribute("data-state")]});
  }
  boxes.forEach(function(b){b.addEventListener("change",apply)});
})();
`;
