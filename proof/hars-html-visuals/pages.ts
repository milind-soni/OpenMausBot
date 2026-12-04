// The three pages of RIPPLE.md §1, written the way show_html's guide tells a bot to write them: no outer card,
// background, border, banner title or side padding; colours from the theme variables; fixed-height chart.
export const BAR_CHART = `<style>
.cap{margin:0 0 18px;font-size:13px;color:var(--color-text-secondary)}
.plot{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;align-items:end;height:180px;border-bottom:1px solid var(--color-border-primary)}
.bar{background:var(--color-text-info);border-radius:6px 6px 0 0;position:relative}
.bar b{position:absolute;top:-19px;left:0;right:0;text-align:center;font:500 12px var(--font-sans);color:var(--color-text-primary)}
.x{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin-top:6px;font-size:12px;color:var(--color-text-secondary);text-align:center}
</style>
<p class="cap">Signups per month, January to June</p>
<div class="plot">
  <div class="bar" style="height:50%"><b>120</b></div><div class="bar" style="height:56%"><b>135</b></div>
  <div class="bar" style="height:67%"><b>160</b></div><div class="bar" style="height:63%"><b>150</b></div>
  <div class="bar" style="height:79%"><b>190</b></div><div class="bar" style="height:96%"><b>230</b></div>
</div>
<div class="x"><span>Jan</span><span>Feb</span><span>Mar</span><span>Apr</span><span>May</span><span>Jun</span></div>`;

export const DIAGRAM = `<style>
.flow{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}
.step{background:var(--color-background-secondary);border-radius:var(--border-radius-md);padding:16px}
.step small{display:block;font-size:12px;color:var(--color-text-secondary)}
.step b{display:block;font:600 20px var(--font-sans);color:var(--color-text-primary);margin-top:2px}
.step i{display:block;font-style:normal;font-size:12px;margin-top:6px;color:var(--color-text-secondary)}
.step i em{font-style:normal;color:var(--color-text-danger)}
</style>
<div class="flow">
  <div class="step"><small>1 · Visit</small><b>10,000</b><i>everyone who landed</i></div>
  <div class="step"><small>2 · Sign up</small><b>1,200</b><i><em>−88%</em> from visit</i></div>
  <div class="step"><small>3 · Activate</small><b>640</b><i><em>−47%</em> from sign up</i></div>
  <div class="step"><small>4 · Pay</small><b>180</b><i><em>−72%</em> from activate</i></div>
</div>`;

export const TABLE_WITH_NOTE = `<style>
table{width:100%;border-collapse:collapse;font-size:14px;color:var(--color-text-primary)}
th{font-weight:500;text-align:left;color:var(--color-text-secondary);font-size:12px;padding:0 0 8px}
td{padding:9px 0;border-top:1px solid var(--color-border-tertiary)}
td:last-child,th:last-child{text-align:right}
.note{margin:12px 0 0;font-size:13px;color:var(--color-text-secondary)}
</style>
<table>
  <thead><tr><th>Office</th><th>Opened</th><th>People</th></tr></thead>
  <tbody>
    <tr><td>Dubai</td><td>2021</td><td>42</td></tr>
    <tr><td>London</td><td>2023</td><td>18</td></tr>
    <tr><td>Austin</td><td>May 2026</td><td>9</td></tr>
  </tbody>
</table>
<p class="note">Austin opened in May; its first hires start in January.</p>`;

/** A page as bots wrote them before the guide: its own card, background, padding and heading. */
export const OLD_STYLE_CHART = `<style>
body{margin:0;font-family:system-ui;background:#f8fafc;padding:20px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 16px;color:#0f172a}
.plot{display:flex;gap:10px;align-items:flex-end;height:160px}
.plot div{flex:1;background:#3b82f6;border-radius:4px 4px 0 0}
</style>
<div class="card"><h1>Monthly Signups</h1><div class="plot">
<div style="height:50%"></div><div style="height:56%"></div><div style="height:67%"></div><div style="height:63%"></div><div style="height:79%"></div><div style="height:96%"></div>
</div></div>`;

export const BROKEN = `<p class="cap">Signups</p><div id="plot"></div><script>drawChart(document.getElementById("plot"))</script>`;
