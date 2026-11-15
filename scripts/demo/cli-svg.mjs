// Regenerates docs/demo/cli.svg: runs the real CLI against docs/demo/project and renders the output as an
// animated terminal SVG (typed command, then output lines appearing). Usage: node scripts/demo/cli-svg.mjs
// Needs network (or a warm cache) for endoflife.date data and a built CLI (cargo build --release -p eol-cli).
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const TODAY = '2026-11-14'; // pinned so the demo output is reproducible
const COLS = 90;
const run = spawnSync(`${root}target/release/eol-scan${process.platform === 'win32' ? '.exe' : ''}`, ['docs/demo/project', '--today', TODAY], {
  cwd: root,
  encoding: 'utf8',
});
if (!run.stdout.trim()) {
  console.error(run.stderr || 'no output from eol-scan');
  process.exit(1);
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const COLORS = { red: '#ff6b6b', orange: '#ffa94d', yellow: '#ffd43b', loc: '#74c0fc', dim: '#8b93a7', fg: '#e6e9f2', green: '#8ce99a' };

// Wrap like a COLS-wide terminal, with a hanging indent for continuation lines.
const lines = [];
let section = 'fg';
for (const raw of run.stdout.replace(/\s+$/, '').split('\n')) {
  if (raw === '') { lines.push({ spans: [], gap: true }); continue; }
  if (!raw.startsWith(' ')) {
    if (/^End of life/.test(raw)) section = 'red';
    else if (/^Active support ended/.test(raw)) section = 'orange';
    else if (/expiring soon|end of life ·/.test(raw)) section = 'fg';
    else section = 'yellow';
    const isSummary = /·/.test(raw);
    lines.push({ spans: [[raw, isSummary ? COLORS.fg : COLORS[section], true]] });
    continue;
  }
  if (!/^\s+\S+:\d+\s/.test(raw)) {
    // Group header (repeated finding): message wrapped with a hanging indent, "N locations" kept as dim suffix.
    const hm = raw.match(/^(\s+)(.*?)(\s{2,}\d+ locations?)?$/);
    let text = hm[2];
    const w = COLS - hm[1].length - (hm[3] ? hm[3].length : 0); // reserve room for the suffix
    let firstLine = true;
    while (text.length > 0) {
      let cut = text.length;
      if (text.length > w) { cut = text.lastIndexOf(' ', w); if (cut <= 0) cut = w; }
      const chunk = text.slice(0, cut).trimEnd();
      text = text.slice(cut).trimStart();
      const pad = firstLine ? hm[1] : hm[1] + '  ';
      const last = text.length === 0;
      const spans = [[pad + chunk, COLORS.fg]];
      if (last && hm[3]) spans.push([hm[3], COLORS.dim]);
      lines.push({ spans });
      firstLine = false;
    }
    continue;
  }
  const m = raw.match(/^(\s+)(\S+)(\s+)(.*)$/);
  const [, indent, loc, gap, rest] = m;
  let first = true;
  let text = rest;
  const width = COLS - indent.length - loc.length - gap.length;
  while (text.length > 0) {
    let cut = text.length;
    if (text.length > width) {
      cut = text.lastIndexOf(' ', width);
      if (cut <= 0) cut = width;
    }
    const chunk = text.slice(0, cut).trimEnd();
    text = text.slice(cut).trimStart();
    lines.push({
      spans: first
        ? [[indent, COLORS.fg], [loc, COLORS.loc], [gap, COLORS.fg], [chunk, COLORS.fg]]
        : [[' '.repeat(indent.length + loc.length + gap.length), COLORS.fg], [chunk, COLORS.dim]],
    });
    first = false;
  }
}

const CMD = 'eol-scan .';
const FS = 14, LH = 21, CW = FS * 0.6, PADX = 22, PADY = 56;
const rows = lines.length + 2; // prompt row + blank row + output
const W = Math.ceil(PADX * 2 + COLS * CW), H = PADY + rows * LH + 24;

const T = 16; // seconds per loop
const typeStart = 0.6, typeEnd = 1.9, outStart = 2.4, outEnd = 8.5, holdEnd = 15;
const pct = (t) => ((t / T) * 100).toFixed(2);
let css = `
text{font:${FS}px ui-monospace,SFMono-Regular,Menlo,Consolas,"DejaVu Sans Mono",monospace;white-space:pre}
.l{opacity:0}
@keyframes type{0%{width:0}${pct(typeStart)}%{width:0}${pct(typeEnd)}%{width:${CMD.length * CW}px}100%{width:${CMD.length * CW}px}}
@keyframes cur{0%,49%{opacity:1}50%,100%{opacity:0}}
#clip rect{animation:type ${T}s steps(${CMD.length},end) infinite}
.cur{animation:cur 1s steps(1) infinite}
`;
const shown = lines.filter((l) => !l.gap).length;
let n = 0;
const body = lines.map((l, i) => {
  const y = PADY + (i + 2) * LH;
  if (l.gap) return '';
  const t = outStart + (n++ / Math.max(shown - 1, 1)) * (outEnd - outStart);
  css += `@keyframes k${i}{0%,${pct(t)}%{opacity:0}${(+pct(t) + 0.3).toFixed(2)}%,${pct(holdEnd)}%{opacity:1}${(+pct(holdEnd) + 0.5).toFixed(2)}%,100%{opacity:0}}.k${i}{animation:k${i} ${T}s linear infinite}`;
  let x = PADX;
  const spans = l.spans
    .map(([s, c, b]) => `<tspan fill="${c}"${b ? ' font-weight="700"' : ''}>${esc(s)}</tspan>`)
    .join('');
  return `<text class="l k${i}" x="${x}" y="${y}">${spans}</text>`;
}).join('\n');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Running eol-scan on a sample project: it reports six end-of-life findings and one whose active support has ended">
<style>${css}</style>
<defs><clipPath id="clip"><rect x="${PADX + 2 * CW}" y="${PADY - FS}" width="0" height="${LH}"/></clipPath></defs>
<rect width="${W}" height="${H}" rx="10" fill="#161a23"/>
<rect width="${W}" height="34" rx="10" fill="#222838"/><rect y="24" width="${W}" height="10" fill="#222838"/>
<circle cx="20" cy="17" r="6" fill="#ff5f56"/><circle cx="40" cy="17" r="6" fill="#ffbd2e"/><circle cx="60" cy="17" r="6" fill="#27c93f"/>
<text x="${W / 2}" y="22" text-anchor="middle" fill="${COLORS.dim}" font-size="12">~/app</text>
<text x="${PADX}" y="${PADY}" fill="${COLORS.green}">$ </text>
<text x="${PADX + 2 * CW}" y="${PADY}" fill="${COLORS.fg}" clip-path="url(#clip)">${esc(CMD)}</text>
<rect class="cur" x="${PADX + 2 * CW + CMD.length * CW + 2}" y="${PADY - FS + 3}" width="${CW}" height="${FS}" fill="${COLORS.fg}" opacity="0.8"/>
${body}
</svg>
`;
writeFileSync(`${root}docs/demo/cli.svg`, svg);
console.log(`wrote docs/demo/cli.svg (${W}x${H}, ${lines.length} lines)`);
